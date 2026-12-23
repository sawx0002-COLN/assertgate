import test from 'node:test'
import assert from 'node:assert/strict'
import { createWatcher, isRoutineLine, isWakeupLine } from '../src/cli/watch.mjs'

test('watcher raises failure burst alarm on 3 failures in recent calls', () => {
  const w = createWatcher()
  const t = 1_700_000_000_000
  w.feed({ type: 'run/begin', time: t, resumed: false })
  let alarms = []
  for (let i = 1; i <= 3; i++) {
    w.feed({ type: 'tool/call', callId: `c${i}`, name: 'browser_act', args: {}, time: t + i * 1000 })
    alarms.push(...w.feed({ type: 'tool/result', callId: `c${i}`, name: 'browser_act', isError: true, text: 'Element not found', time: t + i * 1000 + 200 }))
  }
  assert.ok(alarms.some((l) => l.startsWith('ALARM ') && l.includes('failed')))
  assert.ok(alarms.some(isWakeupLine))
})

test('watcher raises repeat alarm on 4 identical browser_script calls', () => {
  const w = createWatcher()
  const t = 1_700_000_000_000
  w.feed({ type: 'run/begin', time: t })
  let lines = []
  for (let i = 1; i <= 4; i++) {
    lines.push(...w.feed({ type: 'tool/call', callId: `s${i}`, name: 'browser_script', args: { code: 'await page.click("#go")' }, time: t + i * 1000 }))
    w.feed({ type: 'tool/result', callId: `s${i}`, name: 'browser_script', isError: false, text: 'Script OK', time: t + i * 1000 + 100 })
  }
  assert.ok(lines.some((l) => l.startsWith('ALARM identical browser_script 4x')))
})

test('watcher flags destructive click, blank capture warning, and refused handoff', () => {
  const w = createWatcher()
  const t = 1_700_000_000_000
  w.feed({ type: 'run/begin', time: t })

  const dLines = w.feed({
    type: 'tool/call',
    callId: 'd1',
    name: 'browser_act',
    args: { action: 'click', selector: 'button:has-text("Delete Account")' },
    time: t + 1000,
  })
  assert.ok(dLines.some((l) => l.startsWith('ALARM destructive control')))

  const evLines = w.feed({
    type: 'evidence',
    id: 'e1',
    claim: 'S1: loaded',
    likelyBlank: true,
    check: 'mismatch',
    time: t + 2000,
  })
  assert.equal(isRoutineLine(evLines[0]), false)
  assert.equal(isWakeupLine(evLines[0]), true)

  const refLines = w.feed({ type: 'handoff/refused', text: 'unknown evidence e9', time: t + 3000 })
  assert.equal(isWakeupLine(refLines[0]), true)
})

test('watcher flags hung tool calls via tick()', () => {
  const w = createWatcher({ scriptTimeoutMs: 60_000 })
  const t = 1_700_000_000_000
  w.feed({ type: 'run/begin', time: t })
  w.feed({ type: 'tool/call', callId: 'h1', name: 'browser_script', args: { code: 'await new Promise(() => {})' }, time: t + 1000 })
  const alarms = w.tick(t + 1000 + 60_000 + 130_000)
  assert.ok(alarms.some((l) => l.includes('likely hung')))
})
