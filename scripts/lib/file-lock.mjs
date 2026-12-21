// Shared PID+token directory lock with verifiable dead-owner reclamation.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const LOCK_TIMEOUT_MS = 3000;
const LOCK_POLL_MS = 25;
const ORPHAN_LOCK_MS = 2000;
const MAX_RECLAIM_DEPTH = 16;
const SYNC_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

export function reclaimGatePaths(dir, lockName, targetDir, targetToken) {
  const hash = crypto
    .createHash("sha256")
    .update(`${targetDir}\0${targetToken || "orphan"}`)
    .digest("hex")
    .slice(0, 16);
  const gateDir = path.join(dir, `${lockName}.reclaim.${hash}`);
  return { gateDir, gateOwnerPath: path.join(gateDir, "owner.json") };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms) {
  Atomics.wait(SYNC_WAIT_BUF, 0, 0, ms);
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function readLockOwner(ownerPath) {
  let raw;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      raw = fs.readFileSync(ownerPath, "utf8");
      break;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EBUSY") && attempt < 7) {
        sleepSync(15);
        continue;
      }
      throw err;
    }
  }
  return JSON.parse(raw);
}

function tryAcquireDirLockOnce(lockDir, ownerPath, token) {
  try {
    fs.mkdirSync(lockDir);
  } catch (err) {
    if (err?.code === "EEXIST") return false;
    if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EBUSY") && fs.existsSync(lockDir)) {
      return false;
    }
    throw err;
  }
  const tmpOwner = `${ownerPath}.${token}.tmp`;
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    tmpOwner,
    JSON.stringify({ pid: process.pid, token, createdAt: nowIso, acquiredAt: nowIso }),
    "utf8"
  );
  fs.renameSync(tmpOwner, ownerPath);
  return true;
}

export function releaseDirLockIfOwned({ lockDir, ownerPath, token }) {
  const owner = readLockOwner(ownerPath);
  if (owner?.token === token) {
    fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 30 });
  }
}

