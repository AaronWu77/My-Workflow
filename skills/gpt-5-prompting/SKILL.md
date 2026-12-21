---
name: gpt-5-prompting
description: Guidance for shaping sharp, anti-defensive prompts when Gemini delegates tasks or reviews to Codex (`gpt-6.3-astra` and `gpt-6.2-sol`) or API providers. Use only to tighten the forwarded prompt.
disable-slash-command: true
---

# Shaping Prompts for Codex (`gpt-6.3-astra` / `gpt-6.2-sol`)

Codex performs best with a **specific, bounded, invariant-explicit** prompt. Use this guide to tighten the caller's request before forwarding — do not solve the task yourself first.

## 1. Core Prompting Rules

- **State the goal & verification check**: Describe the desired end state and how to verify it ("unit test X passes", "root cause identified with file:line"), letting Codex plan the implementation.
- **Name concrete targets**: Include file paths, symbols, commands, and verbatim error messages / stack traces.
- **Explicitly state trusted invariants (Prevents Defensive Coding)**:
  - Tell Codex what callers/types are already guaranteed internally (e.g., *"Assume `ctx.user` is already authenticated and validated upstream; do not add null guards or fallback shims"*).
  - If an interface should be changed cleanly in place, state *"Update callers directly; no backwards-compatibility aliases needed."*
- **Set explicit edit scope**:
  - Analysis / diagnosis only → omit `--write` and state *"Diagnose root cause only; do not propose speculative workarounds."*
  - Code modification → pass `--write` and state any boundaries (*"Touch only `src/auth/*`; no new dependencies"*).

## 2. Keep Out

- Do not add speculative edge cases or unrequested scope ("also add retries/fallbacks...").
- Do not feed Codex a half-baked implementation plan — state the problem, constraints, and invariants cleanly.
