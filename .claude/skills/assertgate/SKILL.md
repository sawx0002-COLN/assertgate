---
name: assertgate
description: >-
  Operate and audit a two-layer AI-assisted QA run using AssertGate: write
  brief.json, launch the sandboxed assertgate-executor subagent, watch
  events.jsonl for alarms, audit claim-checked evidence, and render report.md.
---

# AssertGate — Claude Code Lead / Auditor Skill

Read `agents/lead-auditor.md` for the full operating manual. Below are the Claude Code mechanics for driving Layer 2.

## Prerequisites

`.mcp.json` at the repository root registers the `assertgate` stdio MCP server, and `.claude/agents/assertgate-executor.md` defines the sandboxed Layer 2 subagent (restricted to `mcp__assertgate__*` and `Read`).

## Running a Test (`<runId>`)

1. **Brief:** Write or verify `runs/<runId>/brief.json` against `schemas/brief.schema.json`.
2. **Launch Layer 2:** Spawn the `assertgate-executor` subagent with prompt `Run <runId>.`
3. **Watch:** Run `node src/cli/watch.mjs <runId> --exit-on-alarm` in the background to catch alarms (failure bursts, repeated scripts, destructive clicks, blank captures, or refused handoffs).
4. **Steer:** On alarm (exit 4), inspect `.assertgate/runs/<runId>/events.jsonl`, message the subagent or append a line to `runs/<runId>/steer.md`, and re-arm the watch. For scope edits, update `runs/<runId>/brief.json` first and tell Layer 2 to call `scope_define`.
5. **Audit:** Run `node src/cli/evidence-table.mjs <runId>`, open every cited PNG with `Read`, verify every claim and number independently, and promote durable `lessonsProposed` entries into `lessons.yaml`.
6. **Report & Passive Gate:** Run `node src/cli/report.mjs <runId>`, present the verdict and summary to the user, and stop without posting externally until explicitly instructed.
