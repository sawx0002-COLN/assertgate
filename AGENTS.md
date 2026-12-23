# AssertGate Workspace (Agent-Agnostic / Codex)

This repository implements a **two-layer AI-assisted QA engine** that works with any MCP-capable coding agent (Antigravity, Claude Code, Codex, etc.).

## How to operate it

1. Read `agents/lead-auditor.md` for your Layer 1 (Lead / Auditor) workflow.
2. Spawn a sandboxed Layer 2 subagent (or dedicated session) using `agents/executor.md` with access **only** to the `assertgate` MCP server (`src/mcp/server.mjs`) and read-only file inspection.
3. Print ready-to-use MCP configuration snippets for Antigravity, Claude Code, and Codex with:
   ```bash
   node src/cli/init.mjs --mcp-config
   ```
4. Key commands:
   - `npm run demo` — start the built-in Expense Tracker demo app (`http://127.0.0.1:4173`)
   - `node src/cli/assertgate.mjs init --run <id> --url <url>` — scaffold a `brief.json`
   - `node src/cli/assertgate.mjs watch <id> --exit-on-alarm` — tail Layer 2's trajectory for alarms
   - `node src/cli/assertgate.mjs evidence <id>` — inspect claim-check audit table (mismatches first)
   - `node src/cli/assertgate.mjs report <id>` — render `runs/<id>/report.md`
   - `npm test` — run unit + live Playwright MCP end-to-end tests
