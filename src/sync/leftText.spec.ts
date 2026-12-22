import { afterEach, describe, expect, it, vi } from 'vitest'

/** The module as another tab of the browser has it. */
async function tab() {
  vi.resetModules()
  const { announceTexts, onTexts } = await import('./leftText')
  const heard: string[] = []
  return { announceTexts, heard, stop: onTexts((id) => heard.push(id)) }
}

describe('texts beside the stored copy of a page', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('are announced to this tab at once, and to the others', async () => {
    const [one, other] = [await tab(), await tab()]
    one.announceTexts('doc-1')
    expect(one.heard).toEqual(['doc-1'])
    await vi.waitFor(() => expect(other.heard).toEqual(['doc-1']))
    other.announceTexts('doc-2')
    await vi.waitFor(() => expect(one.heard).toEqual(['doc-1', 'doc-2']))

    one.stop()
    one.announceTexts('doc-3')
    await vi.waitFor(() => expect(other.heard).toEqual(['doc-1', 'doc-2', 'doc-3']))
    expect(one.heard).toHaveLength(2)
  })

  it('are announced to this tab without a channel between tabs', async () => {
    vi.stubGlobal('BroadcastChannel', undefined)
    const one = await tab()
    one.announceTexts('doc-1')
    expect(one.heard).toEqual(['doc-1'])
  })
})
