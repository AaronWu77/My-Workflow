// Single lock-owning worker process for Mode B (Git fast-forward) updates.
// Directly owns canonical locks 1->2->3->4->5 under its own PID, snapshots and
// hashes external state after provider.tx.json recovery, merges ff-only, swaps
// node_modules, imports an isolated post-merge scripts/lib graph from
// <txDir>/git-mod-<uuid>/, validates effective settings & deterministic dry/live
// migration, verifies Sidecar + MCP handshake, and rolls back conflict-safely on error.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { recoverPendingProviderTxLocked } from "./providers.mjs";
import {
  assertNoActiveJobsUnderAdmissionLock,
  assertRoutesValid,
  defaultRunNpmCi,
  hashExternalState,
  hashFileState,
  parseLockfile,
  recoverInterruptedTransaction,
  resolvePluginTxPaths,
  rollbackGitUpdateTransaction,
  snapshotExternalState,
  verifyLockedDeps,
  withCanonicalLocks,
  writeFileAtomic
} from "./remote-sync-core.mjs";
import { resolveRuntimeContext } from "./runtime-settings.mjs";
import {
  assertNoSymlinksInTree,
  compareSemver,
  defaultGitRunner,
  inspectGitInstall,
  readPluginVersionSafe
} from "./updater.mjs";

const GIT_UPDATE_RESULT_PREFIX = "__MW_GIT_UPDATE_RESULT__";
const SHA1_HEX_RE = /^[0-9a-f]{40}$/i;

function makeError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function runGitChecked(runGit, args, cwd, code = "GIT_UPDATE_FAILED") {
  const res = runGit(args, cwd);
  if (res.error || res.status !== 0) {
    throw makeError(
      code,
      `git ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.error?.message || "").trim()}`
    );
  }
  return String(res.stdout || "").trim();
}

function copyIsolatedTargetModules(targetDir, isolatedModDir) {
  const srcLib = path.join(targetDir, "scripts", "lib");
  const dstLib = path.join(isolatedModDir, "scripts", "lib");
  fs.mkdirSync(dstLib, { recursive: true, mode: 0o700 });
  fs.cpSync(srcLib, dstLib, { recursive: true });
  assertNoSymlinksInTree(dstLib);
  const srcPkg = path.join(targetDir, "package.json");
  if (fs.existsSync(srcPkg)) {
    fs.copyFileSync(srcPkg, path.join(isolatedModDir, "package.json"));
  }
}

async function loadIsolatedTargetGraph(isolatedModDir) {
  const libDir = path.join(isolatedModDir, "scripts", "lib");
  const files = {
    runtime: path.join(libDir, "runtime-settings.mjs"),
    providers: path.join(libDir, "providers.mjs"),
    settings: path.join(libDir, "settings.mjs"),
    syncCore: path.join(libDir, "remote-sync-core.mjs")
  };
  for (const filePath of Object.values(files)) {
    if (!fs.existsSync(filePath)) {
      throw makeError("GIT_UPDATE_FAILED", `Post-merge target missing required module: ${filePath}`);
    }
  }
  const [runtimeMod, providersMod, settingsMod, syncCoreMod] = await Promise.all([
    import(pathToFileURL(files.runtime).href),
    import(pathToFileURL(files.providers).href),
    import(pathToFileURL(files.settings).href),
    import(pathToFileURL(files.syncCore).href)
  ]);
  return { runtimeMod, providersMod, settingsMod, syncCoreMod };
}

