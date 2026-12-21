import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref, shallowRef } from 'vue'

import type { SessionOptions } from '@/sync'

import { useDocumentSession } from './useDocumentSession'

interface Opened {
  id: string
  closed: boolean
  rename: (id: string) => void
}
const opened: Opened[] = []

vi.mock('@/sync', () => ({
  createDocumentSession: (id: string, options: SessionOptions) => {
    const entry: Opened = { id, closed: false, rename: (to) => options.onRenamed?.(to) }
    opened.push(entry)
    return {
      status: ref({ connection: 'local', readOnly: false, unsynced: false }),
      peers: shallowRef([]),
      ghosts: shallowRef([]),
      presenceKnown: ref(false),
      ready: Promise.resolve(),
      getText: () => id,
      close: () => (entry.closed = true),
    }
  },
}))

describe('useDocumentSession', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    opened.length = 0
  })

  function setup() {
    const id = ref('a')
    const renamed: string[] = []
    const wrapper = mount(
      defineComponent({
        setup() {
          useDocumentSession(
            () => id.value,
            (to) => renamed.push(to),
          )
          return () => h('div')
        },
      }),
    )
    return { id, renamed, wrapper }
  }

  it('keeps the session when the route follows its new id', async () => {
    const { id, renamed } = setup()
    opened[0]!.rename('b')
    expect(renamed).toEqual(['b'])
    id.value = 'b'
    await nextTick()
    expect(opened).toHaveLength(1)
    expect(opened[0]!.closed).toBe(false)
  })

  it('opens the renamed page anew when the user went to another one first', async () => {
    const { id } = setup()
    opened[0]!.rename('b')
    id.value = 'other'
    await nextTick()
    id.value = 'b'
    await nextTick()
    expect(opened.map((o) => o.id)).toEqual(['a', 'other', 'b'])
    expect(opened.map((o) => o.closed)).toEqual([true, true, false])
  })

  it('ignores the new id of a session that is closed', async () => {
    const { id, renamed } = setup()
    id.value = 'other'
    await nextTick()
    opened[0]!.rename('b')
    expect(renamed).toEqual([])
    id.value = 'b'
    await nextTick()
    expect(opened.at(-1)!.id).toBe('b')
  })
})
