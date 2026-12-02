import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

import { ApiClient, setApiClient } from '@/api'
import { createFetchMock, json } from '@/test/fetchMock'
import { mountWithPlugins } from '@/test/mount'

import KioskSwitchDialog from './KioskSwitchDialog.vue'

const q = (selector: string) => document.querySelector<HTMLElement>(selector)

const reload = vi.fn()
vi.mock('@/composables/kioskSession', () => ({ reloadAfterSwitch: () => reload() }))

/** Draws on the pad: the grid is 300 × 300 px, dots at 50, 150 and 250. */
function drawPattern(dots: number[]): void {
  const pad = q('[data-testid="pattern-pad"]')!
  const at = (dot: number) => ({
    clientX: 50 + (dot % 3) * 100,
    clientY: 50 + Math.floor(dot / 3) * 100,
  })
  pad.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, ...at(dots[0]!) }))
  for (const dot of dots.slice(1)) {
    pad.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, ...at(dot) }))
  }
  pad.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
}

async function open(routes: Parameters<typeof createFetchMock>[0]) {
  const mock = createFetchMock({
    'GET /kiosk/users/': () =>
      json([
        { id: 'u-anna', displayName: 'Anna', color: '#1971c2', avatar: null, lockedUntil: null },
        {
          id: 'u-ben',
          displayName: 'Ben',
          color: '#2f9e44',
          avatar: null,
          lockedUntil: new Date(Date.now() + 600_000).toISOString(),
        },
      ]),
    ...routes,
  })
  setApiClient(new ApiClient({ baseUrl: 'http://backend', fetchFn: mock.fetchFn }))
  const props = reactive({ modelValue: false })
  const result = await mountWithPlugins(KioskSwitchDialog, { props })
  props.modelValue = true
  await flushPromises()
  return { ...result, mock }
}

describe('KioskSwitchDialog', () => {
  beforeEach(() => {
    reload.mockClear()
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 300,
    } as DOMRect)
  })
  afterEach(() => vi.restoreAllMocks())

  it('switches after the right pattern and reloads as that person', async () => {
    const { wrapper, mock } = await open({
      'POST /kiosk/switch/': () => json({ user: { id: 'u-anna' }, actingUntil: 'x' }),
    })
    expect(q('[data-testid="kiosk-user-u-ben"]')?.textContent).toContain('Locked until')
    expect(q('[data-testid="kiosk-user-u-ben"]')).toHaveProperty('disabled', true)
    q('[data-testid="kiosk-user-u-anna"]')!.click()
    await flushPromises()
    drawPattern([0, 2, 5, 8])
    await flushPromises()
    const sent = mock.requests.find((r) => r.url.endsWith('/kiosk/switch/'))
    expect(JSON.parse(String(sent?.body))).toEqual({ userId: 'u-anna', pattern: [0, 1, 2, 5, 8] })
    expect(reload).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('says how many tries are left after a wrong pattern, without signing out', async () => {
    const { wrapper } = await open({
      'POST /kiosk/switch/': () =>
        json({ code: 'invalid-pattern', message: 'wrong', details: { triesLeft: 3 } }, 401),
    })
    q('[data-testid="kiosk-user-u-anna"]')!.click()
    await flushPromises()
    drawPattern([0, 1, 2, 5])
    await flushPromises()
    expect(q('[data-testid="kiosk-switch-message"]')?.textContent).toContain(
      'Wrong pattern. 3 tries left.',
    )
    expect(reload).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
