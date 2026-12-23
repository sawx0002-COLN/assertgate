/**
 * Pluggable App Helpers for AssertGate Layer 2 (`browser_script`).
 *
 * Customize this file for your own application so the executor can call
 * high-level domain shortcuts (e.g. `await app.login('approver')`) instead of
 * repeating raw selectors in every script.
 *
 * Out of the box, this file is wired for `demo-app/server.mjs`.
 */
export function createAppHelpers({ page, baseUrl, brief }) {
  return {
    /**
     * Sign into the demo app using credentials from brief.json (or demo defaults).
     */
    async login(role = 'approver') {
      const cred = brief.credentials?.[role] ?? { username: role, password: 'demo123' }
      await page.goto(baseUrl)
      const isSignedIn = await page.locator('#app-view:not(.hidden)').isVisible().catch(() => false)
      if (isSignedIn) return true
      await page.fill('#username', cred.username)
      await page.fill('#password', cred.password)
      await page.click('#login-form button[type="submit"]')
      await page.locator('#app-view:not(.hidden)').waitFor({ state: 'visible', timeout: 10000 })
      return true
    },

    /**
     * Read the displayed Total Approved summary banner text.
     */
    async approvedTotalText() {
      return (await page.locator('#total-approved').innerText()).trim()
    },
  }
}
