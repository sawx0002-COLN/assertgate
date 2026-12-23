/**
 * Live Claim-Check: compare quoted strings and significant numbers in an executor's
 * capture claim against the actual DOM text & field values rendered on screen.
 *
 * Warn-only by design: it catches hallucinated passes in real time without ever
 * silently marking a claim as passed.
 */

const NEGATION_RE = /\b(not|no|absent|missing|hidden|deleted|removed|disappeared|empty|none|without|gone|never)\b/i

function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[„“”«»"]/g, '"')
    .replace(/[‘’']/g, "'")
    .replace(/ß/g, 'ss')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Strip leading scope prefix like "S1 (Login): " before extracting claim tokens.
 */
function stripScopePrefix(claim) {
  return String(claim ?? '').replace(/^S\d+[a-z]?\s*(\([^)]*\))?\s*:?\s*/i, '').trim()
}

/**
 * Extract quoted phrases ("...", '...', „...“) and significant decimal/currency/percent numbers.
 */
export function extractClaimTokens(claim) {
  const body = stripScopePrefix(claim)
  const quotes = []
  const quoteRe = /(?:"([^"\n]{2,120})"|„([^“\n]{2,120})“|“([^”\n]{2,120})”)/g
  let m
  while ((m = quoteRe.exec(body)) !== null) {
    const val = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (val.length >= 2) quotes.push(val)
  }

  // Numbers with decimals, currency symbols, or percentages (avoid matching bare "1" or "S2").
  const numbers = []
  const numRe = /(?:[$€£]\s?\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s?%|\d+[.,]\d+)/g
  while ((m = numRe.exec(body)) !== null) {
    numbers.push(m[0].trim())
  }

  return {
    body,
    quotes: [...new Set(quotes)],
    numbers: [...new Set(numbers)],
    hasNegation: NEGATION_RE.test(body),
  }
}

function numberVariants(token) {
  const cleaned = normalizeText(token)
  const variants = new Set([cleaned])
  variants.add(cleaned.replace(/\s+/g, ''))
  // Support 12.50 <-> 12,50 locale formatting
  if (cleaned.includes('.')) variants.add(cleaned.replace(/\./g, ','))
  if (cleaned.includes(',')) variants.add(cleaned.replace(/,/g, '.'))
  return [...variants]
}

/**
 * Evaluate a claim string against a page snapshot object.
 */
export function evaluateClaimAgainstSnapshot(claim, snapshot) {
  const { quotes, numbers, hasNegation } = extractClaimTokens(claim)
  const haystack = normalizeText(
    [
      snapshot?.title ?? '',
      snapshot?.heading ?? '',
      snapshot?.dialogTitle ?? '',
      snapshot?.visibleText ?? '',
      ...(snapshot?.fieldValues ?? []),
    ].join('\n')
  )

  const heading = snapshot?.heading || snapshot?.dialogTitle || snapshot?.title || null
  const checkedCount = quotes.length + numbers.length

  if (snapshot?.likelyBlank) {
    return {
      status: 'mismatch',
      heading,
      checkedTokens: checkedCount,
      problems: ['Captured page appears nearly blank (< 15 visible characters).'],
    }
  }

  if (checkedCount === 0) {
    return {
      status: 'unchecked',
      heading,
      checkedTokens: 0,
      problems: [],
    }
  }

  const missingQuotes = []
  for (const q of quotes) {
    if (!haystack.includes(normalizeText(q))) {
      missingQuotes.push(q)
    }
  }

  const missingNumbers = []
  for (const n of numbers) {
    const found = numberVariants(n).some((variant) => haystack.includes(variant))
    if (!found) missingNumbers.push(n)
  }

  if (missingQuotes.length === 0 && missingNumbers.length === 0) {
    return {
      status: 'ok',
      heading,
      checkedTokens: checkedCount,
      problems: [],
    }
  }

  // Negated claims ("X is not visible") or canvas-heavy screens are marked unchecked rather than hard mismatch.
  if (hasNegation || snapshot?.hasCanvas) {
    const reason = hasNegation ? 'claim expresses absence/negation' : 'page includes canvas graphics'
    return {
      status: 'unchecked',
      heading,
      checkedTokens: checkedCount,
      problems: [
        `Not found in DOM text (${reason}): ${[...missingQuotes.map((q) => `"${q}"`), ...missingNumbers].join(', ')}`,
      ],
    }
  }

  const problems = []
  if (missingQuotes.length > 0) {
    problems.push(`Quoted text not found on page: ${missingQuotes.map((q) => `"${q}"`).join(', ')}`)
  }
  if (missingNumbers.length > 0) {
    problems.push(`Numbers not found on page: ${missingNumbers.join(', ')}`)
  }

  return {
    status: 'mismatch',
    heading,
    checkedTokens: checkedCount,
    problems,
  }
}

/**
 * Evaluate a handoff claim's observed prose across all its cited evidence snapshots.
 */
export function evaluateObservedAgainstSnapshots(observedText, snapshots) {
  const combined = {
    title: snapshots.map((s) => s?.title ?? '').join('\n'),
    heading: snapshots.map((s) => s?.heading ?? '').join('\n'),
    dialogTitle: snapshots.map((s) => s?.dialogTitle ?? '').join('\n'),
    visibleText: snapshots.map((s) => s?.visibleText ?? '').join('\n'),
    fieldValues: snapshots.flatMap((s) => s?.fieldValues ?? []),
    hasCanvas: snapshots.some((s) => s?.hasCanvas),
    likelyBlank: snapshots.length > 0 && snapshots.every((s) => s?.likelyBlank),
  }
  return evaluateClaimAgainstSnapshot(observedText, combined)
}

/**
 * Capture a lightweight DOM snapshot directly from a Playwright Page.
 */
export async function capturePageSnapshot(page) {
  const frames = page.frames()
  const textParts = []
  const fieldValues = []
  let hasCanvas = false
  let heading = null
  let dialogTitle = null

  for (const frame of frames) {
    try {
      const info = await frame.evaluate(() => {
        const bodyText = document.body?.innerText ?? ''
        const h = document.querySelector('h1, h2, [role="heading"]')?.innerText?.trim() ?? null
        const dlg = document.querySelector('[role="dialog"] h1, [role="dialog"] h2, dialog h1, dialog h2')?.innerText?.trim() ?? null
        const values = []
        for (const el of document.querySelectorAll('input, textarea, select')) {
          if (el.type === 'password' || el.type === 'hidden') continue
          const v = el.tagName === 'SELECT'
            ? el.options?.[el.selectedIndex]?.text ?? el.value
            : el.value
          if (v && String(v).trim()) values.push(String(v).trim())
        }
        const canvas = document.querySelectorAll('canvas').length > 0
        return { bodyText, h, dlg, values, canvas }
      })
      if (info.bodyText) textParts.push(info.bodyText)
      if (!heading && info.h) heading = info.h
      if (!dialogTitle && info.dlg) dialogTitle = info.dlg
      if (info.values?.length) fieldValues.push(...info.values)
      if (info.canvas) hasCanvas = true
    } catch {
      // Cross-origin or detached frame — skip cleanly.
    }
  }

  const visibleText = textParts.join('\n').trim()
  const title = await page.title().catch(() => '')
  const url = page.url()

  return {
    at: new Date().toISOString(),
    url,
    title,
    heading,
    dialogTitle,
    hasCanvas,
    likelyBlank: visibleText.replace(/\s+/g, '').length < 15 && !hasCanvas,
    fieldValues: fieldValues.slice(0, 100),
    visibleText: visibleText.slice(0, 20000),
  }
}
