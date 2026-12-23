# AssertGate

**Two-layer AI-assisted QA engine: Lead/Auditor briefs and verifies while a sandboxed Playwright MCP executor captures claim-checked proof.**

Single-agent AI testing tends to fail in predictable ways: the same model that clicks around also grades its own homework, quietly downgrades failed checks, hallucinates values it didn't verify on screen, or burns expensive reasoning tokens clicking login forms.

**AssertGate** splits AI-assisted testing into two strict layers connected by machine-checked contracts:

```text
Human Tester
   │  names issue / approves final post (passive gate)
   ▼
Layer 1: Lead / Auditor (strong model)
   ├── writes runs/<id>/brief.json (S1..Sn claims + target + fixtures)
   ├── arms watchdog (watch.mjs --exit-on-alarm) & steers mid-run
   ├── audits handoff.json claim-by-claim (evidence-table.mjs + screenshots)
   ├── promotes durable traps -> lessons.yaml
   └── renders runs/<id>/report.md -> STOPS for human review
   │
   │  brief.json / steer.md ──────►        ◄────── handoff.json / events.jsonl / PNGs
   ▼
Layer 2: Executor (fast/cheap sandboxed subagent)
   ├── Playwright MCP server (origin-gated, no shell, no file writes)
   ├── live claim-check on every capture(claim) (PNG + DOM snapshot)
   ├── read-only api_get for backend state readback
   └── records structured steps + trace.zip (audit-only)
```

---

## Key Features

- **Strict separation of judgement and execution:** Layer 1 owns scope, test data, audit, and reporting. Layer 2 can only drive the authorized target origin, read files, and run read-only `GET` checks.
- **Live Claim-Check (anti-hallucination gate):** Every `capture(claim)` saves both a PNG screenshot and a DOM/text snapshot (`e<n>.json`), cross-checking quoted strings and numbers against what is actually rendered (`ok` / `unchecked` / `mismatch`) and flagging blank pages immediately.
- **Live Watchdog & Mid-Run Steering:** `watch.mjs` tails `events.jsonl` and raises alarms on failure bursts, repeated scripts, destructive clicks, hung calls, idle stalls, blank captures, or refused handoffs. Layer 1 can steer Layer 2 mid-run via messaging or `runs/<id>/steer.md`, or amend `brief.json` and reload scope without restarting.
- **Real-Browser Testing Primitives:**
  - Strict origin allowlist (`allowedOrigins`) — blocks off-target navigation, raw `context()`, and forged `screenshot({ path })`.
  - Multi-user concurrency (`app.workstation('B', 'role')`) & same-user tabs (`app.tab('B', { fresh })`).
  - Safe native dialogs (`confirm`/`prompt` auto-dismissed unless explicitly announced with `expectDialog('accept')`).
  - Screen/DPI viewport simulation (`"1366x768@125%"`) with visible scrollbars.
  - Key-by-key typing (`type` vs `fill`), forward-only browser `clock()`, curated `testfiles/` uploads, and automatic CSV/text download preview windows.
- **Self-Improving Curated Memory (`lessons.yaml`):** Layer 2 proposes recurring UI traps in `lessonsProposed`; Layer 1 reviews and promotes durable ones to `lessons.yaml`, which the MCP server injects automatically whenever matching routes are visited.
- **Agent-Agnostic Out of the Box:** Drop-in setup for **Antigravity**, **Claude Code**, and **Codex**.

---

## 5-Minute Quickstart (Runnable Demo)

AssertGate ships with a zero-dependency Expense Tracker demo app (`demo-app/server.mjs`) that includes a login flow, a keyup-only filter, a native `confirm()` dialog, a read-only JSON API, and **one intentional rounding defect** in the approved total.

### 1. Install dependencies & Chromium

```bash
npm install
npx playwright install chromium
```

### 2. Verify everything offline + end-to-end

```bash
npm test
```

