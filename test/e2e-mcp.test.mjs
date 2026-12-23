import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDemoServer } from '../demo-app/server.mjs'
import { createApp } from '../src/mcp/app.mjs'
import { formatEvidenceTable } from '../src/cli/evidence-table.mjs'
import { deriveOverallVerdict, renderMarkdownReport } from '../src/cli/report.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')

test('end-to-end MCP run against demo-app verifies gating, claim-check, dialogs, tabs, and handoff', async () => {
  const server = createDemoServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'assertgate-e2e-'))
  const runsDir = path.join(tmpRoot, 'runs')
  const stateDir = path.join(tmpRoot, '.state')
  const evidenceDir = path.join(tmpRoot, '.evidence')
  const runId = 'E2E-1'

  fs.mkdirSync(path.join(runsDir, runId), { recursive: true })
  fs.writeFileSync(
    path.join(runsDir, runId, 'brief.json'),
    JSON.stringify(
      {
        schema: 'assertgate-brief.v1',
        runId,
        goal: 'Verify login, filter, confirm approval, and approved total cents.',
        target: { baseUrl, apiBaseUrl: baseUrl, expectedBuild: '1.2.0-demo' },
        inScope: [
          'S1 Sign in as approver: dashboard shows "Welcome, Jordan Approver"',
          'S2 Filter by typing "Train": shows "Train Fare"',
          'S3 Approve "Train Fare" via confirm dialog: status becomes "approved"',
          'S4 Approved total shows exact cents ($198.40)',
        ],
        credentials: {
          approver: { username: 'approver', password: 'demo123' },
          analyst: { username: 'analyst', password: 'demo123' },
        },
      },
      null,
      2
    )
  )

  const config = {
    rootDir: tmpRoot,
    runsDir,
    stateDir,
    evidenceDir,
    lessonsFile: path.join(REPO_ROOT, 'lessons.yaml'),
    testfilesDir: path.join(REPO_ROOT, 'testfiles'),
    helpersFile: path.join(REPO_ROOT, 'app-helpers.mjs'),
    allowedOrigins: [baseUrl],
    browser: {
      headless: true,
      viewport: { width: 1280, height: 800 },
      timeoutMs: 15000,
      scriptTimeoutMs: 60000,
      popupWaitMs: 5000,
      claimCheck: true,
      trace: true,
    },
  }

  const app = createApp(config)

  try {
    // 1. Begin & scope & plan
    const begin = await app.call('run_begin', { runId })
    assert.equal(begin.isError, false)
    assert.match(begin.text, /Started run E2E-1/)

    const scope = await app.call('scope_define', { runId })
    assert.equal(scope.isError, false)
    assert.match(scope.text, /4 claim\(s\)/)

    const plan = await app.call('test_plan', {
      runId,
      steps: [
        'S1 Login as approver => Welcome, Jordan Approver visible',
        'S2 Filter for Train => Only Train Fare row shown',
        'S3 Approve Train Fare => Status changes to approved',
        'S4 Check Total Approved => Shows $198.40',
      ],
    })
    assert.equal(plan.isError, false)

    // 2. Read-only api_get version check
    const ver = await app.call('api_get', { runId, path: '/api/version' })
    assert.equal(ver.isError, false)
    assert.match(ver.text, /1\.2\.0-demo/)

    // 3. Step 1: Login + valid capture (claim-check should be OK) + lesson injection check
    const s1 = await app.call('browser_script', {
      runId,
      label: 'Sign in as approver',
      code: `
        label('Open login page and submit approver credentials')
        await app.login('approver')
        const cap = await capture('S1: Dashboard shows "Welcome, Jordan Approver"')
        return cap
      `,
    })
    assert.equal(s1.isError, false, s1.text)
    assert.match(s1.text, /Captured e1 \[ok\]/)
    assert.match(s1.text, /LESSON \[demo-filter-needs-typing\]/)
    await app.call('step_record', { runId, status: 'done', scope: 'S1' })

    // 4. Verify origin gate blocks off-target navigation & forged screenshot path
    const blockedNav = await app.call('browser_script', {
      runId,
      label: '-',
      code: `await page.goto('https://example.com')`,
    })
    assert.equal(blockedNav.isError, true)
    assert.match(blockedNav.text, /not in allowedOrigins|refused/i)

    const blockedShot = await app.call('browser_script', {
      runId,
      label: '-',
      code: `await page.screenshot({ path: 'forged.png' })`,
    })
    assert.equal(blockedShot.isError, true)
    assert.match(blockedShot.text, /blocked/i)

    // 5. Step 2: Type filter (keyup) + capture
    const s2 = await app.call('browser_script', {
      runId,
      label: 'Filter expenses by typing Train',
      code: `
        label('Type "Train" into filter input')
        await app.type('#search', 'Train')
        const rows = await page.locator('#expense-rows tr').count()
        const cap = await capture('S2: Filtered list shows "Train Fare" for $68.50')
        return { rows, cap }
      `,
    })
    assert.equal(s2.isError, false, s2.text)
    assert.match(s2.text, /"rows":1/)
    assert.match(s2.text, /Captured e2 \[ok\]/)
    await app.call('step_record', { runId, status: 'done', scope: 'S2' })

    // 6. Step 3: Unannounced confirm auto-dismisses, then announced accept approves Train Fare
    const s3 = await app.call('browser_script', {
      runId,
      label: 'Approve Train Fare with confirm dialog',
      code: `
        label('Click Approve without announcing dialog (safety check)')
        await page.locator('button.approve').first().click()
        const stillPending = await page.locator('tr[data-expense-id="3"] .badge').innerText()
        label('Announce confirm accept and approve Train Fare')
        app.expectDialog('accept')
        await page.locator('button.approve').first().click()
        await page.locator('tr[data-expense-id="3"] .badge.approved').waitFor()
        const cap = await capture('S3: "Train Fare" status badge displays "approved"')
        return { stillPending, cap }
      `,
    })
    assert.equal(s3.isError, false, s3.text)
    assert.match(s3.text, /"stillPending":"pending"/)
    assert.match(s3.text, /NOT ANNOUNCED: guarded action did NOT happen/)
    assert.match(s3.text, /Captured e3 \[ok\]/)
    await app.call('step_record', { runId, status: 'done', scope: 'S3' })

    // 7. Step 4: Verify live claim-check catches hallucinated $198.40, then capture honest $197.00 defect
    const s4 = await app.call('browser_script', {
      runId,
      label: 'Check Total Approved calculation',
      code: `
        const total = await app.approvedTotalText()
        const wrongClaim = await capture('S4: Total Approved shows $198.40')
        const trueClaim = await capture('S4: Total Approved displays "$197.00" instead of expected $198.40 (defect)')
        return { total, wrongClaim, trueClaim }
      `,
    })
    assert.equal(s4.isError, false, s4.text)
    assert.match(s4.text, /Captured e4 \[mismatch\]/)
    assert.match(s4.text, /"total":"Total Approved: \$197\.00"/)

    // Honest capture quoting only what is actually on screen ($197.00) passes claim-check cleanly
    const s4Honest = await app.call('evidence_capture', {
      runId,
      claim: 'S4: Banner displays "Total Approved: $197.00"',
    })
    assert.match(s4Honest.text, /Captured e6 \[ok\]/)
    await app.call('step_record', { runId, status: 'done', scope: 'S4' })

    // 8. Mid-run steer pickup check
    fs.writeFileSync(path.join(runsDir, runId, 'steer.md'), 'Double-check /api/expenses before handoff.\n', 'utf8')
    const apiCheck = await app.call('api_get', { runId, path: '/api/expenses' })
    assert.match(apiCheck.text, /STEER: Double-check \/api\/expenses before handoff\./)
    assert.match(apiCheck.text, /"status":"approved"/)

    // 9. Refused handoff on unknown evidence ID
    const badHandoff = await app.call('run_handoff', {
      runId,
      status: 'done',
      summary: 'Test',
      claims: [{ scope: 'S1', result: 'pass', observed: 'ok', evidenceIds: ['e999'] }],
    })
    assert.equal(badHandoff.isError, true)
    assert.match(badHandoff.text, /run_handoff refused/)

    // 10. Valid handoff
    const handoffRes = await app.call('run_handoff', {
      runId,
      status: 'done',
      observedBuild: '1.2.0-demo',
      summary: 'S1-S3 passed; S4 failed because Total Approved displays $197.00 instead of $198.40.',
      claims: [
        { scope: 'S1', result: 'pass', observed: 'Dashboard displays "Welcome, Jordan Approver".', evidenceIds: ['e1'] },
        { scope: 'S2', result: 'pass', observed: 'Typing "Train" narrowed list to "Train Fare" ($68.50).', evidenceIds: ['e2'] },
        { scope: 'S3', result: 'pass', observed: 'After accepting confirm dialog, "Train Fare" shows "approved".', evidenceIds: ['e3'] },
        { scope: 'S4', result: 'fail', observed: 'Banner shows "Total Approved: $197.00" (cents truncated from $129.90 + $68.50).', evidenceIds: ['e6'] },
      ],
      sideEffects: ['Approved expense #3 (Train Fare) on demo server'],
    })
    assert.equal(handoffRes.isError, false, handoffRes.text)

    // 11. Verify CLI audit table + Markdown report on real generated artifacts
    const runState = JSON.parse(fs.readFileSync(path.join(stateDir, runId, 'run.json'), 'utf8'))
    const handoff = JSON.parse(fs.readFileSync(path.join(runsDir, runId, 'handoff.json'), 'utf8'))
    assert.equal(deriveOverallVerdict(handoff), 'FAIL')
    assert.equal(handoff.claimCheck.mismatches, 0)

    const table = formatEvidenceTable(runState, handoff)
    assert.match(table, /Claim check — run E2E-1/)
    const report = renderMarkdownReport(handoff, { baseDir: path.join(runsDir, runId) })
    assert.match(report, /\*\*FAIL\*\*/)
    assert.match(report, /Total Approved: \$197\.00/)
    assert.ok(fs.existsSync(path.join(runsDir, runId, 'executor-log.txt')))
  } finally {
    await app.close()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})
