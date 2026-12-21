import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { mountWithPlugins } from '@/test/mount'

import KeptCopiesBanner from './KeptCopiesBanner.vue'

const kept = vi.hoisted(() => ({
  copies: [] as { key: string; savedAt: number; text: string }[],
  discarded: [] as string[],
}))

vi.mock('@/sync/localCopies', () => ({
  keptCopiesOf: vi.fn(async (id: string) => (id === 'doc' ? [...kept.copies] : [])),
  discardKeptCopy: vi.fn(async (key: string) => {
    kept.discarded.push(key)
    kept.copies = kept.copies.filter((c) => c.key !== key)
  }),
}))

const clipboard = vi.hoisted(() => ({ copied: [] as string[], downloads: [] as string[][] }))
vi.mock('@/services/clipboard', () => ({
  copyText: vi.fn(async (text: string) => {
    clipboard.copied.push(text)
    return true
  }),
  downloadText: vi.fn((name: string, text: string) => clipboard.downloads.push([name, text])),
}))

const q = (selector: string) => document.querySelector<HTMLElement>(selector)
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

describe('KeptCopiesBanner', () => {
  beforeEach(() => {
    kept.copies = [
      { key: 'k2', savedAt: Date.UTC(2026, 11, 20, 9, 30), text: 'Neuer\n' },
      { key: 'k1', savedAt: Date.UTC(2026, 11, 19, 8, 0), text: 'Älter\n' },
    ]
    kept.discarded = []
    clipboard.copied = []
    clipboard.downloads = []
  })
  afterEach(() => {
    document.body.innerHTML = ''
  })

  const mount = (documentId = 'doc') =>
    mountWithPlugins(KeptCopiesBanner, {
      props: { documentId, name: 'Rezepte/Kuchen.md' },
    })

  it('shows nothing for a page without kept copies', async () => {
    const { wrapper } = await mount('other')
    await flushPromises()
    expect(q('[data-testid="kept-copies"]')).toBeNull()
    wrapper.unmount()
  })

  it('lists the kept copies, shows, copies and downloads their text', async () => {
    const { wrapper } = await mount()
    await flushPromises()
    expect(all('[data-testid="kept-copy"]')).toHaveLength(2)

    all('[data-testid="kept-view"]')[0]!.click()
    await flushPromises()
    expect(q('[data-testid="kept-text"]')?.textContent).toBe('Neuer\n')

    all('[data-testid="kept-copy-text"]')[1]!.click()
    await flushPromises()
    expect(clipboard.copied).toEqual(['Älter\n'])

    all('[data-testid="kept-download"]')[0]!.click()
    expect(clipboard.downloads).toEqual([['Kuchen (kept 2026-12-20-09-30).md', 'Neuer\n']])
    wrapper.unmount()
  })

  it('discards a kept copy after asking', async () => {
    const { wrapper } = await mount()
    await flushPromises()
    all('[data-testid="kept-discard"]')[1]!.click()
    await flushPromises()
    expect(kept.discarded).toEqual([])
    q('[data-testid="confirm-button"]')!.click()
    await flushPromises()
    expect(kept.discarded).toEqual(['k1'])
    expect(all('[data-testid="kept-copy"]')).toHaveLength(1)
    wrapper.unmount()
  })
})
