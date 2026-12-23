import crypto from 'node:crypto'
import { BrowserSession } from './browser.mjs'
import { loadLessons, matchLessons } from './lessons.mjs'
import { activePlanStep, appendEvent, readSteerLines } from './run-state.mjs'
import { buildTools } from './tools.mjs'

export function toolSchema(tool) {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }
}

export function createApp(config) {
  const tools = buildTools()
  const toolMap = new Map(tools.map((t) => [t.name, t]))
  const slots = new Map() // runId -> { runId, run, brief, browser, queue, steerCursor, deliveredLessons }
  const lessons = loadLessons(config.lessonsFile)

  const emit = (runId, event) => appendEvent(config, runId, event)

  const openSlot = async (runId, run, brief) => {
    // Release browsers of any already handed-off other slots to save memory
    for (const [otherId, other] of slots) {
      if (otherId !== runId && (other.run.status === 'done' || other.run.status === 'blocked')) {
        await other.browser.close().catch(() => {})
      }
    }
    const existing = slots.get(runId)
    if (existing) {
      await existing.browser.close().catch(() => {})
    }
    const browser = new BrowserSession(config, run, brief, (ev) => emit(runId, ev))
    const slot = {
      runId,
      run,
      brief,
      browser,
      queue: Promise.resolve(),
      steerCursor: 0,
      deliveredLessons: new Set(),
    }
    slots.set(runId, slot)
    return slot
  }

  const requireSlot = (requestedRunId) => {
    if (requestedRunId) {
      const s = slots.get(String(requestedRunId))
      if (!s) throw new Error(`No open run for runId "${requestedRunId}". Call run_begin first.`)
      return s
    }
    if (slots.size === 1) return [...slots.values()][0]
    if (slots.size === 0) throw new Error('No open run. Call run_begin first.')
    throw new Error(`Multiple runs are open (${[...slots.keys()].join(', ')}); pass runId on every tool call.`)
  }

  const ctx = { config, emit, openSlot, requireSlot }

  const positionLine = (slot) => {
    if (!slot) return ''
    const active = activePlanStep(slot.run)
    const stepText = active ? `step ${active.n}/${slot.run.plan.length} (${active.scope ?? '-'})` : `plan ${slot.run.plan.length}`
    return `[state: run=${slot.runId} ${stepText} | evidence=${slot.run.evidence.length}]`
  }

  const runTool = async (name, args) => {
    const tool = toolMap.get(name)
    if (!tool) return { isError: true, text: `Unknown tool: ${name}` }

    const runId = args?.runId ?? (slots.size === 1 ? [...slots.keys()][0] : null)
    const callId = crypto.randomUUID().slice(0, 8)

    if (runId) {
      emit(runId, { type: 'tool/call', callId, name, args })
    }

    let result
    try {
      result = await tool.handler(ctx, args ?? {})
    } catch (err) {
      result = { isError: true, text: `${name}: ${err.message}` }
    }

    const activeSlot = runId ? slots.get(runId) : null
    const extras = []

    if (activeSlot) {
      // Pick up any mid-run steer lines written by Layer 1 to runs/<id>/steer.md
      const steer = readSteerLines(config, activeSlot.runId, activeSlot.steerCursor)
      if (steer.lines.length > 0) {
        activeSlot.steerCursor = steer.nextCursor
        emit(activeSlot.runId, { type: 'steer', lines: steer.lines })
        for (const l of steer.lines) extras.push(`STEER: ${l}`)
      }

      // Inject matching curated lessons once per run
      const currentUrl = activeSlot.browser.mainPage && !activeSlot.browser.mainPage.isClosed()
        ? activeSlot.browser.mainPage.url()
        : activeSlot.brief.target.baseUrl
      const hits = matchLessons(lessons, `${currentUrl} ${activeSlot.brief.goal}`, activeSlot.deliveredLessons)
      for (const h of hits) extras.push(`LESSON [${h.id}]: ${h.lesson}`)

      extras.push(positionLine(activeSlot))
    }

    const finalText = [result.text, ...extras].filter(Boolean).join('\n')
    const out = { isError: Boolean(result.isError), text: finalText }

    const finalRunId = activeSlot?.runId ?? runId
    if (finalRunId) {
      emit(finalRunId, {
        type: 'tool/result',
        callId,
        name,
        isError: out.isError,
        text: out.text.slice(0, 400),
      })
    }
    return out
  }

  return {
    tools,
    async call(name, args = {}) {
      const slot = args?.runId ? slots.get(String(args.runId)) : slots.size === 1 ? [...slots.values()][0] : null
      if (!slot) return runTool(name, args)
      // Serialize calls per run slot so Playwright page calls never interleave
      const next = slot.queue.then(() => runTool(name, args))
      slot.queue = next.catch(() => {})
      return next
    },
    async close() {
      for (const slot of slots.values()) {
        await slot.browser.close().catch(() => {})
      }
      slots.clear()
    },
  }
}