This runs unit tests (claim-check, watchdog, report renderer) **and** a live end-to-end Playwright MCP run against the built-in demo app.

### 3. Try it with your AI agent

Start the demo app in one terminal:

```bash
npm run demo
# Listening at http://127.0.0.1:4173
```

Configure the `assertgate` MCP server for your coding agent (print ready-to-paste snippets):

```bash
node src/cli/init.mjs --mcp-config
```

- **Claude Code:** `.mcp.json`, `.claude/skills/assertgate/SKILL.md`, and `.claude/agents/assertgate-executor.md` are already in the repo root — open this folder and say: `Run DEMO-1`.
- **Antigravity:** Add the `assertgate` snippet to `~/.gemini/config/mcp_config.json`, open this folder (`.agents/skills/assertgate/SKILL.md` + `GEMINI.md` load automatically), and say: `Run DEMO-1`.
- **Codex:** Add the TOML snippet to `~/.codex/config.toml`, open this folder (`AGENTS.md` loads automatically), and say: `Run DEMO-1`.

Watch Layer 1 brief → Layer 2 execute `S1–S4`, catch the `$197.00` vs `$198.40` bug with live claim-checked screenshots → Layer 1 audit via `evidence-table.mjs` and generate `runs/DEMO-1/report.md`!

---

## Adapting AssertGate to Your Own App

1. **Authorize your staging/dev origin** in `assertgate.config.json`:
   ```json
   {
     "allowedOrigins": ["https://staging.example.com"]
   }
   ```
   *(Never add production URLs to `allowedOrigins`.)*
2. **Add your app's shortcuts** in `app-helpers.mjs` (login, navigation, common modals) so Layer 2 scripts stay short and readable.
3. **Add upload fixtures** to `testfiles/` (Layer 2 can only upload bare filenames from this directory).
4. **Scaffold a run brief:**
   ```bash
   node src/cli/assertgate.mjs init --run ISSUE-101 --url https://staging.example.com --goal "Verify checkout discount code"
   ```
5. **Point your AI agent at the run:** `"Run ISSUE-101"`.

---

## CLI Reference

| Command | Purpose |
| --- | --- |
| `node src/cli/assertgate.mjs init --run <id> --url <url>` | Scaffold `runs/<id>/brief.json` |
| `node src/cli/assertgate.mjs init --mcp-config` | Print MCP configs for Antigravity, Claude Code & Codex |
| `node src/cli/assertgate.mjs watch <id> --exit-on-alarm` | Live watchdog over `.assertgate/runs/<id>/events.jsonl` |
| `node src/cli/assertgate.mjs watch --replay <file>` | Test watch rules offline against a saved trajectory |
| `node src/cli/assertgate.mjs evidence <id> [--cited]` | Audit table sorting claim-check mismatches first |
| `node src/cli/assertgate.mjs report <id> [--stdout]` | Render human-facing `runs/<id>/report.md` |

---

## Repository Layout

```text
assertgate/
├── assertgate.config.json     # Origins, directories, browser & claim-check config
├── app-helpers.mjs            # Pluggable app helpers exposed as `app.*` in browser_script
├── lessons.yaml               # Curated executor lessons auto-injected by route
├── schemas/                   # JSON Schemas for brief.json and handoff.json
├── src/
│   ├── mcp/                   # Layer 2 sandboxed Playwright stdio MCP server
│   └── cli/                   # Layer 1 tools (watch, evidence-table, report, init)
├── agents/                    # Canonical Layer 1 & Layer 2 system instructions
├── .agents/ .claude/ .mcp.json GEMINI.md CLAUDE.md AGENTS.md
├── demo-app/                  # Zero-dependency demo web app with intentional defect
├── runs/DEMO-1/brief.json     # Ready-to-run sample brief
└── test/                      # Unit + live Playwright MCP end-to-end test suite
```

## License

MIT — see [LICENSE](./LICENSE).
