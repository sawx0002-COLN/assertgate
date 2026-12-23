import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateClaimAgainstSnapshot,
  evaluateObservedAgainstSnapshots,
  extractClaimTokens,
} from '../src/mcp/claimcheck.mjs'

test('extractClaimTokens parses quoted strings and significant numbers', () => {
  const res = extractClaimTokens('S4 (Summary): Total shows "Total Approved: $197.00" with 12.5% tax')
  assert.deepEqual(res.quotes, ['Total Approved: $197.00'])
  assert.ok(res.numbers.includes('$197.00'))
  assert.ok(res.numbers.includes('12.5%'))
  assert.equal(res.hasNegation, false)
})

test('evaluateClaimAgainstSnapshot passes when quoted text and numbers appear on screen', () => {
  const snap = {
    title: 'Expense Demo',
    heading: 'Expenses',
    visibleText: 'Welcome, Jordan Approver\nTotal Approved: $197.00\nTrain Fare approved',
    fieldValues: ['Train'],
    likelyBlank: false,
    hasCanvas: false,
  }
  const check = evaluateClaimAgainstSnapshot(
    'S4: Banner shows "Welcome, Jordan Approver" and Total Approved is $197.00',
    snap
  )
  assert.equal(check.status, 'ok')
  assert.equal(check.problems.length, 0)
})

test('evaluateClaimAgainstSnapshot flags mismatch on hallucinated number or quote', () => {
  const snap = {
    title: 'Expense Demo',
    heading: 'Expenses',
    visibleText: 'Total Approved: $197.00',
    fieldValues: [],
    likelyBlank: false,
    hasCanvas: false,
  }
  const check = evaluateClaimAgainstSnapshot(
    'S4: Summary displays "All Paid" and total $198.40',
    snap
  )
  assert.equal(check.status, 'mismatch')
  assert.equal(check.problems.length, 2)
})

test('evaluateClaimAgainstSnapshot flags nearly blank pages as mismatch', () => {
  const check = evaluateClaimAgainstSnapshot('S1: Loaded', {
    title: '',
    heading: null,
    visibleText: '   ',
    likelyBlank: true,
    hasCanvas: false,
  })
  assert.equal(check.status, 'mismatch')
  assert.match(check.problems[0], /blank/i)
})

test('evaluateClaimAgainstSnapshot downgrades absent text in negated claims to unchecked', () => {
  const snap = {
    title: 'Expense Demo',
    heading: 'Expenses',
    visibleText: 'Train Fare $68.50',
    fieldValues: [],
    likelyBlank: false,
    hasCanvas: false,
  }
  const check = evaluateClaimAgainstSnapshot(
    'S2: "Conference Ticket" is not visible after filtering',
    snap
  )
  assert.equal(check.status, 'unchecked')
})

test('evaluateObservedAgainstSnapshots joins multiple snapshots', () => {
  const check = evaluateObservedAgainstSnapshots(
    'Welcome banner showed "Jordan Approver" and total showed $197.00',
    [
      { visibleText: 'Welcome, Jordan Approver', likelyBlank: false },
      { visibleText: 'Total Approved: $197.00', likelyBlank: false },
    ]
  )
  assert.equal(check.status, 'ok')
})
