import fs from 'node:fs'
import path from 'node:path'

/**
 * Resolve assertgate.config.json relative paths against the config file directory.
 */
export function loadConfig(configPath) {
  const resolvedConfig = path.resolve(configPath)
  const rootDir = path.dirname(resolvedConfig)
  const raw = JSON.parse(fs.readFileSync(resolvedConfig, 'utf8'))

  const resolveRel = (value, fallback) => path.resolve(rootDir, value ?? fallback)

  const allowedOrigins = (raw.allowedOrigins ?? []).map((entry) => {
    const u = new URL(entry)
    return u.origin
  })

  return {
    configPath: resolvedConfig,
    rootDir,
    runsDir: resolveRel(raw.runsDir, './runs'),
    stateDir: resolveRel(raw.stateDir, './.assertgate/runs'),
    evidenceDir: resolveRel(raw.evidenceDir, './.assertgate/evidence'),
    lessonsFile: raw.lessonsFile ? resolveRel(raw.lessonsFile, './lessons.yaml') : null,
    testfilesDir: resolveRel(raw.testfilesDir, './testfiles'),
    helpersFile: raw.helpersFile ? resolveRel(raw.helpersFile, './app-helpers.mjs') : null,
    allowedOrigins,
    browser: {
      headless: raw.browser?.headless ?? true,
      viewport: raw.browser?.viewport ?? { width: 1440, height: 900 },
      timeoutMs: raw.browser?.timeoutMs ?? 30000,
      scriptTimeoutMs: raw.browser?.scriptTimeoutMs ?? 300000,
      popupWaitMs: raw.browser?.popupWaitMs ?? 10000,
      claimCheck: raw.browser?.claimCheck ?? true,
      trace: raw.browser?.trace ?? true,
    },
  }
}

export function normalizeOrigin(urlString) {
  const u = new URL(urlString)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`Unsupported protocol in URL: ${urlString}`)
  }
  return u.origin
}

export function isOriginAllowed(urlString, allowedOrigins) {
  try {
    const origin = normalizeOrigin(urlString)
    return allowedOrigins.includes(origin)
  } catch {
    return false
  }
}

export function assertTargetAllowed(urlString, config, runOrigins = null) {
  const origin = normalizeOrigin(urlString)
  if (!config.allowedOrigins.includes(origin)) {
    throw new Error(
      `Target origin "${origin}" is not in allowedOrigins (${config.allowedOrigins.join(', ') || 'none'}). Add it to assertgate.config.json first.`
    )
  }
  if (runOrigins && !runOrigins.includes(origin)) {
    throw new Error(
      `Navigation/request to "${origin}" refused: authorized origins for this run are ${runOrigins.join(', ')}.`
    )
  }
  return origin
}