function isDirOrphanedWithoutOwner(lockDir, ownerPath, orphanMs = ORPHAN_LOCK_MS) {
  const owner = readLockOwner(ownerPath);
  if (owner) return false;
  try {
    const st = fs.statSync(lockDir);
    return Date.now() - st.mtimeMs > orphanMs;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

// Acquire a flat, token-scoped reclamation gate so dead owners can be reclaimed
// up to MAX_RECLAIM_DEPTH without ever renaming a newer live lock out from under its owner.
function tryReclaimDeadDir(dir, lockName, targetDir, targetOwnerPath, observedToken, token, depth = 0, orphanMs = ORPHAN_LOCK_MS) {
  if (depth >= MAX_RECLAIM_DEPTH) return false;

  const { gateDir, gateOwnerPath } = reclaimGatePaths(dir, lockName, targetDir, observedToken);
  const gateToken = `${token}-r${depth}`;
  let acquired = tryAcquireDirLockOnce(gateDir, gateOwnerPath, gateToken);

  if (!acquired) {
    const gateOwner = readLockOwner(gateOwnerPath);
    const gateDead =
      (gateOwner && Number.isInteger(gateOwner.pid) && !pidAlive(gateOwner.pid)) ||
      isDirOrphanedWithoutOwner(gateDir, gateOwnerPath, orphanMs);
    if (!gateDead) return false;

    const gateObservedToken = gateOwner?.token || null;
    if (!tryReclaimDeadDir(dir, lockName, gateDir, gateOwnerPath, gateObservedToken, token, depth + 1, orphanMs)) {
      return false;
    }
    acquired = tryAcquireDirLockOnce(gateDir, gateOwnerPath, gateToken);
    if (!acquired) return false;
  }

  try {
    const currentOwner = readLockOwner(targetOwnerPath);
    if (observedToken) {
      if (!currentOwner || currentOwner.token !== observedToken || pidAlive(currentOwner.pid)) {
        return false;
      }
    } else if (!isDirOrphanedWithoutOwner(targetDir, targetOwnerPath, orphanMs)) {
      return false;
    }

    const staleDir = path.join(dir, `${lockName}.stale.${gateToken}`);
    try {
      fs.renameSync(targetDir, staleDir);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "EPERM" || err?.code === "EBUSY") return false;
      throw err;
    }
    fs.rmSync(staleDir, { recursive: true, force: true });
    return true;
  } finally {
    releaseDirLockIfOwned({ lockDir: gateDir, ownerPath: gateOwnerPath, token: gateToken });
  }
}

export async function acquireLock({ dir, lockName = "state.lock", timeoutMs = LOCK_TIMEOUT_MS }) {
  fs.mkdirSync(dir, { recursive: true });
  const lockDir = path.join(dir, lockName);
  const ownerPath = path.join(lockDir, "owner.json");
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (tryAcquireDirLockOnce(lockDir, ownerPath, token)) {
      return { lockDir, ownerPath, token };
    }

    const owner = readLockOwner(ownerPath);
    if (owner && Number.isInteger(owner.pid)) {
      if (!pidAlive(owner.pid) && tryReclaimDeadDir(dir, lockName, lockDir, ownerPath, owner.token, token)) {
        if (tryAcquireDirLockOnce(lockDir, ownerPath, token)) {
          return { lockDir, ownerPath, token };
        }
      }
    } else if (isDirOrphanedWithoutOwner(lockDir, ownerPath)) {
      if (tryReclaimDeadDir(dir, lockName, lockDir, ownerPath, null, token)) {
        if (tryAcquireDirLockOnce(lockDir, ownerPath, token)) {
          return { lockDir, ownerPath, token };
        }
      }
    }

    if (Date.now() >= deadline) {
      const holder = owner?.pid ? `pid=${owner.pid}` : "unknown owner";
      const timeoutErr = new Error(`LOCK_TIMEOUT: Timed out waiting for ${lockName} (${holder}).`);
      timeoutErr.code = "LOCK_TIMEOUT";
      throw timeoutErr;
    }
    await sleep(LOCK_POLL_MS);
  }
}

export function acquireLockSync({
  dir,
  lockName = "state.lock",
  timeoutMs = 5000,
  staleMs = 30000
} = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const lockDir = path.join(dir, lockName);
  const ownerPath = path.join(lockDir, "owner.json");
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  const orphanMs = Math.min(ORPHAN_LOCK_MS, Math.max(0, staleMs));

  while (true) {
    if (tryAcquireDirLockOnce(lockDir, ownerPath, token)) {
      return { lockDir, ownerPath, token };
    }

    const owner = readLockOwner(ownerPath);
    if (owner && Number.isInteger(owner.pid)) {
      if (!pidAlive(owner.pid) && tryReclaimDeadDir(dir, lockName, lockDir, ownerPath, owner.token, token, 0, orphanMs)) {
        if (tryAcquireDirLockOnce(lockDir, ownerPath, token)) {
          return { lockDir, ownerPath, token };
        }
      }
    } else if (isDirOrphanedWithoutOwner(lockDir, ownerPath, orphanMs)) {
      if (tryReclaimDeadDir(dir, lockName, lockDir, ownerPath, null, token, 0, orphanMs)) {
        if (tryAcquireDirLockOnce(lockDir, ownerPath, token)) {
          return { lockDir, ownerPath, token };
        }
      }
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const holder = owner?.pid ? `pid=${owner.pid}` : "unknown owner";
      const timeoutErr = new Error(`LOCK_TIMEOUT: Timed out waiting for ${lockName} (${holder}).`);
      timeoutErr.code = "LOCK_TIMEOUT";
      throw timeoutErr;
    }
    sleepSync(Math.min(LOCK_POLL_MS, remaining));
  }
}
