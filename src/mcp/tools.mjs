import fs from 'node:fs'
import path from 'node:path'
import { assertTargetAllowed } from './config.mjs'
import { evaluateObservedAgainstSnapshots } from './claimcheck.mjs'
import {
  activePlanStep,
  attachEvidenceToLastAction,
  buildProcedure,
  createFreshRun,
  ensureDir,
  loadBrief,
  loadRun,
  parsePlanLines,
  parseScopeEntries,
  recordAction,
  runWorkspaceDir,
  saveRun,
  writeExecutorLog,
} from './run-state.mjs'

const VALID_RESULTS = new Set(['pass', 'fail', 'deviation', 'not_testable'])

function formatCaptureLine(rec) {
  const probs = rec.check?.problems?.length ? ` (${rec.check.problems.join('; ')})` : ''
  const blank = rec.likelyBlank ? ' [WARNING: page nearly empty]' : ''
  return `Captured ${rec.id} [${rec.check?.status ?? 'unchecked'}]${blank}${probs} -> ${rec.path}`
}

export function buildTools() {
  return [
    {
      name: 'run_begin',
      description: 'Open or resume a test run from runs/<runId>/brief.json. Call this first.',
      inputSchema: {
        type: 'object',
        required: ['runId'],
        properties: {
          runId: { type: 'string', description: 'Run identifier matching runs/<runId>/brief.json.' },
          resume: { type: 'boolean', description: 'Set true ONLY when resuming an interrupted run.' },
        },
      },
      async handler(ctx, args) {
        const runId = String(args.runId ?? '').trim()
        if (!runId) return { isError: true, text: 'run_begin: runId is required.' }
        const brief = loadBrief(ctx.config, runId)
        assertTargetAllowed(brief.target.baseUrl, ctx.config)

        let run = null
        let resumed = false
        if (args.resume === true) {
          run = loadRun(ctx.config, runId)
          if (run) resumed = true
        }
        if (!run) {
          run = createFreshRun(runId, brief)
        } else {
          run.status = 'running'
          run.brief.target = brief.target
          run.brief.notes = brief.notes ?? []
          run.brief.fixtures = brief.fixtures ?? []
        }

        await ctx.openSlot(runId, run, brief)
        saveRun(ctx.config, run)
        ctx.emit(runId, { type: 'run/begin', resumed, target: brief.target.baseUrl })

        return {
          text: [
            `${resumed ? 'Resumed' : 'Started'} run ${runId}.`,
            `Goal: ${brief.goal}`,
            `Target: ${brief.target.baseUrl}${brief.target.expectedBuild ? ` (expected build: ${brief.target.expectedBuild})` : ''}`,
            `In-scope claims (${run.northStar.length}): ${run.northStar.map((s) => `${s.id}`).join(', ')}`,
            brief.fixtures?.length ? `Fixtures:\n- ${brief.fixtures.join('\n- ')}` : 'Fixtures: none',
            brief.notes?.length ? `Notes:\n- ${brief.notes.join('\n- ')}` : 'Notes: none',
          ].join('\n'),
        }
      },
    },
    {
      name: 'scope_define',
      description: 'Load or reload the north-star scope, fixtures, and notes from brief.json (call again after an amended brief).',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const brief = loadBrief(ctx.config, slot.runId)
        assertTargetAllowed(brief.target.baseUrl, ctx.config)
        slot.brief = brief
        slot.run.brief = {
          goal: brief.goal,
          title: brief.title ?? null,
          lane: brief.lane ?? 'standard',
          target: brief.target,
          screen: brief.screen ?? null,
          inScope: brief.inScope,
          outOfScope: brief.outOfScope ?? [],
          fixtures: brief.fixtures ?? [],
          notes: brief.notes ?? [],
        }
        slot.run.northStar = parseScopeEntries(brief.inScope)
        saveRun(ctx.config, slot.run)

        return {
          text: [
            `Scope loaded for ${slot.runId} (${slot.run.northStar.length} claim(s)):`,
            ...slot.run.northStar.map((s) => `- ${s.id}: ${s.text}`),
            brief.outOfScope?.length ? `Out of scope: ${brief.outOfScope.join('; ')}` : null,
            brief.fixtures?.length ? `Fixtures: ${brief.fixtures.join('; ')}` : null,
            brief.notes?.length ? `Notes: ${brief.notes.join('; ')}` : null,
          ]
            .filter(Boolean)
            .join('\n'),
        }
      },
    },
    {
      name: 'test_plan',
      description: 'Register ordered test plan steps using "<step> => <expected>" format. Preserves completed steps if re-called.',
      inputSchema: {
        type: 'object',
        required: ['steps'],
        properties: {
          runId: { type: 'string' },
          steps: {
            type: 'array',
            items: { type: 'string' },
            description: 'Each line should include scope ID and expected result: "S1 Login as analyst => Dashboard greeting visible".',
          },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        if (!Array.isArray(args.steps) || args.steps.length === 0) {
          return { isError: true, text: 'test_plan: steps must be a non-empty array of strings.' }
        }
        slot.run.plan = parsePlanLines(args.steps, slot.run.plan)
        saveRun(ctx.config, slot.run)
        const withoutExpected = slot.run.plan.filter((p) => !p.expected).length
        return {
          text: [
            `Plan registered (${slot.run.plan.length} steps${withoutExpected ? `, ${withoutExpected} missing " => <expected>"` : ''}):`,
            ...slot.run.plan.map((p) => `  ${p.n}. [${p.status}] ${p.step}${p.expected ? ` => ${p.expected}` : ''}`),
          ].join('\n'),
        }
      },
    },
    {
      name: 'browser_navigate',
      description: 'Navigate the main browser page to a path or URL on the authorized target origin.',
      inputSchema: {
        type: 'object',
        required: ['url'],
        properties: {
          runId: { type: 'string' },
          url: { type: 'string', description: 'Relative route (e.g. "/expenses") or full URL on the authorized origin.' },
          label: { type: 'string', description: 'Human-readable step label (or "-" for exploratory navigation).' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const fullUrl = await slot.browser.navigate(args.url)
        const auto = !args.label
        const lbl = args.label ?? `Open ${args.url}`
        recordAction(slot.run, { label: lbl, auto })
        saveRun(ctx.config, slot.run)
        const notes = slot.browser.drainNotifications()
        return {
          text: [
            `Navigated to ${fullUrl}${auto ? ` (auto label: "${lbl}")` : ''}`,
            ...notes,
          ].join('\n'),
        }
      },
    },
    {
      name: 'browser_observe',
      description: 'Inspect the current active page/window: URL, headings, visible buttons, inputs, links, and text snippet.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const obs = await slot.browser.observe()
        const notes = slot.browser.drainNotifications()
        return {
          text: [
            `URL: ${obs.url}`,
            `Title: ${obs.title}`,
            `Windows: ${obs.windows.join(', ')}`,
            `Headings: ${obs.headings.join(' | ') || '(none)'}`,
            `Buttons: ${obs.buttons.join(' | ') || '(none)'}`,
            `Inputs: ${obs.inputs.join(' | ') || '(none)'}`,
            `Links: ${obs.links.join(' | ') || '(none)'}`,
            `Text: ${obs.text || '(empty)'}`,
            ...notes,
          ].join('\n'),
        }
      },
    },
    {
      name: 'browser_act',
      description: 'Perform a single browser interaction: click, fill, type (key-by-key), press, select, upload, or wait.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          runId: { type: 'string' },
          action: { type: 'string', enum: ['click', 'fill', 'type', 'press', 'select', 'upload', 'wait'] },
          selector: { type: 'string', description: 'Playwright selector (e.g. button:has-text("Approve"), #search).' },
          value: { type: 'string', description: 'Value to fill/type/select, key to press, testfile name(s) to upload, or ms to wait.' },
          dialog: { type: 'string', enum: ['accept', 'dismiss'], description: 'Announce expected native alert/confirm/prompt answer before acting.' },
          dialog_text: { type: 'string', description: 'Optional prompt input text when dialog="accept".' },
          label: { type: 'string', description: 'Human-readable step label (or "-" for exploratory clicks).' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        await slot.browser.ensureOpen()
        const page = slot.browser.activePage()
        if (args.dialog) {
          slot.browser.expectDialog(args.dialog, args.dialog_text)
        }

        const act = args.action
        let detail = ''
        if (act === 'click') {
          if (!args.selector) return { isError: true, text: 'browser_act click requires selector.' }
          await page.locator(args.selector).first().click()
          detail = `click ${args.selector}`
        } else if (act === 'fill') {
          if (!args.selector) return { isError: true, text: 'browser_act fill requires selector.' }
          await page.locator(args.selector).first().fill(String(args.value ?? ''))
          detail = `fill ${args.selector}`
        } else if (act === 'type') {
          if (!args.selector) return { isError: true, text: 'browser_act type requires selector.' }
          await slot.browser.typeInto(page, args.selector, String(args.value ?? ''))
          detail = `type into ${args.selector}`
        } else if (act === 'press') {
          await page.keyboard.press(String(args.value ?? 'Enter'))
          detail = `press ${args.value ?? 'Enter'}`
        } else if (act === 'select') {
          if (!args.selector) return { isError: true, text: 'browser_act select requires selector.' }
          await page.locator(args.selector).first().selectOption(String(args.value ?? ''))
          detail = `select ${args.value} on ${args.selector}`
        } else if (act === 'upload') {
          if (!args.selector || !args.value) return { isError: true, text: 'browser_act upload requires selector and value (testfile name).' }
          const uploaded = await slot.browser.uploadFiles(page, args.selector, args.value)
          detail = `upload ${uploaded.join(', ')}`
        } else if (act === 'wait') {
          const ms = Math.min(30000, Math.max(50, Number(args.value ?? 500)))
          await page.waitForTimeout(ms)
          detail = `wait ${ms}ms`
        }

        await page.waitForTimeout(100)
        const auto = !args.label
        const lbl = args.label ?? detail
        recordAction(slot.run, { label: lbl, auto })
        saveRun(ctx.config, slot.run)
        const notes = slot.browser.drainNotifications()

        return {
          text: [
            `OK: ${detail} (url: ${page.url()})${auto ? ` (auto label: "${lbl}")` : ''}`,
            ...notes,
          ].join('\n'),
        }
      },
    },
    {
      name: 'browser_script',
      description: 'Run a multi-step async JavaScript block with { page, app, capture, log, label }. Preferred for forms, loops, and multi-user workstations.',
      inputSchema: {
        type: 'object',
        required: ['code'],
        properties: {
          runId: { type: 'string' },
          code: { type: 'string', description: 'Async function body with access to page, app, capture(claim, opts), label(text), log(...).' },
          label: { type: 'string', description: 'Human-readable summary label for this script group.' },
          timeoutSeconds: { type: 'number', description: 'Optional timeout override in seconds.' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        try {
          const { result, logs, captures, labels } = await slot.browser.runScript(args.code, {
            timeoutSeconds: args.timeoutSeconds,
          })
          const auto = !args.label
          const lbl = args.label ?? 'Run browser script'
          recordAction(slot.run, {
            label: lbl,
            auto,
            children: labels,
            evidenceIds: captures.map((c) => c.id),
          })
          saveRun(ctx.config, slot.run)
          const notes = slot.browser.drainNotifications()
          return {
            text: [
              `Script OK${auto ? ` (auto label: "${lbl}")` : ''}`,
              result !== undefined ? `Return: ${JSON.stringify(result)}` : null,
              logs.length ? `Logs:\n${logs.join('\n')}` : null,
              ...captures.map(formatCaptureLine),
              ...notes,
            ]
              .filter(Boolean)
              .join('\n'),
          }
        } catch (err) {
          saveRun(ctx.config, slot.run)
          return {
            isError: true,
            text: `Script FAILED: ${err.message}`,
          }
        }
      },
    },
    {
      name: 'browser_window',
      description: 'List, switch to, or close open browser windows, tabs, and rendered download previews.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          runId: { type: 'string' },
          action: { type: 'string', enum: ['list', 'switch', 'close'] },
          windowId: { type: 'string', description: 'Window ID such as "main" or "w1". Required for switch/close.' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        await slot.browser.ensureOpen()
        if (args.action === 'list') {
          const list = [...slot.browser.windows.values()]
            .filter((w) => !w.page.isClosed())
            .map((w) => `${w.id}${w.id === slot.browser.activeWindowId ? ' [active]' : ''} (${w.kind}): ${w.name} — ${w.page.url()}`)
          return { text: list.join('\n') || 'No open windows.' }
        }
        const wid = String(args.windowId ?? '')
        const entry = slot.browser.windows.get(wid)
        if (!entry || entry.page.isClosed()) {
          return { isError: true, text: `browser_window: unknown or closed window "${wid}".` }
        }
        if (args.action === 'switch') {
          slot.browser.activeWindowId = wid
          return { text: `Switched active window to ${wid} (${entry.kind}: ${entry.name}).` }
        }
        if (args.action === 'close') {
          if (wid === 'main') return { isError: true, text: 'browser_window: cannot close main window.' }
          await entry.page.close().catch(() => {})
          slot.browser.windows.delete(wid)
          if (slot.browser.activeWindowId === wid) slot.browser.activeWindowId = 'main'
          return { text: `Closed window ${wid}; active window is ${slot.browser.activeWindowId}.` }
        }
        return { isError: true, text: `browser_window: unsupported action "${args.action}".` }
      },
    },
    {
      name: 'api_get',
      description: 'Read-only HTTP GET against the authorized target or apiBaseUrl to verify persisted backend state.',
      inputSchema: {
        type: 'object',
        required: ['path'],
        properties: {
          runId: { type: 'string' },
          path: { type: 'string', description: 'Relative API path (e.g. "/api/expenses") or full URL on authorized origin.' },
          headers: { type: 'object', description: 'Optional request headers.' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const base = slot.brief.target.apiBaseUrl ?? slot.brief.target.baseUrl
        const fullUrl = new URL(args.path, base).toString()
        assertTargetAllowed(fullUrl, ctx.config, slot.browser.authorizedOrigins)

        const resp = await fetch(fullUrl, {
          method: 'GET',
          headers: { accept: 'application/json, text/plain, */*', ...(args.headers ?? {}) },
        })
        const body = await resp.text()
        return {
          text: `GET ${fullUrl} -> ${resp.status} ${resp.statusText}\n${body.slice(0, 8000)}`,
        }
      },
    },
    {
      name: 'evidence_capture',
      description: 'Capture a screenshot + DOM snapshot of the active window and run live claim-check against your claim.',
      inputSchema: {
        type: 'object',
        required: ['claim'],
        properties: {
          runId: { type: 'string' },
          claim: { type: 'string', description: 'Must begin with scope ID and describe what is visibly on screen (e.g. "S1: Dashboard shows \"Welcome, Alex\"").' },
          fullPage: { type: 'boolean' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const rec = await slot.browser.capture(args.claim, { fullPage: Boolean(args.fullPage) })
        attachEvidenceToLastAction(slot.run, rec.id)
        saveRun(ctx.config, slot.run)
        const notes = slot.browser.drainNotifications()
        return {
          text: [formatCaptureLine(rec), ...notes].join('\n'),
        }
      },
    },
    {
      name: 'step_record',
      description: 'Mark the active test plan step done, blocked, or skipped and advance to the next open step.',
      inputSchema: {
        type: 'object',
        required: ['status'],
        properties: {
          runId: { type: 'string' },
          status: { type: 'string', enum: ['done', 'blocked', 'skipped'] },
          scope: { type: 'string', description: 'Optional scope ID (e.g. "S1").' },
          note: { type: 'string', description: 'Short factual observation.' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const active = activePlanStep(slot.run)
        if (!active) {
          return { isError: true, text: 'step_record: no active plan step. Call test_plan first.' }
        }
        active.status = args.status
        active.note = args.note ?? null
        const next = slot.run.plan.find((p) => p.status === 'pending')
        if (next) next.status = 'active'
        saveRun(ctx.config, slot.run)
        return {
          text: `Step ${active.n} (${active.scope ?? '-'}) marked ${args.status}.${next ? ` Next active: step ${next.n} (${next.step}).` : ' All plan steps settled.'}`,
        }
      },
    },
    {
      name: 'run_status',
      description: 'Inspect current run progress: north-star claims, plan steps, captures, and claim-check counts.',
      inputSchema: {
        type: 'object',
        properties: {
          runId: { type: 'string' },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const counts = { ok: 0, unchecked: 0, mismatch: 0 }
        for (const ev of slot.run.evidence) {
          const st = ev.check?.status ?? 'unchecked'
          counts[st] = (counts[st] ?? 0) + 1
        }
        return {
          text: [
            `Run ${slot.runId} (${slot.run.status}) — target: ${slot.brief.target.baseUrl}`,
            `North star (${slot.run.northStar.length}): ${slot.run.northStar.map((s) => s.id).join(', ')}`,
            `Plan (${slot.run.plan.length}):`,
            ...slot.run.plan.map((p) => `  ${p.n}. [${p.status}] ${p.step}`),
            `Evidence (${slot.run.evidence.length}): ok=${counts.ok}, unchecked=${counts.unchecked}, mismatch=${counts.mismatch}`,
          ].join('\n'),
        }
      },
    },
    {
      name: 'run_handoff',
      description: 'Finish the run by validating evidence IDs, running observed-text claim checks, and writing runs/<runId>/handoff.json.',
      inputSchema: {
        type: 'object',
        required: ['status', 'summary', 'claims'],
        properties: {
          runId: { type: 'string' },
          status: { type: 'string', enum: ['done', 'blocked'] },
          summary: { type: 'string' },
          observedBuild: { type: 'string' },
          claims: {
            type: 'array',
            items: {
              type: 'object',
              required: ['scope', 'result', 'observed', 'evidenceIds'],
              properties: {
                scope: { type: 'string' },
                result: { type: 'string', enum: ['pass', 'fail', 'deviation', 'not_testable'] },
                observed: { type: 'string' },
                note: { type: 'string' },
                evidenceIds: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          untested: { type: 'array', items: { type: 'string' } },
          questions: { type: 'array', items: { type: 'string' } },
          sideEffects: { type: 'array', items: { type: 'string' } },
          lessonsProposed: {
            type: 'array',
            items: {
              type: 'object',
              required: ['id', 'match', 'lesson'],
              properties: {
                id: { type: 'string' },
                match: { type: 'array', items: { type: 'string' } },
                lesson: { type: 'string' },
              },
            },
          },
        },
      },
      async handler(ctx, args) {
        const slot = ctx.requireSlot(args.runId)
        const evidenceById = new Map(slot.run.evidence.map((e) => [e.id, e]))
        const errors = []

        if (!Array.isArray(args.claims)) {
          errors.push('claims must be an array.')
        }

        const resolvedClaims = []
        const claimWarnings = []
        let mismatches = 0
        let unchecked = 0

        for (const c of args.claims ?? []) {
          if (!VALID_RESULTS.has(c.result)) {
            errors.push(`Claim ${c.scope}: invalid result "${c.result}".`)
          }
          const evIds = Array.isArray(c.evidenceIds) ? c.evidenceIds : []
          if (c.result === 'pass' && evIds.length === 0) {
            errors.push(`Claim ${c.scope} marked "pass" without any cited evidenceIds.`)
          }
          const evList = []
          const snapshots = []
          for (const id of evIds) {
            const found = evidenceById.get(id)
            if (!found) {
              errors.push(`Claim ${c.scope} cites unknown evidence ID "${id}".`)
              continue
            }
            evList.push({
              id: found.id,
              path: found.path,
              sha256: found.sha256,
              claim: found.claim,
              check: found.check,
              snapshot: found.snapshot,
            })
            if (found.check?.status === 'mismatch') {
              mismatches++
              claimWarnings.push(`claim check: ${c.scope} cites ${found.id} with mismatch (${found.check.problems.join('; ')})`)
            } else if (found.check?.status === 'unchecked') {
              unchecked++
            }
            if (found.snapshot && fs.existsSync(found.snapshot)) {
              snapshots.push(JSON.parse(fs.readFileSync(found.snapshot, 'utf8')))
            }
          }

          const obsCheck = snapshots.length > 0
            ? evaluateObservedAgainstSnapshots(c.observed, snapshots)
            : { status: 'unchecked', problems: [] }
          if (obsCheck.status === 'mismatch') {
            claimWarnings.push(`claim check: ${c.scope} observed: ${obsCheck.problems.join('; ')}`)
          }

          resolvedClaims.push({
            scope: c.scope,
            result: c.result,
            observed: c.observed,
            note: c.note ?? '',
            observedCheck: obsCheck.status,
            evidence: evList,
          })
        }

        if (args.status === 'done') {
          const covered = new Set(resolvedClaims.map((c) => c.scope.toUpperCase()))
          const missing = slot.run.northStar.filter((s) => !covered.has(s.id.toUpperCase())).map((s) => s.id)
          if (missing.length > 0) {
            errors.push(`Missing verdicts for in-scope claim(s): ${missing.join(', ')}.`)
          }
        }

        if (errors.length > 0) {
          const msg = `run_handoff refused: ${errors.join(' ')}`
          ctx.emit(slot.runId, { type: 'handoff/refused', text: msg })
          return { isError: true, text: msg }
        }

        const handoff = {
          schema: 'assertgate-handoff.v1',
          runId: slot.runId,
          status: args.status,
          at: new Date().toISOString(),
          target: {
            baseUrl: slot.brief.target.baseUrl,
            apiBaseUrl: slot.brief.target.apiBaseUrl ?? null,
            observedBuild: args.observedBuild ?? slot.brief.target.expectedBuild ?? null,
          },
          summary: args.summary,
          claims: resolvedClaims,
          untested: args.untested ?? [],
          questions: args.questions ?? [],
          sideEffects: args.sideEffects ?? [],
          lessonsProposed: args.lessonsProposed ?? [],
          claimCheck: {
            mismatches,
            unchecked,
            warnings: claimWarnings,
          },
          procedure: buildProcedure(slot.run, claimWarnings),
        }

        const wsDir = runWorkspaceDir(ctx.config, slot.runId)
        ensureDir(wsDir)
        const handoffPath = path.join(wsDir, 'handoff.json')
        fs.writeFileSync(handoffPath, JSON.stringify(handoff, null, 2), 'utf8')

        slot.run.status = args.status
        slot.run.handoffPath = handoffPath
        saveRun(ctx.config, slot.run)
        ctx.emit(slot.runId, { type: 'handoff', status: args.status, path: handoffPath })
        writeExecutorLog(ctx.config, slot.runId)

        return {
          text: `Handoff (${args.status}) written to ${handoffPath}. Claims: ${resolvedClaims.length}, mismatches: ${mismatches}.`,
        }
      },
    },
  ]
}
