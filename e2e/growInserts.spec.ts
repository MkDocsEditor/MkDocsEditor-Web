import type { Page } from '@playwright/test'

import { expect, test } from './fixtures'
import { createDocument, editorText, openEditor, testName, typeAt, userPage } from './helpers'
import { USERS } from './ports'

/**
 * Records where "Ende" is drawn at the start, in the middle and at the end of every growth of
 * inserted text. The growth is a Web Animation, set to these times by hand: which frames a busy
 * machine draws while it runs (120 ms) does not matter.
 */
async function recordGrowths(page: Page): Promise<void> {
  await page.evaluate(() => {
    const growths: number[][] = []
    Object.assign(window, { growths })
    const left = () => {
      const line = document.querySelector('.cm-line')!
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = node.textContent!.indexOf('Ende')
        if (at < 0 || node.parentElement?.closest('.cm-remote-caret')) continue
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + 1)
        return range.getBoundingClientRect().left
      }
      return NaN
    }
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args)
      if (this.matches('[data-grow]'))
        // once the editor has set its start time, and before anything is painted
        queueMicrotask(() => {
          const start = animation.startTime
          const duration = Number(animation.effect!.getComputedTiming().duration)
          growths.push(
            [0, duration / 4, duration].map((time) => {
              animation.currentTime = time
              return left()
            }),
          )
          animation.startTime = start
        })
      return animation
    }
  })
}

test('text after an insert of others moves smoothly to its place', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the same on every screen')
  const id = await createDocument(testName('Wachsen', testInfo))
  const alice = await userPage(browser, USERS.alice, testInfo.project.use)
  const bob = await userPage(browser, USERS.bob, testInfo.project.use)
  await openEditor(alice, id)
  await openEditor(bob, id)
  await typeAt(alice, 'end', 'Anfang Ende')
  await expect.poll(() => editorText(bob)).toBe('Anfang Ende')
  // what alice typed has grown to its place
  await expect(bob.locator('[data-grow]')).toHaveCount(0)
  const place = () =>
    bob.locator('.cm-line').evaluate((line) => {
      const range = document.createRange()
      range.selectNodeContents(line)
      return range.getBoundingClientRect().right
    })
  const before = await place()
  await recordGrowths(bob)

  await alice.keyboard.press('ControlOrMeta+Home')
  for (let i = 0; i < 7; i++) await alice.keyboard.press('ArrowRight')
  await alice.keyboard.insertText('in der Mitte ')
  await expect.poll(() => editorText(bob)).toBe('Anfang in der Mitte Ende')
  await expect(bob.locator('[data-grow]')).toHaveCount(0)
  const moved = (await place()) - before
  expect(moved).toBeGreaterThan(20)

  const growths = await bob.evaluate(() => (window as unknown as { growths: number[][] }).growths)
  expect(growths).toHaveLength(1)
  const [first, middle, last] = growths[0]!
  // it starts where it was, and moves to its new place instead of jumping there
  expect(last! - first!).toBeGreaterThan(moved * 0.9)
  expect(middle!).toBeGreaterThan(first! + 2)
  expect(middle!).toBeLessThan(last! - 2)
})

test('an insert of others shows at once when edits of others are not animated', async ({
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'the same on every screen')
  const id = await createDocument(testName('Sofort', testInfo))
  const alice = await userPage(browser, USERS.alice, testInfo.project.use)
  const bob = await userPage(browser, USERS.bob, testInfo.project.use)
  await bob.evaluate(() => localStorage.setItem('mkdocseditor.fadeIn', 'false'))
  await openEditor(alice, id)
  await openEditor(bob, id)
  await typeAt(alice, 'end', 'Anfang Ende')
  await expect.poll(() => editorText(bob)).toBe('Anfang Ende')
  await alice.keyboard.insertText(' und mehr')
  await expect.poll(() => editorText(bob)).toBe('Anfang Ende und mehr')
  await expect(bob.locator('[data-grow]')).toHaveCount(0)
})
