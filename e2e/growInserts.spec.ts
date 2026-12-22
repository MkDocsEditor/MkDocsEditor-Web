import type { Page } from '@playwright/test'

import { expect, test } from './fixtures'
import { createDocument, editorText, openEditor, testName, typeAt, userPage } from './helpers'
import { USERS } from './ports'

/** How long an insert of others grows (appearance.ts). */
const GROW_MS = 120

interface Growth {
  duration: number
  /** When the recording started; the growth starts after it and by `now`. */
  recordedFrom: number
  start: number
  now: number
  lefts: number[]
}

/**
 * Records where "Ende" is drawn at the start, in the middle and at the end of every growth of
 * inserted text. The growth is a Web Animation, set to these times by hand: which frames a busy
 * machine draws while it runs does not matter.
 */
async function recordGrowths(page: Page): Promise<void> {
  await page.evaluate(() => {
    const growths: Growth[] = []
    const recordedFrom = performance.now()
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
    Object.assign(window, { growths, left })
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...args) {
      const animation = animate.apply(this, args)
      if (this.matches('[data-grow]'))
        // once the editor has set its start time, and before anything is painted
        queueMicrotask(() => {
          const start = Number(animation.startTime)
          const duration = Number(animation.effect!.getComputedTiming().duration)
          const now = performance.now()
          const lefts = [0, duration / 4, duration].map((time) => {
            animation.currentTime = time
            return left()
          })
          growths.push({ duration, recordedFrom, now, start, lefts })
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
  await recordGrowths(bob)
  // of the text itself: the line also has the label of alice's cursor, which gets short after a while
  const place = () => bob.evaluate(() => (window as unknown as { left(): number }).left())
  const before = await place()

  await alice.keyboard.press('ControlOrMeta+Home')
  for (let i = 0; i < 7; i++) await alice.keyboard.press('ArrowRight')
  await alice.keyboard.insertText('in der Mitte ')
  await expect.poll(() => editorText(bob)).toBe('Anfang in der Mitte Ende')
  await expect(bob.locator('[data-grow]')).toHaveCount(0)
  const moved = (await place()) - before
  expect(moved).toBeGreaterThan(20)

  const growths = await bob.evaluate(() => (window as unknown as { growths: Growth[] }).growths)
  expect(growths).toHaveLength(1)
  const { duration, recordedFrom, now, start, lefts } = growths[0]!
  expect(duration).toBe(GROW_MS)
  expect(start).toBeGreaterThan(recordedFrom)
  expect(start).toBeLessThanOrEqual(now)
  const [first, middle, last] = lefts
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
