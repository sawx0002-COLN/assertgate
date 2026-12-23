# AssertGate Workspace (Claude Code)

This repository runs a **two-layer AI-assisted QA workflow**.

- When asked to test an issue, PR, feature, or run ID (e.g., `run DEMO-1`), follow `.claude/skills/assertgate/SKILL.md` and `agents/lead-auditor.md`.
- **Layer 1 (you):** Scope, prepare test data, write `runs/<runId>/brief.json`, spawn `.claude/agents/assertgate-executor.md`, watch `src/cli/watch.mjs`, audit claims against screenshots with `src/cli/evidence-table.mjs`, promote durable traps to `lessons.yaml`, and generate `runs/<runId>/report.md`.
- **Layer 2 (`assertgate-executor` subagent):** Sandboxed execution only via `.mcp.json` (`mcp__assertgate__*` + `Read`).
- Always stop at the passive human approval gate before posting to any external tracker.
