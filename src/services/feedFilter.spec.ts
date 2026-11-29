import { describe, expect, it } from 'vitest'

import { feedQuery } from '@/api/client'

import { DEFAULT_DASHBOARD_CHOICE, cleanChoice, dashboardFilter } from './feedFilter'

const query = (choice: Parameters<typeof dashboardFilter>[0]) =>
  new URLSearchParams(feedQuery(dashboardFilter(choice))).toString()

describe('dashboardFilter', () => {
  it('asks by default for the pages that are there, created, moved or edited, by everybody', () => {
    expect(query(DEFAULT_DASHBOARD_CHOICE)).toBe(
      'kind=created%2Cmoved%2Cedited&itemType=document&exists=true',
    )
  })

  it('includes the changes on disk and by the server with everybody, else only when asked', () => {
    expect(query({ ...DEFAULT_DASHBOARD_CHOICE, external: true })).not.toContain('author')
    expect(query({ ...DEFAULT_DASHBOARD_CHOICE, who: 'me' })).toContain('author=me')
    expect(query({ ...DEFAULT_DASHBOARD_CHOICE, who: 'me', external: true })).toContain(
      'author=me%2Cexternal',
    )
    expect(query({ ...DEFAULT_DASHBOARD_CHOICE, who: 'others', external: true })).toContain(
      'author=others%2Cexternal',
    )
  })

  it('asks for the kinds that are on', () => {
    expect(query({ ...DEFAULT_DASHBOARD_CHOICE, kinds: ['edited'] })).toContain('kind=edited')
  })
})

describe('cleanChoice', () => {
  it('makes a stored choice whole, and never asks for no kind', () => {
    expect(cleanChoice(null)).toEqual(DEFAULT_DASHBOARD_CHOICE)
    expect(cleanChoice({ who: 'nobody' as never, kinds: ['deleted' as never] })).toEqual(
      DEFAULT_DASHBOARD_CHOICE,
    )
    expect(cleanChoice({ kinds: [] }).kinds).toEqual(DEFAULT_DASHBOARD_CHOICE.kinds)
    expect(cleanChoice({ who: 'others', external: true, kinds: ['moved'] })).toEqual({
      who: 'others',
      external: true,
      kinds: ['moved'],
    })
  })
})
