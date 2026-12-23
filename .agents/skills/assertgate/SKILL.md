---
name: assertgate
description: >-
  Run a two-layer AI-assisted QA workflow with AssertGate. Layer 1 (you) briefs,
  watches, steers, audits claim-by-claim against screenshots, and renders a
  human-facing report; Layer 2 (sandboxed subagent) executes in Playwright via
  the assertgate MCP server.
---

# AssertGate — Antigravity Lead / Auditor Skill

Read the canonical operating manual in `agents/lead-auditor.md` for full rules. Below are the Antigravity-specific mechanics for driving Layer 2.

## Prerequisites

Ensure the `assertgate` MCP server is registered in `~/.gemini/config/mcp_config.json` (run `node src/cli/init.mjs --mcp-config` to print the exact snippet).

## Running a Test (`<runId>`)

1. **Brief:** Ensure `runs/<runId>/brief.json` exists, matches `schemas/brief.schema.json`, and targets an origin listed in `assertgate.config.json`.
2. **Define Layer 2 subagent (once per session):**
   - Read `agents/executor.md`.
   - Call `define_subagent`:
     - `Name: "assertgate-executor"`
     - `Description: "Sandboxed Playwright browser QA executor for AssertGate runs."`
     - `EnableMCPTools: true`
     - `EnableWriteTools: false`
     - `EnableSubagentTools: false`
     - `SystemPrompt: <full contents of agents/executor.md>`
3. **Launch Layer 2:**
   - Call `invoke_subagent`:
     - `TypeName: "assertgate-executor"`
     - `Role: "QA Browser Executor"`
     - `Model: "flash"` (or your preferred fast/cheap model)
     - `Prompt: "Run <runId>."`
   - Keep the returned `conversationId` for steering.
4. **Arm the Watchdog in parallel:**
   - Run `node src/cli/watch.mjs <runId> --exit-on-alarm` as a background command (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 1800`).
   - Do not poll; Antigravity will notify you when Layer 2 finishes or when the watchdog exits with code `4` on an alarm.
5. **Steer on Alarms (exit code 4):**
   - Inspect `.assertgate/runs/<runId>/events.jsonl` and any captures in `.assertgate/evidence/<runId>/`.
   - Steer Layer 2 with `send_message(Recipient: <conversationId>, Message: "...")` (or append a line to `runs/<runId>/steer.md`).
   - For scope/fixture changes, edit `runs/<runId>/brief.json` first and tell Layer 2 to call `scope_define` without `run_begin`.
   - Re-arm `node src/cli/watch.mjs <runId> --exit-on-alarm`.
6. **Audit Gate:**
   - Run `node src/cli/evidence-table.mjs <runId>` — inspect mismatches first.
   - Open every cited screenshot in `.assertgate/evidence/<runId>/` with `read_file` and verify each claim independently.
   - Review `lessonsProposed` in `runs/<runId>/handoff.json` and promote durable traps into `lessons.yaml`.
7. **Report & Stop:**
   - Run `node src/cli/report.mjs <runId>` to write `runs/<runId>/report.md`.
   - Present the verdict, key findings, side effects, and link to `runs/<runId>/report.md`, then stop and wait for human instruction before posting externally.