export async function runGitUpdateWorker(input, deps = {}) {
  if (!input || typeof input !== "object") {
    throw makeError("INVALID_INPUT", "git-update-worker requires JSON input object.");
  }
  const configDir = path.resolve(input.configDir);
  const repo = String(input.repo || "").trim();
  const tagName = String(input.tagName || "").trim();
  const latestVersion = String(input.latestVersion || "").trim().replace(/^v/, "");
  const releaseCommitSha = String(input.releaseCommitSha || "").trim().toLowerCase();
  if (!repo || !tagName || !latestVersion || !SHA1_HEX_RE.test(releaseCommitSha)) {
    throw makeError("INVALID_INPUT", "Missing required repo/tagName/latestVersion/releaseCommitSha.");
  }

  const runGit = deps.gitRunner || defaultGitRunner;
  const runNpm = deps.runNpmCi || defaultRunNpmCi;
  const aliveOpts = deps.aliveOpts || {};
  const txPaths = resolvePluginTxPaths(configDir);
  const targetDir = txPaths.livePluginDir;

  return withCanonicalLocks(
    txPaths,
    async (initialPaths) => {
      // 1. Recover any pending transaction first under held locks 1->2->3->4->5 (enforces active-job guard directly).
      await recoverInterruptedTransaction({
        configDir: txPaths.configDir,
        txDir: txPaths.txDir,
        configPath: txPaths.configPath,
        livePluginDir: targetDir,
        backupDir: txPaths.backupDir,
        extBackupDir: txPaths.extBackupDir,
        txPath: txPaths.txPath,
        storeDir: initialPaths.storeDir,
        aliveOpts,
        gitRunner: runGit
      });

      // 2. Revalidate active jobs, Git state, canonical remote, branch, and version under locks.
      await assertNoActiveJobsUnderAdmissionLock({
        storeDir: initialPaths.storeDir,
        repoDir: targetDir,
        aliveOpts
      });
      if (!fs.existsSync(targetDir) || !fs.existsSync(path.join(targetDir, ".git"))) {
        throw makeError("INSTALL_MODE_CHANGED", `Target ${targetDir} is not a Git checkout.`);
      }
      const gitInfo = inspectGitInstall(targetDir, runGit);
      if (!gitInfo.clean) {
        throw makeError("DIRTY_GIT_WORKTREE", "Git checkout has uncommitted changes.");
      }
      if (!gitInfo.canonicalRepo || gitInfo.canonicalRepo.toLowerCase() !== repo.toLowerCase()) {
        throw makeError(
          "GIT_REMOTE_MISMATCH",
          `Git origin remote (${gitInfo.remoteUrl || "none"}) does not match ${repo}.`
        );
      }
      if (gitInfo.branch !== "main") {
        throw makeError(
          "GIT_WORKTREE_NOT_FF_SAFE",
          `Git checkout must be on branch "main" (currently "${gitInfo.branch || "detached"}").`
        );
      }
      const previousVersion = readPluginVersionSafe(targetDir);
      if (!previousVersion) {
        throw makeError("NOT_INSTALLED", `Missing plugin.json version at ${targetDir}.`);
      }
      if (compareSemver(latestVersion, previousVersion) <= 0) {
        throw makeError(
          "ALREADY_UP_TO_DATE",
          `Current version ${previousVersion} is already up to date (latest ${latestVersion}).`
        );
      }

      // 3. Fetch tags and verify commit SHA, plugin.json version, and fast-forward ancestry.
      if (deps.skipFetch !== true) {
        runGitChecked(runGit, ["fetch", "--tags", "origin"], targetDir, "GIT_FETCH_FAILED");
      }
      const fetchedCommit = runGitChecked(
        runGit,
        ["rev-parse", `refs/tags/${tagName}^{commit}`],
        targetDir,
        "GIT_RELEASE_COMMIT_MISMATCH"
      ).toLowerCase();
      if (fetchedCommit !== releaseCommitSha) {
        throw makeError(
          "GIT_RELEASE_COMMIT_MISMATCH",
          `Fetched tag ${tagName} commit (${fetchedCommit}) does not match GitHub release commit (${releaseCommitSha}).`
        );
      }
      const targetPluginRaw = runGitChecked(
        runGit,
        ["show", `${releaseCommitSha}:plugin.json`],
        targetDir,
        "VERSION_MISMATCH"
      );
      const targetPluginMeta = JSON.parse(targetPluginRaw);
      if (targetPluginMeta?.version !== latestVersion) {
        throw makeError(
          "VERSION_MISMATCH",
          `Tag ${tagName} plugin.json version (${String(targetPluginMeta?.version)}) does not match ${latestVersion}.`
        );
      }
      const ancestorRes = runGit(["merge-base", "--is-ancestor", "HEAD", releaseCommitSha], targetDir);
      if (ancestorRes.status !== 0) {
        throw makeError(
          "GIT_WORKTREE_NOT_FF_SAFE",
          `Local HEAD (${gitInfo.headSha}) is not an ancestor of ${releaseCommitSha}; fast-forward merge refused.`
        );
      }
      const prevSha = runGitChecked(runGit, ["rev-parse", "HEAD"], targetDir);

      // 4. Recover any pending provider.tx.json FIRST via pre-merge providers.mjs BEFORE snapshotting external state.
      const preCtx = resolveRuntimeContext({
        codexHome: input.codexHome,
        storeDir: initialPaths.storeDir,
        workflowSettingsPath: initialPaths.workflowSettingsPath,
        brainRoot: input.brainRoot
      });
      if (
        preCtx.storeDir !== initialPaths.storeDir ||
        preCtx.workflowSettingsPath !== initialPaths.workflowSettingsPath
      ) {
        throw makeError("GIT_UPDATE_FAILED", "Resolved external paths diverged from locked initial paths.");
      }
      recoverPendingProviderTxLocked(preCtx);

      // 5. Snapshot external state (excluding credentials.json) and record preHashes.
      const existedFlags = snapshotExternalState(txPaths.extBackupDir, {
        workflowSettingsPath: preCtx.workflowSettingsPath,
        storeDir: preCtx.storeDir
      });
      const preHashes = hashExternalState({
        workflowSettingsPath: preCtx.workflowSettingsPath,
        storeDir: preCtx.storeDir
      });

      // 6. Persist crash-recoverable git_update journal BEFORE any mutation.
      const txId = crypto.randomUUID();
      const liveModulesDir = path.join(targetDir, "node_modules");
      const hadLiveModules = fs.existsSync(liveModulesDir);
      const tx = {
        kind: "git_update",
        txId,
        phase: "merging",
        externalMutated: false,
        configMutated: false,
        preHashes,
        expectedPostHashes: null,
        repoDir: targetDir,
        prevSha,
        targetSha: releaseCommitSha,
        targetVersion: latestVersion,
        liveModulesDir,
        stagingModulesDir: txPaths.npmStagingDir,
        backupModulesDir: txPaths.npmBackupDir,
        hadLiveModules,
        extBackupDir: txPaths.extBackupDir,
        storeDir: preCtx.storeDir,
        workflowSettingsPath: preCtx.workflowSettingsPath,
        isolatedModDir: null,
        ...existedFlags
      };
      writeFileAtomic(txPaths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

      let isolatedModDir = null;
      let sidecarCheck = null;
      let mcpHandshake = null;
      try {
        // 7. Fast-forward merge.
        runGitChecked(runGit, ["merge", "--ff-only", releaseCommitSha], targetDir, "GIT_MERGE_FAILED");

        // 8. Isolated npm install & atomic node_modules swap.
        tx.phase = "npm_swapping";
        writeFileAtomic(txPaths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

        fs.rmSync(txPaths.npmStagingDir, { recursive: true, force: true });
        fs.mkdirSync(txPaths.npmStagingDir, { recursive: true, mode: 0o700 });
        const pkgPath = path.join(targetDir, "package.json");
        const lockPath = path.join(targetDir, "package-lock.json");
        fs.copyFileSync(pkgPath, path.join(txPaths.npmStagingDir, "package.json"));
        if (!fs.existsSync(lockPath)) {
          throw makeError("GIT_UPDATE_FAILED", `Post-merge release is missing required lockfile: ${lockPath}`);
        }
        fs.copyFileSync(lockPath, path.join(txPaths.npmStagingDir, "package-lock.json"));
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        const depEntries = Object.entries(pkg.dependencies || {});
        const lockData = parseLockfile(lockPath);
        if (depEntries.length > 0 || lockData) {
          const args = ["ci", "--omit=dev", "--no-audit", "--no-fund"];
          runNpm({ stagingDir: txPaths.npmStagingDir, args, hasLockfile: true });
          const stagedModulesDir = path.join(txPaths.npmStagingDir, "node_modules");
          const depCheck = verifyLockedDeps(stagedModulesDir, { depEntries, lockData });
          if (!depCheck.ok) {
            throw makeError("GIT_UPDATE_FAILED", `Staged node_modules failed verification: ${depCheck.reason}`);
          }
          if (hadLiveModules) {
            fs.rmSync(txPaths.npmBackupDir, { recursive: true, force: true });
            fs.renameSync(liveModulesDir, txPaths.npmBackupDir);
          }
          fs.renameSync(stagedModulesDir, liveModulesDir);
        }

        // 9. Load completely isolated post-merge target module graph from <txDir>/git-mod-<uuid>/.
        isolatedModDir = path.join(txPaths.txDir, `git-mod-${crypto.randomUUID()}`);
        tx.phase = "verifying";
        tx.isolatedModDir = isolatedModDir;
        writeFileAtomic(txPaths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

        copyIsolatedTargetModules(targetDir, isolatedModDir);
        const { runtimeMod, providersMod, settingsMod, syncCoreMod } =
          await loadIsolatedTargetGraph(isolatedModDir);
        const targetCtx = runtimeMod.resolveRuntimeContext({
          codexHome: preCtx.codexHome,
          storeDir: initialPaths.storeDir,
          workflowSettingsPath: initialPaths.workflowSettingsPath,
          brainRoot: preCtx.brainRoot
        });
        if (
          targetCtx.storeDir !== initialPaths.storeDir ||
          targetCtx.workflowSettingsPath !== initialPaths.workflowSettingsPath
        ) {
          throw makeError("GIT_UPDATE_FAILED", "Post-merge resolved external paths diverged from locked paths.");
        }

        // Isolated effective-settings validation & deterministic dry migration.
        const migrationNow = new Date().toISOString();
        const dryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mw-git-dry-migrate-"));
        let expectedPostHashes;
        try {
          const dryStoreDir = path.join(dryRoot, "store");
          const dryWfPath = path.join(dryRoot, "data", "settings.json");
          fs.mkdirSync(dryStoreDir, { recursive: true, mode: 0o700 });
          fs.mkdirSync(path.dirname(dryWfPath), { recursive: true, mode: 0o700 });

          if (existedFlags.existedWorkflowSettings) {
            fs.copyFileSync(path.join(txPaths.extBackupDir, "workflow-settings.json"), dryWfPath);
          } else {
            const defaultSerialized = settingsMod.serializeWorkflowSettingsForDisk(
              settingsMod.DEFAULT_WORKFLOW_SETTINGS
            );
            fs.writeFileSync(dryWfPath, JSON.stringify(defaultSerialized, null, 2) + "\n", { mode: 0o600 });
          }
          settingsMod.normalizeWorkflowSettings(JSON.parse(fs.readFileSync(dryWfPath, "utf8")));

          if (existedFlags.existedProviders) {
            fs.copyFileSync(
              path.join(txPaths.extBackupDir, "providers.json"),
              path.join(dryStoreDir, "providers.json")
            );
          }
          if (existedFlags.existedRuntimeSettings) {
            fs.copyFileSync(
              path.join(txPaths.extBackupDir, "runtime-settings.json"),
              path.join(dryStoreDir, "settings.json")
            );
          }

          const dryCtx = runtimeMod.resolveRuntimeContext({
            codexHome: targetCtx.codexHome,
            storeDir: dryStoreDir,
            workflowSettingsPath: dryWfPath,
            brainRoot: path.join(dryRoot, "brain")
          });
          const dryRes = providersMod.migrateLegacyProvidersAndSettingsLocked(dryCtx, {
            now: migrationNow,
            ownerTxId: tx.txId
          });
          assertRoutesValid({
            settingsMod,
            providersMod,
            ctx: dryCtx,
            label: "Pre-live git dry migration"
          });
          expectedPostHashes = {
            workflowSettings: dryRes.settingsChanged
              ? hashFileState(dryWfPath)
              : { ...preHashes.workflowSettings },
            providers: dryRes.providersMigrated
              ? hashFileState(path.join(dryStoreDir, "providers.json"))
              : { ...preHashes.providers },
            runtimeSettings: dryRes.runtimeChanged
              ? hashFileState(path.join(dryStoreDir, "settings.json"))
              : { ...preHashes.runtimeSettings }
          };
        } finally {
          fs.rmSync(dryRoot, { recursive: true, force: true });
        }

        // Persist expectedPostHashes and externalMutated: true BEFORE live migration writes.
        tx.expectedPostHashes = expectedPostHashes;
        tx.externalMutated = true;
        writeFileAtomic(txPaths.txPath, JSON.stringify(tx, null, 2) + "\n", 0o600);

        providersMod.migrateLegacyProvidersAndSettingsLocked(targetCtx, {
          now: migrationNow,
          ownerTxId: tx.txId,
          ...(deps.migrationOpts || {})
        });
        assertRoutesValid({
          settingsMod,
          providersMod,
          ctx: targetCtx,
          label: "Post-merge live migration"
        });

        const verifySidecarFn = deps.verifySidecarBundleImpl || syncCoreMod.verifySidecarBundle;
        if (typeof verifySidecarFn !== "function") {
          throw makeError("GIT_UPDATE_FAILED", "Post-merge remote-sync-core.mjs is missing verifySidecarBundle.");
        }
        sidecarCheck = await verifySidecarFn(targetDir, latestVersion);

        const handshakeFn = deps.runMcpStdioHandshakeImpl || syncCoreMod.runMcpStdioHandshake;
        if (typeof handshakeFn !== "function") {
          throw makeError("GIT_UPDATE_FAILED", "Post-merge remote-sync-core.mjs is missing runMcpStdioHandshake.");
        }
        if (!Number.isInteger(syncCoreMod.EXPECTED_MCP_TOOL_COUNT)) {
          throw makeError("GIT_UPDATE_FAILED", "Post-merge remote-sync-core.mjs is missing integer EXPECTED_MCP_TOOL_COUNT.");
        }
        const serverScriptPath = path.join(targetDir, "mcp", "server.mjs");
        mcpHandshake = await handshakeFn({
          serverScriptPath,
          env: {
            ...process.env,
            CODEX_HOME: targetCtx.codexHome,
            MY_WORKFLOW_STORE_DIR: targetCtx.storeDir,
            MY_WORKFLOW_SETTINGS_PATH: targetCtx.workflowSettingsPath,
            MY_WORKFLOW_BRAIN_ROOT: targetCtx.brainRoot
          },
          expectedVersion: latestVersion,
          expectedToolCount: syncCoreMod.EXPECTED_MCP_TOOL_COUNT
        });

        // 10. Commit and clean artifacts.
        tx.phase = "committed";
        writeFileAtomic(
          txPaths.txPath,
          JSON.stringify(
            {
              kind: "git_update",
              txId: tx.txId,
              phase: "committed",
              liveModulesDir: tx.liveModulesDir,
              stagingModulesDir: tx.stagingModulesDir,
              backupModulesDir: tx.backupModulesDir,
              extBackupDir: tx.extBackupDir,
              isolatedModDir: tx.isolatedModDir
            },
            null,
            2
          ) + "\n",
          0o600
        );
      } catch (err) {
        rollbackGitUpdateTransaction({
          txPath: txPaths.txPath,
          tx,
          configDir: txPaths.configDir,
          txDir: txPaths.txDir,
          gitRunner: runGit
        });
        throw err;
      } finally {
        if (isolatedModDir) {
          fs.rmSync(isolatedModDir, { recursive: true, force: true });
        }
      }

      fs.rmSync(txPaths.npmBackupDir, { recursive: true, force: true });
      fs.rmSync(txPaths.npmStagingDir, { recursive: true, force: true });
      fs.rmSync(txPaths.extBackupDir, { recursive: true, force: true });
      fs.rmSync(txPaths.txPath, { force: true });

      return {
        ok: true,
        mode: "git",
        previousVersion,
        version: latestVersion,
        prevSha,
        targetSha: releaseCommitSha,
        targetDir,
        sidecarCheck,
        mcpHandshake
      };
    },
    {
      storeDirOverride: input.storeDir,
      workflowSettingsPathOverride: input.workflowSettingsPath
    }
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;

if (isEntrypoint) {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    raw += chunk;
  });
  process.stdin.on("end", () => {
    const input = JSON.parse(raw);
    runGitUpdateWorker(input)
      .then((res) => {
        process.stdout.write(`${GIT_UPDATE_RESULT_PREFIX}${JSON.stringify(res)}\n`);
      })
      .catch((err) => {
        const failure = {
          ok: false,
          code: err?.code || "GIT_UPDATE_FAILED",
          error: err?.message || String(err),
          activeJobIds: err?.activeJobIds,
          conflictDir: err?.conflictDir,
          conflicts: err?.conflicts,
          gitConflict: err?.gitConflict
        };
        process.stdout.write(`${GIT_UPDATE_RESULT_PREFIX}${JSON.stringify(failure)}\n`);
        process.exitCode = 1;
      });
  });
}
