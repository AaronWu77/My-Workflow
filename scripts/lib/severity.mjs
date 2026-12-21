// Canonical 4-tier severity normalization and shared finding line matcher.
export const CANONICAL_SEVERITIES = Object.freeze(["CRITICAL", "HIGH", "MEDIUM", "LOW"]);
export const BLOCKING_SEVERITIES = Object.freeze(["CRITICAL", "HIGH", "MEDIUM"]);

const SEVERITY_MAP = Object.freeze({
  CRITICAL: "CRITICAL",
  P0: "CRITICAL",
  BLOCKER: "CRITICAL",
  HIGH: "HIGH",
  P1: "HIGH",
  MAJOR: "HIGH",
  MEDIUM: "MEDIUM",
  P2: "MEDIUM",
  WARNING: "MEDIUM",
  LOW: "LOW",
  P3: "LOW",
  MINOR: "LOW",
  INFO: "LOW"
});

export const SEVERITY_LINE_RE =
  /^(?:(?:#{1,4}|[-*+])\s+(?:\d+\.\s+)?|\d+\.\s+)(?:\*\*)?\[?(P[0-3]|CRITICAL|HIGH|MEDIUM|LOW|MAJOR|MINOR|BLOCKER|WARNING|INFO)\]?(?:\*\*)?[\s:\-：]+(.+)$/i;

export const SEVERITY_SUMMARY_RE =
  /^`?SEVERITY_SUMMARY:\s*CRITICAL=(\d+)\s+HIGH=(\d+)\s+MEDIUM=(\d+)\s+LOW=(\d+)`?$/;

/**
 * Normalize a raw severity token into one of CRITICAL | HIGH | MEDIUM | LOW,
 * or null if unrecognized.
 * @param {string} raw
 * @returns {"CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | null}
 */
export function normalizeSeverity(raw) {
  if (typeof raw !== "string") return null;
  return SEVERITY_MAP[raw.trim().toUpperCase()] ?? null;
}

export function createEmptySeverityCounts() {
  return { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
}
