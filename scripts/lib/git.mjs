// Read-only git scope detection for Codex reviews.
// Enforces read-only subcommands, shell:false, timeout:15000, non-interactive env, and validated refs.
import { spawnSync } from "node:child_process";

const ALLOWED_GIT_SUBCOMMANDS = new Set(["status", "diff", "rev-parse"]);
const GIT_REF_RE = /^[A-Za-z0-9._/^~@-]{1,128}$/;

export function validateGitRef(ref) {
  if (typeof ref !== "string" || !GIT_REF_RE.test(ref) || ref.startsWith("-")) {
    throw new Error(`Invalid git ref "${ref}".`);
  }
  return ref;
}

/**
 * Run a read-only git command synchronously and return trimmed stdout (or "" on failure).
 * @param {string[]} args
 * @param {string} cwd
 */
export function git(args, cwd, { allowFailure = false } = {}) {
  if (!Array.isArray(args) || args.length === 0 || !ALLOWED_GIT_SUBCOMMANDS.has(args[0])) {
    throw new Error(`Disallowed git subcommand "${args?.[0]}".`);
  }
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    timeout: 15_000,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0"
    }
  });
  if (result.error) {
    if (allowFailure) return "";
    throw result.error;
  }
  if (result.status !== 0) {
    if (allowFailure) return "";
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(`git ${args.join(" ")} failed (${result.status})${detail ? `: ${detail}` : ""}`);
  }
  return (result.stdout ?? "").trim();
}

/** @param {string} cwd */
export function isGitRepo(cwd) {
  return git(["rev-parse", "--is-inside-work-tree"], cwd, { allowFailure: true }) === "true";
}

/**
 * Summarise what would be reviewed so the caller can size the run.
 * @param {string} cwd
 * @param {{ base?: string|null, scope?: string }} options
 * @returns {{ empty: boolean, summary: string, base: string|null, scope: string }}
 */
export function describeReviewTarget(cwd, options = {}) {
  const scope = options.scope ?? "auto";
  const base = options.base ?? null;

  if (scope === "branch" || (scope === "auto" && base)) {
    const ref = validateGitRef(base ?? "main");
    const stat = git(["diff", "--shortstat", `${ref}...HEAD`, "--"], cwd);
    const names = git(["diff", "--name-only", `${ref}...HEAD`, "--"], cwd);
    return {
      empty: names.length === 0,
      summary: stat || "no committed differences from base",
      base: ref,
      scope: "branch"
    };
  }

  // working-tree (default): staged + unstaged + untracked
  const status = git(["status", "--short", "--untracked-files=all"], cwd);
  const staged = git(["diff", "--shortstat", "--cached", "--"], cwd);
  const unstaged = git(["diff", "--shortstat", "--"], cwd);
  const summaryParts = [];
  if (staged) summaryParts.push(`staged: ${staged}`);
  if (unstaged) summaryParts.push(`unstaged: ${unstaged}`);
  return {
    empty: status.length === 0,
    summary: summaryParts.join("; ") || (status ? "untracked changes only" : "clean working tree"),
    base,
    scope: "working-tree"
  };
}
