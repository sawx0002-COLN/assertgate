#!/usr/bin/env node
/**
 * Unified AssertGate CLI entrypoint.
 */
import { runEvidenceTableCli } from './evidence-table.mjs'
import { runInitCli } from './init.mjs'
import { runReportCli } from './report.mjs'
import { runWatchCli } from './watch.mjs'

const [cmd, ...rest] = process.argv.slice(2)

if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log(`assertgate — two-layer AI QA engine

Commands:
  assertgate init --run <id> --url <url> [--goal "..."]   Create a brief.json scaffold
  assertgate init --mcp-config                             Print MCP configs for Antigravity, Claude Code & Codex
  assertgate watch <runId> [--exit-on-alarm] [--verbose]   Watch Layer 2 trajectory for alarms & handoff
  assertgate watch --replay <events.jsonl>                 Replay saved events offline against watch rules
  assertgate evidence <runId> [--cited]                    Print claim-check audit table (mismatches first)
  assertgate report <runId> [--stdout]                     Generate human-facing Markdown report from handoff.json
`)
  process.exit(0)
}

if (cmd === 'watch') {
  process.exit(await runWatchCli(rest))
} else if (cmd === 'evidence') {
  process.exit(runEvidenceTableCli(rest))
} else if (cmd === 'report') {
  process.exit(runReportCli(rest))
} else if (cmd === 'init') {
  process.exit(runInitCli(rest))
} else {
  console.error(`assertgate: unknown command "${cmd}". Run "assertgate --help".`)
  process.exit(1)
}
