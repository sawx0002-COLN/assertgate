import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { assertTargetAllowed, normalizeOrigin } from './config.mjs'
import { capturePageSnapshot, evaluateClaimAgainstSnapshot } from './claimcheck.mjs'
import { ensureDir, runEvidenceDir, runStateDir } from './run-state.mjs'

/**
 * Parse a screen profile like "1366x768@125%", "1920x1080", or { width, height, scale }.
 * Subtracts typical desktop chrome (taskbar + browser toolbar = 127px) when scale/profile is given.
 */
export function parseScreenProfile(screen, defaultViewport) {
  if (!screen) {
    return {
      viewport: { width: defaultViewport.width, height: defaultViewport.height },
      deviceScaleFactor: 1,
      label: `${defaultViewport.width}x${defaultViewport.height}@100%`,
    }
  }
  let width, height, scale = 1
  if (typeof screen === 'string') {
    const m = screen.trim().match(/^(\d+)x(\d+)(?:@(\d+(?:\.\d+)?)%?)?$/i)
    if (!m) {
      throw new Error(`Invalid screen profile "${screen}". Expected "<W>x<H>" or "<W>x<H>@<scale>%".`)
    }
    width = Number(m[1])
    height = Number(m[2])
    if (m[3]) {
      const rawScale = Number(m[3])
      scale = rawScale > 10 ? rawScale / 100 : rawScale
    }
  } else if (typeof screen === 'object') {
    width = Number(screen.width)
    height = Number(screen.height)
    scale = Number(screen.scale ?? 1)
  } else {
    throw new Error(`Invalid screen profile: ${String(screen)}`)
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 320 || height < 320 || scale <= 0 || scale > 4) {
    throw new Error(`Out-of-range screen profile: ${JSON.stringify(screen)}`)
  }
  const cssWidth = Math.max(320, Math.round(width / scale))
  const cssHeight = Math.max(240, Math.round(height / scale) - 127)
  return {
    viewport: { width: cssWidth, height: cssHeight },
    deviceScaleFactor: scale,
    label: `${width}x${height}@${Math.round(scale * 100)}% (${cssWidth}x${cssHeight} CSS)`,
  }
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderCsvHtml(name, csvText) {
  const lines = csvText.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.length > 0).slice(0, 500)
  const sep = lines[0]?.includes(';') && !lines[0]?.includes(',') ? ';' : ','
  const rows = lines.map((line) => line.split(sep).map((cell) => cell.replace(/^"|"$/g, '')))
  const maxCols = Math.max(1, ...rows.map((r) => r.length))
  const colLetter = (i) => {
    let n = i, out = ''
    do { out = String.fromCharCode(65 + (n % 26)) + out; n = Math.floor(n / 26) - 1 } while (n >= 0)
    return out
  }
  const headerCells = Array.from({ length: maxCols }, (_, i) => `<th>${colLetter(i)}</th>`).join('')
  const bodyRows = rows
    .map((r, idx) => `<tr><th>${idx + 1}</th>${Array.from({ length: maxCols }, (_, c) => `<td>${escapeHtml(r[c] ?? '')}</td>`).join('')}</tr>`)
    .join('\n')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(name)}</title>
<style>body{font-family:system-ui,sans-serif;padding:16px}table{border-collapse:collapse;font-size:13px}th,td{border:1px solid #cbd5e1;padding:4px 8px;text-align:left}th{background:#f1f5f9}</style>
</head><body><h1>${escapeHtml(name)}</h1><p>CSV preview (${rows.length} row(s), separator "${sep}")</p>
<table><thead><tr><th>#</th>${headerCells}</tr></thead><tbody>${bodyRows}</tbody></table></body></html>`
}

