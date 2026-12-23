#!/usr/bin/env node
/**
 * AssertGate Watchdog — Layer 1's live feed over Layer 2's events.jsonl trajectory.
 *
 * Quiet by default: surfaces alarms (failure bursts, repeated scripts, destructive controls,
 * hung tool calls, idle stalls, long browser stretches without evidence), refused handoffs,
 * delivered steers, blank-capture warnings, heartbeats, and final handoff.
 *
 * Exit codes:
 *   0 = handoff done
 *   2 = overall watch timeout
 *   3 = handoff blocked
 *   4 = alarm / refused handoff / blank warning (when --exit-on-alarm is set)
 *   5 = stalled (no activity and no open tool call past --stall)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../mcp/config.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONFIG = path.resolve(HERE, '..', '..', 'assertgate.config.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const WATCH_DEFAULTS = {
  heartbeatMs: 5 * 60e3,
  idleMs: 5 * 60e3,
  noEvidenceMs: 7 * 60e3,
  failBurst: 3,
  repeatRun: 4,
  graceMs: 2 * 60e3,
  stallMs: 15 * 60e3,
  pollMs: 2000,
}

const DESTRUCTIVE_RE = /\b(delete|remove|destroy|purge|drop|erase|wipe|terminate|cancel permanently)\b/i

const hhmm = (t) => {
  const d = new Date(t)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const mins = (ms) => `${Math.max(1, Math.round(ms / 60e3))}m`

export function createWatcher({ scriptTimeoutMs = 300000 } = {}) {
  const state = {
    calls: 0,
    evidence: 0,
    step: '',
    open: new Map(),
    recentScripts: [],
    fails: [],
    lastEvidenceAt: 0,
    lastEventAt: 0,
    lastBrowserAt: 0,
    startedAt: 0,
    alarmed: new Set(),
    handoff: null,
  }

  const alarm = (key, text) => {
    if (state.alarmed.has(key)) return []
    state.alarmed.add(key)
    return [`ALARM ${text}`]
  }

  const feed = (e) => {
    const out = []
    state.lastEventAt = Math.max(state.lastEventAt, e.time ?? 0)

    if (e.type === 'run/begin') {
      if (e.resumed !== true) {
        state.calls = state.open.size
        state.evidence = 0
        state.step = ''
        state.recentScripts = []
        state.fails = []
        state.alarmed.clear()
      }
      state.handoff = null
      state.lastEvidenceAt = e.time
      state.alarmed.delete('noevidence')
      out.push(`BEGIN run${e.resumed === true ? ' (resumed)' : ''} ${hhmm(e.time)}`)
    }

    if (e.type === 'tool/call') {
      const { name } = e
      const a = e.args ?? {}
      const code = String(a.code ?? '')
      state.open.clear()
      state.calls++
      state.handoff = null
      state.open.set(e.callId, {
        name,
        at: e.time,
        code,
        timeoutMs: Number(a.timeoutSeconds) > 0 ? Number(a.timeoutSeconds) * 1000 : undefined,
      })

      if (String(name).startsWith('browser_')) state.lastBrowserAt = e.time
      if (name === 'step_record') {
        const st = String(a.scope ?? '').trim()
        if (/^S\d/i.test(st)) state.step = st.toUpperCase()
      }
      if (name === 'scope_define') out.push('SCOPE loaded/reloaded from brief')

      const destructiveTarget =
        name === 'browser_act'
          ? String(a.action) === 'click' && DESTRUCTIVE_RE.test(String(a.selector ?? ''))
            ? String(a.selector)
            : null
          : /\.click\(|dispatchEvent/.test(code)
            ? [...code.matchAll(/(['"`])([^'"`\n]{2,60})\1/g)].map((m) => m[2]).find((t) => DESTRUCTIVE_RE.test(t)) ?? null
            : null
      if (destructiveTarget) {
        out.push(...alarm(`destructive:${e.callId ?? state.calls}`, `destructive control in ${name}: "${destructiveTarget}" (verify against brief)`))
      }

      if (name === 'browser_script') {
        state.recentScripts.push(code.replace(/\s+/g, ' ').trim())
        if (state.recentScripts.length > 20) state.recentScripts.shift()
        const tail = state.recentScripts.slice(-WATCH_DEFAULTS.repeatRun)
        if (tail.length === WATCH_DEFAULTS.repeatRun && tail.every((c) => c === tail[0])) {
          out.push(...alarm('repeat', `identical browser_script ${WATCH_DEFAULTS.repeatRun}x in a row: ${tail[0].slice(0, 90)}`))
        }
      }
    }

    if (e.type === 'evidence') {
      state.evidence++
      state.lastEvidenceAt = e.time
      const label = String(e.claim ?? '').replace(/\s+/g, ' ').trim()
      const m = label.match(/^(S\d+[a-z]?)/i)
      if (m) state.step = m[1].toUpperCase()
      const warn = e.likelyBlank === true ? ' | WARNING page nearly empty' : e.check === 'mismatch' ? ' | WARNING claim mismatch' : ''
      out.push(`EVIDENCE ${e.id} ${label.slice(0, 140)}${warn}`)
      state.alarmed.delete('noevidence')
      state.alarmed.delete('repeat')
    }

    if (e.type === 'tool/result') {
      state.open.delete(e.callId)
      const text = String(e.text ?? '').trim()
      const failed =
        e.isError === true ||
        /^Script FAILED|^(Error|FAILED)\b/.test(text) ||
        [`${e.name}: `, `${e.name} refused`, `${e.name} failed`].some((head) => text.startsWith(head))
      state.fails = [...state.fails, failed].slice(-8)
      if (failed && state.fails.filter(Boolean).length >= WATCH_DEFAULTS.failBurst) {
        out.push(
          ...alarm(
            `fails:${Math.floor(state.calls / 8)}`,
            `${state.fails.filter(Boolean).length} of last ${state.fails.length} calls failed; latest ${e.name ?? '?'}: ${text.replace(/\s+/g, ' ').slice(0, 140)}`
          )
        )
      }
    }

    if (e.type === 'steer') {
      out.push(`STEER delivered: ${(e.lines ?? []).join(' / ').replace(/\s+/g, ' ').slice(0, 220)}`)
    }
    if (e.type === 'handoff') {
      state.handoff = e.status ?? 'done'
      out.push(`HANDOFF ${state.handoff}`)
    }
    if (e.type === 'handoff/refused') {
      out.push(`HANDOFF REFUSED ${String(e.text ?? '').replace(/\s+/g, ' ').slice(0, 220)}`)
    }

    return out
  }

  const tick = (now) => {
    const out = []
    for (const [id, c] of state.open) {
      const limit = (c.name === 'browser_script' ? c.timeoutMs ?? scriptTimeoutMs : 5 * 60e3) + WATCH_DEFAULTS.graceMs
      if (now - c.at > limit) {
        out.push(...alarm(`hung:${id}`, `${c.name} open ${mins(now - c.at)} (limit ${mins(limit)}): likely hung`))
      }
    }
    if (state.handoff) return out
    const quietSince = Math.max(state.lastEventAt, state.startedAt)
    if (!state.open.size && quietSince && now - quietSince > WATCH_DEFAULTS.idleMs) {
      out.push(...alarm(`idle:${quietSince}`, `no activity for ${mins(now - quietSince)} and no tool call open`))
    }
    const browserBusy = state.lastBrowserAt && now - state.lastBrowserAt < 3 * 60e3
    const since = Math.max(state.lastEvidenceAt, state.startedAt)
    if (browserBusy && since && now - since > WATCH_DEFAULTS.noEvidenceMs && !state.open.size) {
      out.push(...alarm('noevidence', `browser work for ${mins(now - since)} without new evidence (step ${state.step || '?'})`))
    }
    return out
  }

  const heartbeat = (now) => {
    const open = [...state.open.values()].map((c) => `${c.name} open ${mins(now - c.at)}`)
    const quiet = state.lastEventAt ? `last activity ${mins(now - state.lastEventAt)} ago` : 'no events yet'
    return `HEARTBEAT ${hhmm(now)} | step ${state.step || '?'} | ${state.calls} calls, ${state.evidence} evidence | ${open.length ? open.join(', ') : quiet}`
  }

  return { state, feed, tick, heartbeat }
}

export const isRoutineLine = (line) => /^(BEGIN|SCOPE|EVIDENCE) /.test(line) && !line.includes(' | WARNING ')
export const isWakeupLine = (line) => /^(ALARM |HANDOFF REFUSED )/.test(line) || line.includes(' | WARNING ')

function parseJsonl(text) {
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l) => {
      try {
        return [JSON.parse(l)]
      } catch {
        return []
      }
    })
}

function createTailer(file) {
  let offset = 0
  let rest = Buffer.alloc(0)
  return () => {
    let size
    try {
      size = fs.statSync(file).size
    } catch {
      return []
    }
    if (size < offset) {
      offset = 0
      rest = Buffer.alloc(0)
    }
    if (size === offset) return []
    const buf = Buffer.alloc(size - offset)
    const fd = fs.openSync(file, 'r')
    let got
    try {
      got = fs.readSync(fd, buf, 0, buf.length, offset)
    } finally {
      fs.closeSync(fd)
    }
    offset += got
    const data = Buffer.concat([rest, buf.subarray(0, got)])
    const end = data.lastIndexOf(0x0a) + 1
    rest = data.subarray(end)
    return parseJsonl(data.subarray(0, end).toString('utf8'))
  }
}

function pullFlag(args, name, fallback) {
  const i = args.indexOf(name)
  if (i < 0) return fallback
  const val = args[i + 1]
  args.splice(i, 2)
  return val
}

export async function runWatchCli(rawArgs) {
  const args = [...rawArgs]
  const replay = pullFlag(args, '--replay', null)
  if (replay) {
    const w = createWatcher()
    const evs = parseJsonl(fs.readFileSync(replay, 'utf8'))
    let lastHb = evs[0]?.time ?? 0
    w.state.startedAt = lastHb
    for (const e of evs) {
      for (const line of w.tick(e.time)) console.log(`${hhmm(e.time)} ${line}`)
      if (e.time - lastHb >= WATCH_DEFAULTS.heartbeatMs) {
        console.log(`${hhmm(e.time)} ${w.heartbeat(e.time)}`)
        lastHb = e.time
      }
      for (const line of w.feed(e)) console.log(`${hhmm(e.time)} ${line}`)
    }
    return 0
  }

  const configPath = pullFlag(args, '--config', process.env.ASSERTGATE_CONFIG ?? DEFAULT_CONFIG)
  const hbMs = Number(pullFlag(args, '--heartbeat', String(WATCH_DEFAULTS.heartbeatMs / 1000))) * 1000
  const timeoutMs = Number(pullFlag(args, '--timeout', '3600')) * 1000
  const stallMs = Number(pullFlag(args, '--stall', String(WATCH_DEFAULTS.stallMs / 1000))) * 1000
  const pollMs = Number(pullFlag(args, '--poll', String(WATCH_DEFAULTS.pollMs / 1000))) * 1000
  const verbose = args.includes('--verbose')
  const exitOnAlarm = args.includes('--exit-on-alarm')
  const positional = args.filter((a) => !a.startsWith('--'))
  const runId = positional[0]

  if (!runId) {
    console.error('Usage: assertgate watch <runId> [--verbose] [--exit-on-alarm] [--config path] | --replay <events.jsonl>')
    return 1
  }

  const config = loadConfig(configPath)
  const eventsFile = path.join(config.stateDir, runId, 'events.jsonl')
  const read = createTailer(eventsFile)
  const w = createWatcher({ scriptTimeoutMs: config.browser.scriptTimeoutMs })
  for (const e of read()) w.feed(e)

  const t0 = Date.now()
  const initState = w.state.handoff
    ? `handed off (${w.state.handoff}), waiting for next round`
    : !w.state.lastEventAt
      ? 'waiting for run_begin'
      : 'running'
  console.log(`ATTACHED ${runId} (${initState}) | ${w.heartbeat(t0).replace(/^HEARTBEAT \S+ \| /, '')}`)

  w.state.handoff = null
  w.state.startedAt = t0
  let lastHb = t0

  while (true) {
    await sleep(pollMs)
    let alarmed = false
    for (const e of read()) {
      for (const line of w.feed(e)) {
        if (verbose || !isRoutineLine(line)) console.log(line)
        if (exitOnAlarm && isWakeupLine(line)) alarmed = true
      }
      if (e.type === 'handoff') {
        console.log(`\n=== HANDOFF ${String(e.status).toUpperCase()}: ${e.path ?? ''}`)
        return e.status === 'blocked' ? 3 : 0
      }
    }
    if (alarmed) return 4
    const now = Date.now()
    for (const line of w.tick(now)) {
      console.log(line)
      if (exitOnAlarm && isWakeupLine(line)) alarmed = true
    }
    if (alarmed) return 4
    if (now - lastHb >= hbMs) {
      console.log(w.heartbeat(now))
      lastHb = now
    }
    const quiet = now - Math.max(w.state.lastEventAt, t0)
    if (!w.state.open.size && quiet > stallMs) {
      console.log(`STALLED: no activity for ${mins(quiet)} and no handoff; stopping watch.`)
      return 5
    }
    if (now - t0 > timeoutMs) {
      console.log(`TIMEOUT: still running after ${Math.round(timeoutMs / 1000)}s.`)
      return 2
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const code = await runWatchCli(process.argv.slice(2))
  process.exit(code)
}
