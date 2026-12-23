import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

import { mountWithPlugins } from '@/test/mount'

import KeptCopiesBanner from './KeptCopiesBanner.vue'

const kept = vi.hoisted(() => ({
  copies: [] as { key: string; savedAt: number; text: string | null; bytes: Uint8Array }[],
  discarded: [] as string[],
}))

vi.mock('@/sync/localCopies', () => ({
  keptCopiesOf: vi.fn(async (id: string, takesIn?: string) =>
    id === 'doc' && takesIn !== 'e-2' ? [...kept.copies] : [],
  ),
  discardKeptCopy: vi.fn(async (_id: string, key: string) => {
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
  downloadBytes: vi.fn((name: string, bytes: Uint8Array) =>
    clipboard.downloads.push([name, String(bytes)]),
  ),
  downloadText: vi.fn((name: string, text: string) => clipboard.downloads.push([name, text])),
}))

const q = (selector: string) => document.querySelector<HTMLElement>(selector)
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]

describe('KeptCopiesBanner', () => {
  beforeEach(() => {
    kept.copies = [
      {
        key: 'k2',
        savedAt: Date.UTC(2026, 11, 20, 9, 30),
        text: 'Neuer\n',
        bytes: new Uint8Array([2]),
      },
      {
        key: 'k1',
        savedAt: Date.UTC(2026, 11, 19, 8, 0),
        text: 'Älter\n',
        bytes: new Uint8Array([1]),
      },
    ]
    kept.discarded = []
    clipboard.copied = []
    clipboard.downloads = []
  })
  afterEach(() => {
    document.body.innerHTML = ''
  })

  // reactive: the wrapper's render reads it, so changes reach the banner
  const props = reactive({
    documentId: 'doc',
    name: 'Rezepte/Kuchen.md',
    refresh: 0,
    takesIn: 'e-1' as string | null,
  })
  const mount = (documentId = 'doc') => {
    Object.assign(props, { documentId, refresh: 0, takesIn: 'e-1' })
    return mountWithPlugins(KeptCopiesBanner, { props })
  }

  it('offers the bytes of a damaged copy, and nothing that needs its text', async () => {
    kept.copies = [
      {
        key: 'k1',
        savedAt: Date.UTC(2026, 11, 19, 8, 0),
        text: null,
        bytes: new Uint8Array([7, 8]),
      },
    ]
    const { wrapper } = await mount()
    await flushPromises()
    expect(q('[data-testid="kept-copy"]')!.textContent).toContain('damaged')
    expect(q('[data-testid="kept-view"]')).toBeNull()
    expect(q('[data-testid="kept-copy-text"]')).toBeNull()
    q('[data-testid="kept-download"]')!.click()
    expect(clipboard.downloads).toEqual([['Kuchen (damaged 2026-12-19-08-00).automerge', '7,8']])
    wrapper.unmount()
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

  it('reads the copies again when the session sets one aside', async () => {
    const { wrapper } = await mount()
    await flushPromises()
    kept.copies.push({
      key: 'k0',
      savedAt: Date.UTC(2026, 11, 18),
      text: 'Ganz alt\n',
      bytes: new Uint8Array(),
    })
    props.refresh++
    await flushPromises()
    expect(all('[data-testid="kept-copy"]')).toHaveLength(3)
    wrapper.unmount()
  })

  it('leaves the choice of texts that the page takes in to `keptCopiesOf`', async () => {
    const { wrapper } = await mount()
    await flushPromises()
    props.takesIn = 'e-2'
    await flushPromises()
    expect(all('[data-testid="kept-copy"]')).toHaveLength(0)
    props.takesIn = null
    await flushPromises()
    expect(all('[data-testid="kept-copy"]')).toHaveLength(2)
    wrapper.unmount()
  })

  it('shows only the newest read when reads finish out of order', async () => {
    const { keptCopiesOf } = await import('@/sync/localCopies')
    let finishSlow!: () => void
    const slow = new Promise<void>((resolve) => (finishSlow = resolve))
    const stale = [...kept.copies]
    vi.mocked(keptCopiesOf).mockImplementationOnce(async () => {
      await slow
      return stale
    })
    const { wrapper } = await mount()
    // the first copy is discarded meanwhile, and a second read finishes first
    kept.copies = kept.copies.slice(1)
    props.refresh++
    await flushPromises()
    finishSlow()
    await flushPromises()
    expect(all('[data-testid="kept-copy"]')).toHaveLength(1)
    wrapper.unmount()
  })
})
