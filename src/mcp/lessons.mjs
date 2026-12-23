import fs from 'node:fs'
import YAML from 'yaml'

/**
 * Load durable executor lessons from lessons.yaml and match them to active URLs/routes.
 */
export function loadLessons(lessonsFile) {
  if (!lessonsFile || !fs.existsSync(lessonsFile)) return []
  try {
    const parsed = YAML.parse(fs.readFileSync(lessonsFile, 'utf8'))
    const items = Array.isArray(parsed?.lessons) ? parsed.lessons : []
    return items
      .filter((item) => item && item.id && item.lesson)
      .map((item) => ({
        id: String(item.id),
        match: Array.isArray(item.match) ? item.match.map((m) => String(m).toLowerCase()) : [],
        lesson: String(item.lesson).trim(),
      }))
  } catch {
    return []
  }
}

export function matchLessons(lessons, contextText, alreadyDelivered = new Set()) {
  const haystack = String(contextText ?? '').toLowerCase()
  if (!haystack) return []
  const hits = []
  for (const item of lessons) {
    if (alreadyDelivered.has(item.id)) continue
    if (item.match.length === 0) continue
    if (item.match.some((token) => haystack.includes(token))) {
      alreadyDelivered.add(item.id)
      hits.push(item)
    }
  }
  return hits
}
