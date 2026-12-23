import fs from 'node:fs'
import path from 'node:path'

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

export function runStateDir(config, runId) {
  return path.join(config.stateDir, runId)
}

export function runEvidenceDir(config, runId) {
  return path.join(config.evidenceDir, runId)
}

export function runWorkspaceDir(config, runId) {
  return path.join(config.runsDir, runId)
}

export function briefPath(config, runId) {
  return path.join(runWorkspaceDir(config, runId), 'brief.json')
}

export function loadBrief(config, runId) {
  const file = briefPath(config, runId)
  if (!fs.existsSync(file)) {
    throw new Error(`No brief found at ${file}. Layer 1 must write brief.json before starting Layer 2.`)
  }
  const brief = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!brief.goal || !brief.target?.baseUrl || !Array.isArray(brief.inScope) || brief.inScope.length === 0) {
    throw new Error(`Invalid brief at ${file}: requires goal, target.baseUrl, and non-empty inScope[].`)
  }
  return brief
}

export function parseScopeEntries(inScope) {
  return inScope.map((raw, index) => {
    const text = String(raw).trim()
    const m = text.match(/^(S\d+[a-z]?)\b[\s:.-]*(.*)$/i)
    if (m) {
      return { id: m[1].toUpperCase(), text: m[2].trim() || text, raw: text }
    }
    return { id: `S${index + 1}`, text, raw: text }
  })
}

export function parsePlanLines(lines, previousPlan = []) {
  const prevByKey = new Map(previousPlan.map((item) => [`${item.step}|||${item.expected ?? ''}`, item]))
  let activated = false
  return lines.map((line, index) => {
    const raw = String(line).trim()
    const arrow = raw.indexOf(' => ')
    const step = arrow >= 0 ? raw.slice(0, arrow).trim() : raw
    const expected = arrow >= 0 ? raw.slice(arrow + 4).trim() : null
    const scopeMatch = step.match(/\b(S\d+[a-z]?)\b/i)
    const prev = prevByKey.get(`${step}|||${expected ?? ''}`)
    let status = prev?.status && prev.status !== 'active' ? prev.status : 'pending'
    if (status === 'pending' && !activated) {
      status = 'active'
      activated = true
    }
    return {
      n: index + 1,
      scope: scopeMatch ? scopeMatch[1].toUpperCase() : null,
      step,
      expected,
      status,
      note: prev?.note ?? null,
    }
  })
}

export function activePlanStep(run) {
  return (run.plan ?? []).find((item) => item.status === 'active') ?? null
}

export function createFreshRun(runId, brief) {
  return {
    schema: 'assertgate-run.v1',
    runId,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'running',
    brief: {
      goal: brief.goal,
      title: brief.title ?? null,
      lane: brief.lane ?? 'standard',
      target: brief.target,
      screen: brief.screen ?? null,
      inScope: brief.inScope,
      outOfScope: brief.outOfScope ?? [],
      fixtures: brief.fixtures ?? [],
      notes: brief.notes ?? [],
    },
    northStar: parseScopeEntries(brief.inScope),
    plan: [],
    actions: [],
    evidence: [],
    dialogs: [],
    documents: [],
    handoffPath: null,
  }
}

export function saveRun(config, run) {
  const dir = runStateDir(config, run.runId)
  ensureDir(dir)
  run.updatedAt = new Date().toISOString()
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(run, null, 2), 'utf8')
}

