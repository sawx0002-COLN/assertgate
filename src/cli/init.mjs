#!/usr/bin/env node
/**
 * AssertGate Init — scaffold a new run brief or print MCP setup snippets
 * for Antigravity, Claude Code, and Codex.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../mcp/config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const DEFAULT_CONFIG = path.join(REPO_ROOT, 'assertgate.config.json')

function pullFlag(args, name, fallback) {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const v = args[i + 1]
  args.splice(i, 2)
  return v
}

export function printMcpConfigs(repoRoot = REPO_ROOT) {
  const serverPath = path.join(repoRoot, 'src', 'mcp', 'server.mjs').replace(/\\/g, '/')
  const configPath = path.join(repoRoot, 'assertgate.config.json').replace(/\\/g, '/')
  return [
    '=== Antigravity (~/.gemini/config/mcp_config.json) ===',
    JSON.stringify(
      {
        mcpServers: {
          assertgate: {
            command: 'node',
            args: [serverPath],
            env: { ASSERTGATE_CONFIG: configPath },
          },
        },
      },
      null,
      2
    ),
    '',
    '=== Claude Code (.mcp.json at repo root) ===',
    JSON.stringify(
      {
        mcpServers: {
          assertgate: {
            command: 'node',
            args: ['./src/mcp/server.mjs'],
            env: { ASSERTGATE_CONFIG: './assertgate.config.json' },
          },
        },
      },
      null,
      2
    ),
    '',
    '=== Codex (~/.codex/config.toml) ===',
    '[mcp_servers.assertgate]',
    'command = "node"',
    `args = ["${serverPath}"]`,
    `env = { ASSERTGATE_CONFIG = "${configPath}" }`,
  ].join('\n')
}

export function runInitCli(rawArgs) {
  const args = [...rawArgs]
  if (args.includes('--mcp-config')) {
    console.log(printMcpConfigs())
    return 0
  }

  const configPath = pullFlag(args, '--config', process.env.ASSERTGATE_CONFIG ?? DEFAULT_CONFIG)
  const runId = pullFlag(args, '--run', null)
  const url = pullFlag(args, '--url', 'http://127.0.0.1:4173')
  const goal = pullFlag(args, '--goal', 'Verify acceptance criteria for this change.')
  const title = pullFlag(args, '--title', runId ? `QA Run ${runId}` : 'QA Run')

  if (!runId) {
    console.log('Usage:')
    console.log('  assertgate init --run ISSUE-42 --url https://staging.example.com --goal "Verify checkout flow"')
    console.log('  assertgate init --mcp-config')
    return 0
  }

  const config = loadConfig(configPath)
  const runDir = path.join(config.runsDir, runId)
  fs.mkdirSync(runDir, { recursive: true })
  const outPath = path.join(runDir, 'brief.json')
  if (fs.existsSync(outPath)) {
    console.error(`init: ${outPath} already exists.`)
    return 1
  }

  const brief = {
    schema: 'assertgate-brief.v1',
    runId,
    title,
    goal,
    lane: 'standard',
    target: {
      baseUrl: url,
      expectedBuild: 'v1.0.0',
      reason: 'Staging environment for this ticket',
    },
    inScope: [
      'S1 Happy path succeeds: expected confirmation text is visible after reload',
      'S2 Validation blocks invalid input: inline error message is displayed',
    ],
    outOfScope: [],
    fixtures: [],
    notes: [
      'Replace S1/S2 with concrete acceptance claims and expected visible text.',
    ],
  }

  fs.writeFileSync(outPath, JSON.stringify(brief, null, 2) + '\n', 'utf8')
  console.log(`Created ${outPath}`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runInitCli(process.argv.slice(2)))
}
