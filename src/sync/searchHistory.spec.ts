import { afterEach, describe, expect, it } from 'vitest'

import {
  confirmSync,
  loadHistory,
  pendingChanges,
  recordClear,
  recordDeletion,
  recordSearch,
  termsOf,
} from './searchHistory'

const at = (minute: number) => Date.parse(`2026-12-05T10:${String(minute).padStart(2, '0')}:00Z`)
const iso = (minute: number) => new Date(at(minute)).toISOString()

describe('search history', () => {
  afterEach(() => localStorage.clear())

  it('shows the last used term first, one entry for terms that differ in case and spaces', () => {
    recordSearch('anna', 'Apfel', at(1))
    recordSearch('anna', 'kuchen', at(2))
    const history = recordSearch('anna', '  APFEL ', at(3))
    expect(termsOf(history)).toEqual(['APFEL', 'kuchen'])
    expect(termsOf(recordSearch('anna', ' zwei   Worte ', at(4)))[0]).toBe('zwei Worte')
    // one use per term waits for the server
    expect(pendingChanges(loadHistory('anna')).entries).toEqual([
      { term: 'zwei Worte', usedAt: iso(4) },
      { term: 'APFEL', usedAt: iso(3) },
      { term: 'kuchen', usedAt: iso(2) },
    ])
  })

  it('keeps each account apart', () => {
    recordSearch('anna', 'geheim', at(1))
    expect(termsOf(loadHistory('ben'))).toEqual([])
  })

  it('puts the outbox on top of the answer of the server', () => {
    confirmSync('anna', {}, [
      { term: 'vesa', usedAt: iso(5) },
      { term: 'ugreen', usedAt: iso(4) },
    ])
    recordSearch('anna', 'monitor', at(6))
    recordDeletion('anna', 'VESA', at(7))
    expect(termsOf(loadHistory('anna'))).toEqual(['monitor', 'ugreen'])
    // a newer use brings a deleted term back
    expect(termsOf(recordSearch('anna', 'vesa', at(8)))).toEqual(['vesa', 'monitor', 'ugreen'])
  })

  it('hides everything used before a clear, and sends only the clear', () => {
    confirmSync('anna', {}, [{ term: 'vesa', usedAt: iso(5) }])
    recordSearch('anna', 'monitor', at(6))
    const history = recordClear('anna', at(7))
    expect(termsOf(history)).toEqual([])
    expect(pendingChanges(history)).toEqual({ clearedAt: iso(7) })
    expect(termsOf(recordSearch('anna', 'neu', at(8)))).toEqual(['neu'])
  })

  it('deletes and clears after the uses shown, also with a clock that is behind', () => {
    confirmSync('anna', {}, [{ term: 'vesa', usedAt: iso(5) }])
    recordSearch('anna', 'monitor', at(6))
    const deleted = recordDeletion('anna', 'Vesa', at(1))
    expect(pendingChanges(deleted).deleted).toEqual([
      { term: 'Vesa', deletedAt: new Date(at(5) + 1).toISOString() },
    ])
    expect(termsOf(deleted)).toEqual(['monitor'])
    expect(recordDeletion('anna', 'neu', at(9)).outbox.deleted[0]).toEqual({
      term: 'neu',
      deletedAt: iso(9),
    })
    expect(recordClear('anna', at(2)).outbox.clearedAt).toBe(new Date(at(6) + 1).toISOString())
  })

  it('asks only for the history with an empty outbox', () => {
    expect(pendingChanges(loadHistory('anna'))).toEqual({})
  })

  it('drops only the changes the server confirmed', () => {
    recordClear('anna', at(0))
    recordSearch('anna', 'eins', at(1))
    recordDeletion('anna', 'alt', at(1))
    const sent = pendingChanges(loadHistory('anna'))
    // made while the sync ran
    recordSearch('anna', 'zwei', at(2))
    recordSearch('anna', 'eins', at(3))
    const history = confirmSync('anna', sent, [{ term: 'eins', usedAt: iso(1) }])
    expect(pendingChanges(history)).toEqual({
      entries: [
        { term: 'eins', usedAt: iso(3) },
        { term: 'zwei', usedAt: iso(2) },
      ],
    })
    expect(history.server).toEqual([{ term: 'eins', usedAt: iso(1) }])
    expect(termsOf(history)).toEqual(['eins', 'zwei'])
  })

  it('moves the terms kept before the server had a history into the outbox, once', () => {
    localStorage.setItem('mkdocseditor.recentSearches.anna', JSON.stringify(['neu', 'alt', 3]))
    const history = loadHistory('anna', at(10))
    expect(termsOf(history)).toEqual(['neu', 'alt'])
    expect(pendingChanges(history).entries).toEqual([
      { term: 'neu', usedAt: iso(10) },
      { term: 'alt', usedAt: new Date(at(10) - 1000).toISOString() },
    ])
    expect(localStorage.getItem('mkdocseditor.recentSearches.anna')).toBeNull()
    confirmSync('anna', pendingChanges(history), [])
    expect(pendingChanges(loadHistory('anna'))).toEqual({})
  })

  it('survives broken stored data', () => {
    localStorage.setItem('mkdocseditor.searchHistory.anna', '{"server":[1],"outbox":"x"}')
    expect(termsOf(loadHistory('anna'))).toEqual([])
    localStorage.setItem('mkdocseditor.searchHistory.anna', 'kaputt')
    expect(termsOf(recordSearch('anna', 'apfel', at(1)))).toEqual(['apfel'])
  })
})
