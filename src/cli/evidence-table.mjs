#!/usr/bin/env node
/**
 * AssertGate Evidence Table — Layer 1's audit view over a run's captures and claim checks.
 * Mismatches are sorted first so the auditor inspects suspect screenshots immediately.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../mcp/config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONFIG = path.resolve(HERE, '..', '..', 'assertgate.config.json')

const clip = (text, max) => {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

export function formatEvidenceTable(run, handoff = null, { citedOnly = false } = {}) {
  const lines = []
  const citedBy = new Map()
  for (const claim of handoff?.claims ?? []) {
    for (const ev of claim.evidence ?? []) {
      citedBy.set(ev.id, [...(citedBy.get(ev.id) ?? []), `${claim.scope}:${claim.result}`])
    }
  }

  const stepOf = new Map()
  for (const step of handoff?.procedure?.steps ?? []) {
    for (const line of step.lines ?? []) {
      for (const ev of line.evidence ?? []) stepOf.set(ev.id, step.n)
    }
  }

  const evidence = (run.evidence ?? []).filter((item) => !citedOnly || citedBy.has(item.id))
  const statusOf = (item) => item.check?.status ?? 'unchecked'
  const order = { mismatch: 0, unchecked: 1, ok: 2 }

  const counts = {}
  for (const item of evidence) counts[statusOf(item)] = (counts[statusOf(item)] ?? 0) + 1
  const summary = Object.entries(counts)
    .map(([k, v]) => `${v} ${k}`)
    .join(', ')

  lines.push(
    `Claim check — run ${run.runId}: ${evidence.length} capture(s)${citedOnly ? ' (cited only)' : ''} — ${summary || 'none'}`
  )

  const mismatches = evidence.filter((item) => statusOf(item) === 'mismatch')
  if (mismatches.length > 0) {
    lines.push('')
    lines.push('MISMATCHES (inspect these screenshots first; unresolved cited mismatches fail audit):')
    for (const item of mismatches) {
      const ws = item.workstation ? ` [ws:${item.workstation}]` : ''
      const cited = (citedBy.get(item.id) ?? ['-']).join(', ')
      lines.push(`  ${item.id}${ws}  cited=${cited}  heading=${item.check?.heading ?? '-'}`)
      lines.push(`    claim: ${clip(item.claim, 160)}`)
      for (const p of item.check?.problems ?? []) lines.push(`    - ${p}`)
    }
  }

  const badObserved = (handoff?.claims ?? []).filter((c) => c.observedCheck === 'mismatch')
  if (badObserved.length > 0) {
    lines.push('')
    lines.push('OBSERVED TEXT mismatches against cited snapshots:')
    for (const w of handoff?.procedure?.warnings ?? []) {
      if (w.startsWith('claim check:') && w.includes('observed:')) {
        lines.push(`  - ${w.slice('claim check: '.length)}`)
      }
    }
  }

  lines.push('')
  lines.push('  id    step  check      cited              heading                  claim')
  const sorted = [...evidence].sort(
    (a, b) => (order[statusOf(a)] ?? 3) - (order[statusOf(b)] ?? 3) || Number(a.id.slice(1)) - Number(b.id.slice(1))
  )
  for (const item of sorted) {
    lines.push(
      `  ${item.id.padEnd(5)} ${String(stepOf.get(item.id) ?? '-').padEnd(5)} ${statusOf(item).padEnd(10)} ${clip((citedBy.get(item.id) ?? ['-']).join(','), 18).padEnd(18)} ${clip(item.check?.heading ?? '-', 24).padEnd(24)} ${clip(item.claim, 80)}`
    )
  }

  return lines.join('\n')
}

export function runEvidenceTableCli(rawArgs) {
  const args = [...rawArgs]
  const cfgIdx = args.indexOf('--config')
  let configPath = process.env.ASSERTGATE_CONFIG ?? DEFAULT_CONFIG
  if (cfgIdx >= 0) {
    configPath = args[cfgIdx + 1]
    args.splice(cfgIdx, 2)
  }
  const citedOnly = args.includes('--cited')
  const runId = args.find((a) => !a.startsWith('--'))
  if (!runId) {
    console.error('Usage: assertgate evidence <runId> [--cited] [--config path]')
    return 2
  }
  const config = loadConfig(configPath)
  const runPath = path.join(config.stateDir, runId, 'run.json')
  if (!fs.existsSync(runPath)) {
    console.error(`evidence-table: no run state at ${runPath}`)
    return 2
  }
  const run = JSON.parse(fs.readFileSync(runPath, 'utf8'))
  const handoffPath = path.join(config.runsDir, runId, 'handoff.json')
  const handoff = fs.existsSync(handoffPath) ? JSON.parse(fs.readFileSync(handoffPath, 'utf8')) : null
  console.log(formatEvidenceTable(run, handoff, { citedOnly }))
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(runEvidenceTableCli(process.argv.slice(2)))
}