function renderTextHtml(name, text) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(name)}</title>
<style>body{font-family:system-ui,sans-serif;padding:16px}pre{background:#f8fafc;border:1px solid #cbd5e1;padding:12px;white-space:pre-wrap;font-size:13px}</style>
</head><body><h1>${escapeHtml(name)}</h1><pre>${escapeHtml(text.slice(0, 100000))}</pre></body></html>`
}

async function loadCustomHelpersFactory(helpersFile) {
  if (!helpersFile || !fs.existsSync(helpersFile)) return null
  const mod = await import(`${pathToFileURL(helpersFile).href}?t=${Date.now()}`)
  return typeof mod.createAppHelpers === 'function' ? mod.createAppHelpers : null
}

/**
 * Target-gated Playwright session for a single AssertGate run.
 */
export class BrowserSession {
  constructor(config, run, brief, emitEvent) {
    this.config = config
    this.run = run
    this.brief = brief
    this.emitEvent = emitEvent
    this.authorizedOrigins = [normalizeOrigin(brief.target.baseUrl)]
    if (brief.target.apiBaseUrl) {
      const apiOrigin = normalizeOrigin(brief.target.apiBaseUrl)
      if (!this.authorizedOrigins.includes(apiOrigin)) this.authorizedOrigins.push(apiOrigin)
    }

    this.screenProfile = parseScreenProfile(brief.screen, config.browser.viewport)
    this.browser = null
    this.context = null
    this.mainPage = null
    this.activeWindowId = 'main'
    this.windows = new Map() // id -> { id, kind, page, name, document? }
    this.workstations = new Map() // name -> { name, role, context, page, app }
    this.nextWindowNum = 1
    this.nextDialogNum = 1
    this.nextDocNum = 1
    this.dialogQueue = [] // announced dialog expectations { answer, text, expiresAt }
    this.recentDialogs = []
    this.recentOpened = []
    this.clockState = null // { set, installedAt }
    this.customHelpersFactory = null
    this.tempDirs = []
  }

  async ensureOpen() {
    if (this.mainPage && !this.mainPage.isClosed()) return this.mainPage

    // Validate target origins before launching Chromium
    for (const origin of this.authorizedOrigins) {
      assertTargetAllowed(origin, this.config)
    }

    this.customHelpersFactory = await loadCustomHelpersFactory(this.config.helpersFile)

    if (!this.browser) {
      this.browser = await chromium.launch({
        headless: this.config.browser.headless,
        ignoreDefaultArgs: ['--hide-scrollbars'],
      })
    }

    this.context = await this.browser.newContext({
      viewport: this.screenProfile.viewport,
      deviceScaleFactor: this.screenProfile.deviceScaleFactor,
      acceptDownloads: true,
    })

    if (this.config.browser.trace) {
      await this.context.tracing.start({ screenshots: true, snapshots: true, sources: false })
    }

    this.mainPage = await this.context.newPage()
    this.mainPage.setDefaultTimeout(this.config.browser.timeoutMs)
    this._attachPageHooks(this.mainPage, 'main')
    this.windows.set('main', { id: 'main', kind: 'main', page: this.mainPage, name: 'main' })
    this.activeWindowId = 'main'
    return this.mainPage
  }

  _attachPageHooks(page, whereLabel) {
    page.on('dialog', async (dialog) => {
      const now = Date.now()
      this.dialogQueue = this.dialogQueue.filter((item) => item.expiresAt > now)
      const type = dialog.type()
      const message = dialog.message()
      const expected = this.dialogQueue.shift()

      let answer = 'dismiss'
      let text = undefined
      let announced = false

      if (expected) {
        announced = true
        answer = expected.answer
        text = expected.text
      } else if (type === 'alert' || type === 'beforeunload') {
        answer = 'accept'
      } else {
        answer = 'dismiss'
      }

      try {
        if (answer === 'accept') await dialog.accept(text)
        else await dialog.dismiss()
      } catch {
        // Ignore if page closed mid-dialog
      }

      const rec = {
        id: `n${this.nextDialogNum++}`,
        at: new Date().toISOString(),
        where: whereLabel,
        type,
        message,
        answer,
        announced,
      }
      this.run.dialogs.push(rec)
      this.recentDialogs.push(rec)
    })

    page.on('popup', async (popup) => {
      try {
        await popup.waitForLoadState('domcontentloaded', { timeout: this.config.browser.popupWaitMs }).catch(() => {})
        const id = `w${this.nextWindowNum++}`
        this._attachPageHooks(popup, id)
        this.windows.set(id, { id, kind: 'popup', page: popup, name: await popup.title().catch(() => id) })
        this.recentOpened.push(`WINDOW ${id} opened (${popup.url()})`)
      } catch {
        // Popup closed immediately (e.g. turned into download)
      }
    })

    page.on('download', async (download) => {
      try {
        const suggested = download.suggestedFilename() || 'download.bin'
        const safeName = suggested.replace(/[^A-Za-z0-9._-]/g, '_')
        const docId = `d${this.nextDocNum++}`
        const downloadsDir = path.join(runEvidenceDir(this.config, this.run.runId), 'downloads')
        ensureDir(downloadsDir)
        const targetPath = path.join(downloadsDir, `${docId}-${safeName}`)
        await download.saveAs(targetPath)
        const buf = fs.readFileSync(targetPath)
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
        const ext = path.extname(safeName).toLowerCase()
        const docRecord = { id: docId, name: safeName, path: targetPath, sha256, bytes: buf.length, ext }
        this.run.documents.push(docRecord)

        // Render CSV / plain text downloads into an inspectable window so observe + claim-check work on them
        if (['.csv', '.txt', '.json', '.log', '.md'].includes(ext)) {
          const text = buf.toString('utf8')
          const html = ext === '.csv' ? renderCsvHtml(safeName, text) : renderTextHtml(safeName, text)
          const viewPage = await this.context.newPage()
          await viewPage.setContent(html)
          const wid = `w${this.nextWindowNum++}`
          this.windows.set(wid, { id: wid, kind: 'document', page: viewPage, name: safeName, document: docRecord })
          this.recentOpened.push(`WINDOW ${wid} opened for download ${docId} (${safeName}, ${buf.length} bytes)`)
        } else {
          this.recentOpened.push(`DOWNLOAD ${docId} saved (${safeName}, ${buf.length} bytes)`)
        }
      } catch {
        // Download cancelled
      }
    })
  }

  activePage() {
    const entry = this.windows.get(this.activeWindowId)
    if (entry && !entry.page.isClosed()) return entry.page
    this.activeWindowId = 'main'
    return this.mainPage
  }

  resolveUrl(urlOrPath) {
    const resolved = new URL(urlOrPath, this.brief.target.baseUrl).toString()
    assertTargetAllowed(resolved, this.config, this.authorizedOrigins)
    return resolved
  }

  resolveTestfile(name) {
    const bare = path.basename(String(name ?? '').trim())
    if (!bare || bare !== String(name ?? '').trim() || bare.includes('..')) {
      throw new Error(`Invalid testfile name "${name}". Pass a bare filename from testfiles/.`)
    }
    const full = path.join(this.config.testfilesDir, bare)
    if (!fs.existsSync(full)) {
      const available = fs.existsSync(this.config.testfilesDir)
        ? fs.readdirSync(this.config.testfilesDir).join(', ')
        : 'none'
      throw new Error(`Unknown testfile "${bare}". Available: ${available || 'none'}`)
    }
    return full
  }

  expectDialog(answer = 'accept', text = undefined) {
    if (answer !== 'accept' && answer !== 'dismiss') {
      throw new Error(`expectDialog answer must be "accept" or "dismiss", got "${answer}".`)
    }
    this.dialogQueue.push({ answer, text, expiresAt: Date.now() + 120000 })
  }

  drainNotifications() {
    const lines = []
    for (const d of this.recentDialogs.splice(0)) {
      const warn = !d.announced && d.answer === 'dismiss' ? ' [NOT ANNOUNCED: guarded action did NOT happen]' : ''
      lines.push(`DIALOG ${d.id} (${d.where}) ${d.type}: "${d.message}" -> ${d.answer}${warn}`)
    }
    for (const msg of this.recentOpened.splice(0)) {
      lines.push(msg)
    }
    if (this.clockState) {
      lines.push(`CLOCK FAKED (set: ${this.clockState.set})`)
    }
    return lines
  }

  async navigate(urlOrPath) {
    const page = await this.ensureOpen()
    this.activeWindowId = 'main'
    const fullUrl = this.resolveUrl(urlOrPath)
    await page.goto(fullUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(150)
    return fullUrl
  }

  async observe(page = this.activePage()) {
    await this.ensureOpen()
    const targetPage = page ?? this.activePage()
    const summary = await targetPage.evaluate(() => {
      const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
      const headings = [...document.querySelectorAll('h1, h2, h3, [role="heading"]')]
        .map((el) => clean(el.innerText))
        .filter(Boolean)
        .slice(0, 10)
      const buttons = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => clean(el.innerText || el.value || el.getAttribute('aria-label')))
        .filter(Boolean)
        .slice(0, 20)
      const inputs = [...document.querySelectorAll('input, textarea, select')]
        .filter((el) => el.offsetParent !== null && el.type !== 'hidden')
        .map((el) => {
          const name = el.getAttribute('aria-label') || el.placeholder || el.name || el.id || el.type
          const val = el.type === 'password' ? '***' : clean(el.value)
          return `${name}${val ? `="${val}"` : ''}`
        })
        .slice(0, 20)
      const links = [...document.querySelectorAll('a[href]')]
        .filter((el) => el.offsetParent !== null)
        .map((el) => clean(el.innerText))
        .filter(Boolean)
        .slice(0, 15)
      const text = clean(document.body?.innerText ?? '').slice(0, 1200)
      return { headings, buttons, inputs, links, text }
    })

    const winList = [...this.windows.values()]
      .filter((w) => !w.page.isClosed())
      .map((w) => `${w.id}${w.id === this.activeWindowId ? '*' : ''} (${w.kind}: ${w.name})`)

    return {
      url: targetPage.url(),
      title: await targetPage.title().catch(() => ''),
      windows: winList,
      ...summary,
    }
  }

  async typeInto(page, selector, text, { append = false, delay = 30 } = {}) {
    const loc = page.locator(selector).first()
    await loc.click()
    if (!append) {
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
      await page.keyboard.press('Backspace')
    }
    await loc.pressSequentially(String(text), { delay })
  }

  async uploadFiles(page, selector, names, { modified = null } = {}) {
    const list = (Array.isArray(names) ? names : String(names).split(',').map((s) => s.trim())).filter(Boolean)
    const files = list.map((name) => {
      const src = this.resolveTestfile(name)
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'assertgate-upload-'))
      this.tempDirs.push(tmpDir)
      const dest = path.join(tmpDir, path.basename(src))
      fs.copyFileSync(src, dest)
      const stamp = modified ? new Date(modified) : new Date()
      if (!Number.isNaN(stamp.getTime())) fs.utimesSync(dest, stamp, stamp)
      return dest
    })
    const loc = page.locator(selector).first()
    const isInput = await loc.evaluate((el) => el.tagName === 'INPUT' && el.type === 'file').catch(() => false)
    if (isInput) {
      await loc.setInputFiles(files)
    } else {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), loc.click()])
      await chooser.setFiles(files)
    }
    return list
  }

  async setClock(timeSpec, { reload = false } = {}) {
    await this.ensureOpen()
    if (timeSpec === 'real') {
      if (this.clockState) {
        await this.context.clock.resume()
        this.clockState = null
      }
      return 'Clock restored to real time.'
    }
    const target = new Date(timeSpec)
    if (Number.isNaN(target.getTime())) throw new Error(`Invalid clock time "${timeSpec}".`)
    const now = this.clockState ? new Date(this.clockState.set).getTime() : Date.now()
    if (target.getTime() < now - 1000) {
      throw new Error('Clock only moves forward. For historical data, prepare fixtures before the run.')
    }
    if (!this.clockState) {
      await this.context.clock.install({ time: target })
    } else {
      await this.context.clock.setFixedTime(target)
      await this.context.clock.resume()
    }
    this.clockState = { set: target.toISOString(), installedAt: new Date().toISOString() }
    if (reload) await this.mainPage.reload({ waitUntil: 'domcontentloaded' })
    return `Clock set forward to ${this.clockState.set}${reload ? ' (page reloaded)' : ''}.`
  }

  async forwardClock(durationSpec) {
    if (!this.clockState) throw new Error('Clock is not faked yet; call app.clock(isoTime) first.')
    await this.context.clock.fastForward(durationSpec)
    return `Clock fast-forwarded by ${durationSpec}.`
  }

  async openTab(name, { route = null, fresh = false } = {}) {
    await this.ensureOpen()
    const existingTabs = [...this.windows.values()].filter((w) => w.kind === 'tab' && !w.page.isClosed())
    if (existingTabs.length >= 3) throw new Error('At most 3 tabs can be open at once.')
    const targetUrl = route ? this.resolveUrl(route) : this.mainPage.url()
    let tabPage
    if (fresh) {
      tabPage = await this.context.newPage()
      await tabPage.goto(targetUrl, { waitUntil: 'domcontentloaded' })
    } else {
      const [popup] = await Promise.all([
        this.context.waitForEvent('page'),
        this.mainPage.evaluate((u) => window.open(u, '_blank'), targetUrl),
      ])
      tabPage = popup
      await tabPage.waitForLoadState('domcontentloaded').catch(() => {})
    }
    const id = `w${this.nextWindowNum++}`
    this._attachPageHooks(tabPage, id)
    this.windows.set(id, { id, kind: 'tab', page: tabPage, name: String(name || id) })
    return {
      id,
      name: String(name || id),
      page: this.createGatedPage(tabPage),
      app: this.createHelpersFor(tabPage),
    }
  }

  async openWorkstation(name, role = null) {
    await this.ensureOpen()
    const key = String(name)
    if (this.workstations.has(key)) {
      const ws = this.workstations.get(key)
      return { name: ws.name, role: ws.role, page: this.createGatedPage(ws.page), app: ws.app }
    }
    if (this.workstations.size >= 3) throw new Error('At most 3 workstations can be open at once.')
    const ctx = await this.browser.newContext({
      viewport: this.screenProfile.viewport,
      deviceScaleFactor: this.screenProfile.deviceScaleFactor,
      acceptDownloads: true,
    })
    if (this.config.browser.trace) {
      await ctx.tracing.start({ screenshots: true, snapshots: true, sources: false })
    }
    const page = await ctx.newPage()
    page.setDefaultTimeout(this.config.browser.timeoutMs)
    this._attachPageHooks(page, `ws:${key}`)
    const app = this.createHelpersFor(page)
    if (role && typeof app.login === 'function') {
      await app.login(role)
    }
    const ws = { name: key, role, context: ctx, page, app }
    this.workstations.set(key, ws)
    return { name: ws.name, role: ws.role, page: this.createGatedPage(page), app }
  }

  /**
   * Build a target-gated Proxy around a Playwright Page so Layer 2 scripts cannot:
   * - navigate outside authorized origins
   * - escape to raw BrowserContext
   * - write forged screenshot files directly via page.screenshot({ path })
   */
  createGatedPage(rawPage) {
    const session = this
    const blocked = new Set(['context', 'request'])
    return new Proxy(rawPage, {
      get(target, prop) {
        if (prop === '__rawPage') return rawPage
        if (blocked.has(prop)) {
          throw new Error(`Access to page.${String(prop)} is blocked in sandboxed executor scripts.`)
        }
        if (prop === 'goto') {
          return async (url, options) => {
            const full = session.resolveUrl(url)
            return target.goto(full, options)
          }
        }
        if (prop === 'screenshot') {
          return async (options = {}) => {
            if (options && 'path' in options && options.path) {
              throw new Error('page.screenshot({ path }) is blocked; use capture(claim) to record evidence.')
            }
            return target.screenshot(options)
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  createHelpersFor(rawPage) {
    const gatedPage = this.createGatedPage(rawPage)
    const baseHelpers = {
      baseUrl: this.brief.target.baseUrl,
      credentials: this.brief.credentials ?? {},
      url: (route) => this.resolveUrl(route),
      type: (selector, text, opts) => this.typeInto(rawPage, selector, text, opts),
      upload: (selector, names, opts) => this.uploadFiles(rawPage, selector, names, opts),
      expectDialog: (answer = 'accept', text = undefined) => this.expectDialog(answer, text),
      clock: (timeSpec, opts) => this.setClock(timeSpec, opts),
      clockForward: (duration) => this.forwardClock(duration),
      tab: (name, opts) => this.openTab(name, opts),
      workstation: (name, role) => this.openWorkstation(name, role),
      windows: () =>
        [...this.windows.values()]
          .filter((w) => !w.page.isClosed())
          .map((w) => ({ id: w.id, kind: w.kind, name: w.name, url: w.page.url() })),
      window: (id) => {
        const entry = this.windows.get(id)
        if (!entry || entry.page.isClosed()) throw new Error(`Window "${id}" does not exist or is closed.`)
        return { id: entry.id, kind: entry.kind, page: this.createGatedPage(entry.page), document: entry.document ?? null }
      },
    }

    if (this.customHelpersFactory) {
      const custom = this.customHelpersFactory({
        page: gatedPage,
        baseUrl: this.brief.target.baseUrl,
        brief: this.brief,
        helpers: baseHelpers,
      })
      return { ...baseHelpers, ...(custom ?? {}) }
    }
    return baseHelpers
  }

  /**
   * Capture PNG evidence + DOM snapshot + run live claim-check.
   */
  async capture(claim, { page: targetPageOrProxy = null, fullPage = false } = {}) {
    await this.ensureOpen()
    const claimText = String(claim ?? '').trim()
    if (!claimText) throw new Error('capture(claim) requires a non-empty claim string starting with the scope ID (e.g. "S1 ...").')

    const rawPage = targetPageOrProxy?.__rawPage ?? targetPageOrProxy ?? this.activePage()
    const id = `e${this.run.evidence.length + 1}`
    const dir = runEvidenceDir(this.config, this.run.runId)
    ensureDir(dir)
    const pngPath = path.join(dir, `${id}.png`)
    const snapPath = path.join(dir, `${id}.json`)

    await rawPage.screenshot({ path: pngPath, fullPage })
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(pngPath)).digest('hex')

    const snapshot = await capturePageSnapshot(rawPage)
    const recentDialogs = this.run.dialogs.slice(-5)
    snapshot.dialogs = recentDialogs
    snapshot.viewport = this.screenProfile.label
    if (this.clockState) snapshot.clock = this.clockState
    fs.writeFileSync(snapPath, JSON.stringify(snapshot, null, 2), 'utf8')

    const check = this.config.browser.claimCheck
      ? evaluateClaimAgainstSnapshot(claimText, snapshot)
      : { status: 'unchecked', heading: snapshot.heading, checkedTokens: 0, problems: [] }

    // Identify if captured from a non-main window or workstation
    let windowId = null
    for (const [wid, entry] of this.windows) {
      if (entry.page === rawPage && wid !== 'main') windowId = wid
    }
    let workstationName = null
    for (const [name, ws] of this.workstations) {
      if (ws.page === rawPage) workstationName = name
    }

    const record = {
      id,
      at: new Date().toISOString(),
      claim: claimText,
      url: snapshot.url,
      path: pngPath,
      snapshot: snapPath,
      sha256,
      viewport: this.screenProfile.label,
      window: windowId,
      workstation: workstationName,
      clock: this.clockState ? { ...this.clockState } : null,
      likelyBlank: snapshot.likelyBlank,
      check,
    }
    this.run.evidence.push(record)

    this.emitEvent({
      type: 'evidence',
      id,
      claim: claimText,
      check: check.status,
      likelyBlank: snapshot.likelyBlank,
      url: snapshot.url,
    })

    return record
  }

  async runScript(code, { timeoutSeconds = null, onLabel = null } = {}) {
    const page = await this.ensureOpen()
    const targetPage = this.activePage() ?? page
    const gatedPage = this.createGatedPage(targetPage)
    const app = this.createHelpersFor(targetPage)
    const logs = []
    const scriptCaptures = []
    const scriptLabels = []

    const capture = async (claim, opts = {}) => {
      const rec = await this.capture(claim, opts)
      scriptCaptures.push(rec)
      return { id: rec.id, check: rec.check.status, problems: rec.check.problems }
    }
    const log = (...args) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    }
    const label = (text) => {
      const clean = String(text ?? '').trim()
      if (clean) {
        scriptLabels.push(clean)
        if (onLabel) onLabel(clean)
      }
    }

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    const fn = new AsyncFunction('page', 'app', 'capture', 'log', 'label', code)

    const timeoutMs = (timeoutSeconds ? Number(timeoutSeconds) * 1000 : this.config.browser.scriptTimeoutMs)
    let timer
    const result = await Promise.race([
      fn(gatedPage, app, capture, log, label),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`browser_script timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
      }),
    ]).finally(() => clearTimeout(timer))

    return { result, logs, captures: scriptCaptures, labels: scriptLabels }
  }

  async close() {
    const stateDir = runStateDir(this.config, this.run.runId)
    ensureDir(stateDir)
    for (const [name, ws] of this.workstations) {
      if (this.config.browser.trace) {
        await ws.context.tracing.stop({ path: path.join(stateDir, `trace-ws-${name}.zip`) }).catch(() => {})
      }
      await ws.context.close().catch(() => {})
    }
    this.workstations.clear()

    if (this.context) {
      if (this.config.browser.trace) {
        await this.context.tracing.stop({ path: path.join(stateDir, 'trace.zip') }).catch(() => {})
      }
      await this.context.close().catch(() => {})
      this.context = null
    }
    if (this.browser) {
      await this.browser.close().catch(() => {})
      this.browser = null
    }
    this.mainPage = null
    this.windows.clear()

    for (const dir of this.tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}
