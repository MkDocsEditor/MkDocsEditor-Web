import { expect, test as base } from '@playwright/test'

/**
 * `test` of all specs. A worker keeps one browser for all of its tests, and Playwright closes only
 * the page it made itself. The other devices a test opened (`userPage`, `browser.newContext`) would
 * stay open until the worker ends: dozens of apps that reload the tree at every change of the
 * wiki, on the CPU the current test needs.
 */
export const test = base.extend<{ closeOtherDevices: void }>({
  closeOtherDevices: [
    async ({ browser }, use) => {
      await use()
      await Promise.all(browser.contexts().map((context) => context.close()))
    },
    { auto: true },
  ],
})

export { expect }
