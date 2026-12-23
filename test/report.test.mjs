import test from 'node:test'
import assert from 'node:assert/strict'
import { formatEvidenceTable } from '../src/cli/evidence-table.mjs'
import { deriveOverallVerdict, renderMarkdownReport } from '../src/cli/report.mjs'

test('formatEvidenceTable sorts mismatches first and shows problems', () => {
  const run = {
    runId: 'DEMO-1',
    evidence: [
      { id: 'e1', claim: 'S1: Welcome visible', check: { status: 'ok', heading: 'Expenses', problems: [] } },
      { id: 'e2', claim: 'S4: Total is $198.40', check: { status: 'mismatch', heading: 'Expenses', problems: ['Numbers not found on page: $198.40'] } },
    ],
  }
  const handoff = {
    claims: [
      { scope: 'S1', result: 'pass', observedCheck: 'ok', evidence: [{ id: 'e1' }] },
      { scope: 'S4', result: 'fail', observedCheck: 'ok', evidence: [{ id: 'e2' }] },
    ],
    procedure: { steps: [{ n: 1, lines: [{ evidence: [{ id: 'e1' }] }] }, { n: 2, lines: [{ evidence: [{ id: 'e2' }] }] }], warnings: [] },
  }
  const out = formatEvidenceTable(run, handoff)
  assert.match(out, /MISMATCHES/)
  assert.match(out, /Numbers not found on page: \$198\.40/)
  assert.ok(out.indexOf('  e2 ') < out.indexOf('  e1 '))
})

test('deriveOverallVerdict enforces honest rollup', () => {
  assert.equal(deriveOverallVerdict({ status: 'blocked', claims: [] }), 'BLOCKED')
  assert.equal(deriveOverallVerdict({ status: 'done', claims: [{ result: 'pass' }, { result: 'fail' }] }), 'FAIL')
  assert.equal(deriveOverallVerdict({ status: 'done', claims: [{ result: 'pass' }, { result: 'deviation' }] }), 'DEVIATION')
  assert.equal(deriveOverallVerdict({ status: 'done', claims: [{ result: 'pass' }, { result: 'not_testable' }] }), 'PARTIAL')
  assert.equal(deriveOverallVerdict({ status: 'done', claims: [{ result: 'pass' }] }), 'PASS')
})

test('renderMarkdownReport produces structured markdown with verdict, steps, and side effects', () => {
  const md = renderMarkdownReport({
    runId: 'DEMO-1',
    status: 'done',
    at: '2026-12-23T12:00:00Z',
    target: { baseUrl: 'http://127.0.0.1:4173', observedBuild: '1.2.0-demo' },
    summary: 'Found rounding bug in Total Approved.',
    claims: [
      {
        scope: 'S4',
        result: 'fail',
        observed: 'Displayed $197.00 instead of $198.40.',
        evidence: [{ id: 'e1', path: '/tmp/e1.png', check: { status: 'ok' } }],
      },
    ],
    sideEffects: ['Approved Train Fare (#3) on demo sandbox'],
    procedure: {
      steps: [{ n: 1, step: 'S4 Check Total Approved', expected: '$198.40', status: 'done', lines: [{ label: 'Read summary banner', children: [] }] }],
    },
    claimCheck: { mismatches: 0, unchecked: 0, warnings: [] },
  })
  assert.match(md, /\*\*FAIL\*\*/)
  assert.match(md, /\$197\.00 instead of \$198\.40/)
  assert.match(md, /Approved Train Fare/)
  assert.match(md, /Human approval is required/)
})
