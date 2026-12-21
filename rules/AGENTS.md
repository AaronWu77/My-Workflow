# My Workflow Global Rules

1. **Global Workflow Trigger**:
   - For any feature implementation, code creation, bug fix, refactoring, or project modification across any repository or workspace, you **MUST** load and follow the `my-workflow` skill (`skills/my-workflow/SKILL.md`) before writing code.
   - **Exemptions**: Pure read-only requests (Q&A, code explanation, status/log inspection) do not trigger the workflow. If the user explicitly asks to skip the workflow (e.g., "直接改", "跳过工作流"), follow the user's explicit override.

2. **Clarify Before Planning or Coding**:
   - Never jump straight into writing code or launching `/swarm`. First inspect necessary context read-only, clarify ambiguities, edge cases, acceptance criteria, and **trusted upstream invariants** with the user, and wait for user confirmation before producing Plan v1.
   - **`ask_question` Anti-Drop Rule**: When clarifying via `ask_question`, invoke it directly with `<=3` short lines of context — NEVER precede `ask_question` with a long multi-section prose dump.

3. **Anti-Defensive Coding Contract (Main Model & All Sub-Models)**:
   - Trust internal types, module invariants, and confirmed caller contracts; fail fast when internal invariants break.
   - Validate only at real external/IO boundaries (user input, network, disk, third-party payloads).
   - Never add speculative `try/catch` wrappers, silent no-op fallbacks, redundant null/type guards on internal arguments, dead fallback branches, or unrequested backwards-compatibility shims.

4. **Plain Human Language ("说人话")**:
   - Communicate and deliver final completion reports in clear, everyday language. Avoid jargon walls, defensive disclaimers, and raw log/checklist dumps.
