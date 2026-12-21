import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory, createRouter } from 'vue-router'

import { goToReturnPath, isAppPath, returnPathOf, safeReturnPath } from './returnPath'

const Stub = { render: () => null }
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', name: 'home', component: Stub },
    { path: '/document/:id', name: 'document', component: Stub },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
})

describe('safeReturnPath', () => {
  it('takes paths on this host, with query and fragment', () => {
    expect(safeReturnPath('/site/Haus/')).toBe('/site/Haus/')
    expect(safeReturnPath('/document/1?change=x#top')).toBe('/document/1?change=x#top')
    expect(safeReturnPath('/site/K%C3%BCche/')).toBe('/site/K%C3%BCche/')
  })

  it.each([
    ['another host', '//evil.example/'],
    ['another host with a backslash', '/\\evil.example/'],
    ['a backslash later on', '/site\\..\\..\\evil'],
    ['a scheme', 'https://evil.example/'],
    ['javascript', 'javascript:alert(1)'],
    ['a relative path', 'site/'],
    ['a tab in the host part', '/\t/evil.example/'],
    ['a newline', '/site/\n'],
    ['leading whitespace', ' /site/'],
    ['an empty value', ''],
    ['no string', 42],
  ])('rejects %s', (_, value) => {
    expect(safeReturnPath(value)).toBeUndefined()
  })
})

describe('returnPathOf', () => {
  it('prefers next, then redirect, then home', () => {
    expect(returnPathOf({ next: '/site/a/', redirect: '/document/1' })).toBe('/site/a/')
    expect(returnPathOf({ next: '//evil.example', redirect: '/document/1' })).toBe('/document/1')
    expect(returnPathOf({ next: ['/site/b/', '/site/c/'] })).toBe('/site/b/')
    expect(returnPathOf({})).toBe('/')
  })
})

describe('going there', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('tells routes of the app from other paths on the host', () => {
    expect(isAppPath(router, '/document/1')).toBe(true)
    expect(isAppPath(router, '/')).toBe(true)
    expect(isAppPath(router, '/site/Haus/')).toBe(false)
    expect(isAppPath(router, '/api/server-info/')).toBe(false)
  })

  it('routes inside the app, and loads other pages', async () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign, origin: window.location.origin })
    await goToReturnPath(router, '/document/7?section=Zutaten')
    expect(router.currentRoute.value.fullPath).toBe('/document/7?section=Zutaten')
    expect(assign).not.toHaveBeenCalled()
    await goToReturnPath(router, '/site/Haus/')
    expect(assign).toHaveBeenCalledWith('/site/Haus/')
  })
})
