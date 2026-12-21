// Generic privacy leak scanner for git-tracked files and staged release directories.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SELF_REL_PATH = "scripts/check-privacy.mjs";
const SKIP_DIRS = new Set([".git", "node_modules"]);
const ALLOWED_USER_PLACEHOLDERS = new Set([
  "user",
  "you",
  "your-user",
  "example",
  "runner",
  "ubuntu",
  "admin"
]);

const PRIVACY_RULES = Object.freeze([
  {
    name: "rfc1918-ipv4",
    regex:
      /\b(?:10(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}|192\.168(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2})\b/g
  },
  {
    name: "win-user-home",
    regex: /[A-Za-z]:[\\/]+Users[\\/]+([^\\/"'\s<>|*?]+)[\\/]/gi,
    allowMatch: (match) => ALLOWED_USER_PLACEHOLDERS.has(match[1].toLowerCase())
  },
  {
    name: "posix-user-home",
    regex: /(?<![A-Za-z0-9:/._-])\/(?:Users|home)\/([^/"'\s<>|*?]+)\//g,
    allowMatch: (match) => ALLOWED_USER_PLACEHOLDERS.has(match[1].toLowerCase())
  },
  {
    name: "credential-sk-proj",
    regex: /\bsk-proj-/g
  },
  {
    name: "credential-ghp",
    regex: /\bghp_/g
  },
  {
    name: "credential-github-pat",
    regex: /\bgithub_pat_/g
  },
  {
    name: "credential-aws-akia",
    regex: /\bAKIA[0-9A-Z]{16}\b/g
  },
  {
    name: "private-key-header",
    regex: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/g
  }
]);

function normalizeRelPath(relPath) {
  return relPath.replace(/\\/g, "/");
}

function shouldSkipRelPath(relPath) {
  return normalizeRelPath(relPath) === SELF_REL_PATH;
}

export function scanTextForPrivacyIssues(text, fileLabel = "<text>") {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of PRIVACY_RULES) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(line)) !== null) {
        if (rule.allowMatch && rule.allowMatch(match)) continue;
        findings.push({ file: fileLabel, line: i + 1, rule: rule.name });
        break;
      }
    }
  }
  return findings;
}

function scanSingleFile(absPath, relPath, findings) {
  const normRel = normalizeRelPath(relPath);
  if (shouldSkipRelPath(normRel)) return false;
  const lst = fs.lstatSync(absPath);
  if (!lst.isFile() || lst.isSymbolicLink()) return false;
  const buf = fs.readFileSync(absPath);
  if (buf.includes(0)) return false;
  const text = buf.toString("utf8");
  findings.push(...scanTextForPrivacyIssues(text, normRel));
  return true;
}

function walkDirFiles(dirPath, rootPath, findings, state) {
  for (const name of fs.readdirSync(dirPath).sort()) {
    const absPath = path.join(dirPath, name);
    const relPath = normalizeRelPath(path.relative(rootPath, absPath));
    const lst = fs.lstatSync(absPath);
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walkDirFiles(absPath, rootPath, findings, state);
      continue;
    }
    if (lst.isFile() && scanSingleFile(absPath, relPath, findings)) {
      state.scannedFiles += 1;
    }
  }
}

export function scanDirectory(targetDir) {
  const resolved = path.resolve(targetDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Directory does not exist or is not a directory: ${resolved}`);
  }
  const findings = [];
  const state = { scannedFiles: 0 };
  walkDirFiles(resolved, resolved, findings, state);
  return { ok: findings.length === 0, mode: "dir", target: resolved, scannedFiles: state.scannedFiles, findings };
}

export function scanGitTracked(repoRoot = process.cwd()) {
  const resolved = path.resolve(repoRoot);
  const raw = execFileSync("git", ["-C", resolved, "ls-files", "-z"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  const files = raw.split("\0").filter(Boolean);
  const findings = [];
  let scannedFiles = 0;
  for (const rel of files) {
    const normRel = normalizeRelPath(rel);
    if (shouldSkipRelPath(normRel)) continue;
    const abs = path.join(resolved, rel);
    if (!fs.existsSync(abs)) continue;
    if (scanSingleFile(abs, normRel, findings)) {
      scannedFiles += 1;
    }
  }
  return { ok: findings.length === 0, mode: "git-tracked", target: resolved, scannedFiles, findings };
}

export function parsePrivacyArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error("argv must be an array.");
  }
  let gitTracked = false;
  let dir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--git-tracked") {
      gitTracked = true;
    } else if (arg === "--dir") {
      if (i + 1 >= argv.length || !argv[i + 1]) {
        throw new Error("Missing value for --dir.");
      }
      dir = argv[++i];
    } else if (arg.startsWith("--dir=")) {
      const val = arg.slice("--dir=".length);
      if (!val) throw new Error("Missing value for --dir.");
      dir = val;
    } else {
      throw new Error(`Unknown argument "${arg}". Expected --git-tracked or --dir <path>.`);
    }
  }
  if (gitTracked === Boolean(dir)) {
    throw new Error("Specify exactly one of --git-tracked or --dir <path>.");
  }
  return { gitTracked, dir };
}

export function runPrivacyCheckCli(argv = process.argv.slice(2), { cwd = process.cwd() } = {}) {
  const opts = parsePrivacyArgs(argv);
  return opts.gitTracked ? scanGitTracked(cwd) : scanDirectory(path.resolve(cwd, opts.dir));
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href;

if (isEntrypoint) {
  try {
    const result = runPrivacyCheckCli();
    if (!result.ok) {
      const lines = result.findings.map((f) => `${f.file}:${f.line} [${f.rule}]`);
      process.stderr.write(`Privacy check failed (${result.findings.length} finding(s)):\n${lines.join("\n")}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`Privacy check passed (${result.scannedFiles} file(s) scanned).\n`);
    }
  } catch (err) {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
}