export function loadRun(config, runId) {
  const file = path.join(runStateDir(config, runId), 'run.json')
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function appendEvent(config, runId, event) {
  const dir = runStateDir(config, runId)
  ensureDir(dir)
  const file = path.join(dir, 'events.jsonl')
  const line = JSON.stringify({ time: Date.now(), ...event }) + '\n'
  fs.appendFileSync(file, line, 'utf8')
}

export function readSteerLines(config, runId, cursor) {
  const file = path.join(runWorkspaceDir(config, runId), 'steer.md')
  if (!fs.existsSync(file)) return { lines: [], nextCursor: cursor }
  const raw = fs.readFileSync(file, 'utf8')
  const all = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
  if (all.length <= cursor) return { lines: [], nextCursor: all.length }
  return { lines: all.slice(cursor), nextCursor: all.length }
}

/**
 * Record an action label under the active plan step.
 */
export function recordAction(run, { label, auto = false, children = [], evidenceIds = [] }) {
  if (label === '-') return null
  const active = activePlanStep(run)
  const allDone = run.plan.length > 0 && run.plan.every((p) => p.status !== 'active' && p.status !== 'pending')
  const entry = {
    at: new Date().toISOString(),
    step: active ? active.n : null,
    after: !active && allDone,
    label: String(label).trim(),
    auto,
    children: children.map((c) => ({ label: String(c).trim() })),
    evidence: [...evidenceIds],
  }

  // Collapse identical consecutive non-script labels under the same step
  const prev = run.actions[run.actions.length - 1]
  if (
    prev &&
    prev.step === entry.step &&
    prev.after === entry.after &&
    prev.label === entry.label &&
    prev.children.length === 0 &&
    entry.children.length === 0 &&
    entry.evidence.length === 0
  ) {
    return prev
  }

  run.actions.push(entry)
  return entry
}

export function attachEvidenceToLastAction(run, evidenceId) {
  const active = activePlanStep(run)
  const stepN = active ? active.n : null
  for (let i = run.actions.length - 1; i >= 0; i--) {
    if (run.actions[i].step === stepN) {
      if (!run.actions[i].evidence.includes(evidenceId)) {
        run.actions[i].evidence.push(evidenceId)
      }
      return
    }
  }
}

export function buildProcedure(run, claimWarnings = []) {
  const evidenceMap = new Map(run.evidence.map((e) => [e.id, e]))
  const mapEv = (ids) =>
    ids
      .map((id) => evidenceMap.get(id))
      .filter(Boolean)
      .map((e) => ({ id: e.id, sha256: e.sha256 }))

  const beforePlan = run.actions
    .filter((a) => a.step === null && !a.after)
    .map((a) => ({ label: a.label, auto: a.auto, children: a.children, evidence: mapEv(a.evidence) }))

  const afterPlan = run.actions
    .filter((a) => a.after)
    .map((a) => ({ label: a.label, auto: a.auto, children: a.children, evidence: mapEv(a.evidence) }))

  const warnings = [...claimWarnings]

  const steps = run.plan.map((planItem) => {
    const lines = run.actions
      .filter((a) => a.step === planItem.n)
      .map((a) => ({ label: a.label, auto: a.auto, children: a.children, evidence: mapEv(a.evidence) }))
    const autoCount = lines.filter((l) => l.auto).length
    if (autoCount > 0) warnings.push(`Step ${planItem.n} has ${autoCount} auto-generated label(s); pass explicit labels.`)
    if (lines.length > 15) warnings.push(`Step ${planItem.n} has ${lines.length} action lines (aim for <= 12).`)
    return {
      n: planItem.n,
      scope: planItem.scope,
      step: planItem.step,
      expected: planItem.expected,
      status: planItem.status,
      lines,
    }
  })

  if (afterPlan.length > 0) {
    warnings.push(`${afterPlan.length} action(s) ran after all plan steps were settled.`)
  }

  return { steps, beforePlan, afterPlan, warnings }
}

export function writeExecutorLog(config, runId) {
  const eventsFile = path.join(runStateDir(config, runId), 'events.jsonl')
  const outFile = path.join(runWorkspaceDir(config, runId), 'executor-log.txt')
  if (!fs.existsSync(eventsFile)) return null
  const lines = fs
    .readFileSync(eventsFile, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        const e = JSON.parse(line)
        const ts = new Date(e.time).toISOString()
        if (e.type === 'tool/call') return `${ts} CALL ${e.name} ${JSON.stringify(e.args ?? {}).slice(0, 180)}`
        if (e.type === 'tool/result') return `${ts} RESULT ${e.name} ${e.isError ? 'ERROR ' : ''}${String(e.text ?? '').replace(/\s+/g, ' ').slice(0, 180)}`
        if (e.type === 'evidence') return `${ts} EVIDENCE ${e.id} [${e.check ?? '-'}] ${e.claim}`
        if (e.type === 'steer') return `${ts} STEER ${(e.lines ?? []).join(' / ')}`
        if (e.type === 'handoff') return `${ts} HANDOFF ${e.status} ${e.path ?? ''}`
        return `${ts} ${e.type}`
      } catch {
        return null
      }
    })
    .filter(Boolean)
  ensureDir(path.dirname(outFile))
  fs.writeFileSync(outFile, lines.join('\n') + '\n', 'utf8')
  return outFile
}
