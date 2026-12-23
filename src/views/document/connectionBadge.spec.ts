import { describe, expect, it } from 'vitest'

import type { SessionStatus } from '@/sync/session'

import { connectionBadge } from './connectionBadge'

const badge = (status: Partial<SessionStatus>) =>
  connectionBadge({ connection: 'online', readOnly: false, unsynced: false, ...status })?.text

describe('connectionBadge', () => {
  it('does not say "Saved" while stored changes cannot be read', () => {
    expect(badge({})).toBe('Saved')
    expect(badge({ unreadable: true })).toBe('Stored changes not readable')
    expect(badge({ unreadable: true, unsynced: true })).toBe('Saving …')
  })

  it('says it also while the server is not reachable from the start', () => {
    expect(badge({ connection: 'connecting' })).toBe('Connecting …')
    expect(badge({ connection: 'connecting', unreadable: true })).toBe(
      'Stored changes not readable',
    )
  })

  it('says that changes stay here only when they are stored', () => {
    const offline = { connection: 'offline', unsynced: true } as const
    expect(badge(offline)).toBe('Offline – changes stay here')
    expect(badge({ ...offline, onlyInTab: true })).toBe('Offline – changes only in this tab')
    expect(badge({ connection: 'offline', onlyInTab: true })).toBe('Offline')
  })

  it('says it also for a page that only this tab has', () => {
    const local = { connection: 'local', unsynced: true } as const
    expect(badge(local)).toBe('Not on the server yet')
    expect(badge({ ...local, onlyInTab: true })).toBe('Not on the server yet – only in this tab')
    // the tab that has the page open first holds the text
    expect(badge({ ...local, onlyInTab: true, readOnly: true })).toBe('Not on the server yet')
  })
})
