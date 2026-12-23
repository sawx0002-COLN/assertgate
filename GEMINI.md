# AssertGate Workspace (Antigravity)

This repository runs a **two-layer AI-assisted QA workflow**.

- When asked to test an issue, PR, feature, or run ID (e.g., `run DEMO-1`), read and follow `.agents/skills/assertgate/SKILL.md` and `agents/lead-auditor.md`.
- **Layer 1 (you):** Brief (`runs/<runId>/brief.json`), watch (`src/cli/watch.mjs`), steer, audit (`src/cli/evidence-table.mjs` + visual screenshot inspection), promote lessons (`lessons.yaml`), and render `runs/<runId>/report.md`. Stop at the passive human approval gate.
- **Layer 2 (subagent `assertgate-executor`):** Sandboxed browser execution only (`agents/executor.md` + `assertgate` MCP server). Never call `assertgate` browser MCP tools directly from Layer 1 while Layer 2 is running.
