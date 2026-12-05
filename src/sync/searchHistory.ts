import type { SearchHistoryChanges, SearchHistoryDeletion, SearchHistoryEntry } from '@/api'
import { local, readJson, remove, writeJson } from '@/services/storage'

/** The server keeps this many terms, and so does the copy on this device. */
export const HISTORY_LIMIT = 50
/** The server takes at most this many uses and deletions per sync. */
const OUTBOX_LIMIT = 500

/**
 * The search history of an account on this device: the last answer of the server, and the
 * changes made here that the server has not confirmed yet (the outbox). Without the
 * `search-history` feature the outbox is never sent, and the history stays on this device.
 */
export interface StoredHistory {
  server: SearchHistoryEntry[]
  outbox: { entries: SearchHistoryEntry[]; deleted: SearchHistoryDeletion[]; clearedAt?: string }
}

/** The history belongs to the account: the next user of this browser must not see it. */
function keyOf(account: string): string {
  return `mkdocseditor.searchHistory.${account}`
}

/** Where the history was kept before the server had one: terms only, the last used first. */
function legacyKeyOf(account: string): string {
  return `mkdocseditor.recentSearches.${account}`
}

/** The spelling a term is shown in: trimmed, single spaces. */
export function cleanTerm(term: string): string {
  return term.trim().replace(/\s+/g, ' ')
}

/** Terms are the same if they differ only in case and white space, like on the server. */
function sameKey(term: string): string {
  return cleanTerm(term).toLowerCase()
}

function timeOf(rfc3339: string | undefined): number {
  const time = rfc3339 ? Date.parse(rfc3339) : NaN
  return Number.isNaN(time) ? -Infinity : time
}

function empty(): StoredHistory {
  return { server: [], outbox: { entries: [], deleted: [] } }
}

function isEntry(value: unknown): value is SearchHistoryEntry {
  const entry = value as Partial<SearchHistoryEntry> | null
  return typeof entry?.term === 'string' && typeof entry.usedAt === 'string'
}

function isDeletion(value: unknown): value is SearchHistoryDeletion {
  const deletion = value as Partial<SearchHistoryDeletion> | null
  return typeof deletion?.term === 'string' && typeof deletion.deletedAt === 'string'
}

function parse(value: unknown): StoredHistory | null {
  if (typeof value !== 'object' || value === null) return null
  const { server, outbox } = value as Partial<StoredHistory>
  const result = empty()
  if (Array.isArray(server)) result.server = server.filter(isEntry)
  if (typeof outbox === 'object' && outbox !== null) {
    if (Array.isArray(outbox.entries)) result.outbox.entries = outbox.entries.filter(isEntry)
    if (Array.isArray(outbox.deleted)) result.outbox.deleted = outbox.deleted.filter(isDeletion)
    if (typeof outbox.clearedAt === 'string') result.outbox.clearedAt = outbox.clearedAt
  }
  return result
}

/**
 * The terms kept before the server had a history become uses in the outbox, so the first sync
 * takes them along. They have no times: they get times a second apart, in their order.
 */
function migrated(account: string, now: number): StoredHistory | null {
  const terms = readJson<unknown>(local(), legacyKeyOf(account))
  if (!Array.isArray(terms)) return null
  const history = empty()
  history.outbox.entries = terms
    .filter((term): term is string => typeof term === 'string' && cleanTerm(term) !== '')
    .map((term, index) => ({ term, usedAt: new Date(now - index * 1000).toISOString() }))
  return history
}

export function loadHistory(account: string, now = Date.now()): StoredHistory {
  const stored = parse(readJson<unknown>(local(), keyOf(account)))
  if (stored) return stored
  const history = migrated(account, now)
  if (!history) return empty()
  saveHistory(account, history)
  remove(local(), legacyKeyOf(account))
  return history
}

function saveHistory(account: string, history: StoredHistory): void {
  writeJson(local(), keyOf(account), history)
}

/**
 * The history to show: the last answer of the server with the outbox on top, the last used term
 * first. A term is in it if its newest use is later than its newest deletion and the clear.
 */
export function termsOf(history: StoredHistory): string[] {
  const used = new Map<string, { term: string; at: number }>()
  for (const entry of [...history.server, ...history.outbox.entries]) {
    const key = sameKey(entry.term)
    const at = timeOf(entry.usedAt)
    const known = used.get(key)
    if (!known || at >= known.at) used.set(key, { term: cleanTerm(entry.term), at })
  }
  const deleted = new Map<string, number>()
  for (const deletion of history.outbox.deleted) {
    const key = sameKey(deletion.term)
    deleted.set(key, Math.max(deleted.get(key) ?? -Infinity, timeOf(deletion.deletedAt)))
  }
  const cleared = timeOf(history.outbox.clearedAt)
  return [...used.entries()]
    .filter(([key, { at }]) => at > cleared && at > (deleted.get(key) ?? -Infinity))
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, HISTORY_LIMIT)
    .map(([, { term }]) => term)
}

/** Keeps the newest change of each term, at most `OUTBOX_LIMIT` of them. */
function newestPerTerm<T extends { term: string }>(changes: T[], timeOf: (change: T) => number) {
  const newest = new Map<string, T>()
  for (const change of changes) {
    const key = sameKey(change.term)
    const known = newest.get(key)
    if (!known || timeOf(change) >= timeOf(known)) newest.set(key, change)
  }
  return [...newest.values()].sort((a, b) => timeOf(b) - timeOf(a)).slice(0, OUTBOX_LIMIT)
}

function update(account: string, change: (history: StoredHistory) => void): StoredHistory {
  const history = loadHistory(account)
  change(history)
  saveHistory(account, history)
  return history
}

/** Remembers that `term` was searched for now. */
export function recordSearch(account: string, term: string, now = Date.now()): StoredHistory {
  const cleaned = cleanTerm(term)
  return update(account, ({ outbox }) => {
    if (cleaned === '') return
    outbox.entries = newestPerTerm(
      [...outbox.entries, { term: cleaned, usedAt: new Date(now).toISOString() }],
      (entry) => timeOf(entry.usedAt),
    )
  })
}

/** The newest use of the term with `key`, or of any term without one, that this device knows. */
function newestUse(history: StoredHistory, key?: string): number {
  let newest = -Infinity
  for (const entry of [...history.server, ...history.outbox.entries])
    if (key === undefined || sameKey(entry.term) === key)
      newest = Math.max(newest, timeOf(entry.usedAt))
  return newest
}

/**
 * A deletion or clear must win over the uses shown: a clock behind the one that recorded them
 * would otherwise give it an earlier time.
 */
function laterThan(now: number, newest: number): string {
  return new Date(Math.max(now, newest + 1)).toISOString()
}

/** Removes `term` from the history. */
export function recordDeletion(account: string, term: string, now = Date.now()): StoredHistory {
  return update(account, (history) => {
    const { outbox } = history
    const deletedAt = laterThan(now, newestUse(history, sameKey(term)))
    outbox.deleted = newestPerTerm(
      [...outbox.deleted, { term: cleanTerm(term), deletedAt }],
      (deletion) => timeOf(deletion.deletedAt),
    )
  })
}

/** Removes all terms. Changes from before the clear no longer matter and leave the outbox. */
export function recordClear(account: string, now = Date.now()): StoredHistory {
  return update(account, (history) => {
    const clearedAt = laterThan(now, newestUse(history))
    history.outbox = { entries: [], deleted: [], clearedAt }
  })
}

/** The changes to send; an empty outbox gives `{}`, which only asks for the history. */
export function pendingChanges(history: StoredHistory): SearchHistoryChanges {
  const { entries, deleted, clearedAt } = history.outbox
  const changes: SearchHistoryChanges = {}
  if (entries.length > 0) changes.entries = entries.map((entry) => ({ ...entry }))
  if (deleted.length > 0) changes.deleted = deleted.map((deletion) => ({ ...deletion }))
  if (clearedAt) changes.clearedAt = clearedAt
  return changes
}

/**
 * Takes the answer of the server to `sent`: it becomes the history, and the sent changes leave
 * the outbox. Changes made while the sync ran stay for the next one.
 */
export function confirmSync(
  account: string,
  sent: SearchHistoryChanges,
  answer: SearchHistoryEntry[],
): StoredHistory {
  return update(account, (history) => {
    const { outbox } = history
    history.server = answer.filter(isEntry).slice(0, HISTORY_LIMIT)
    outbox.entries = outbox.entries.filter(
      (entry) => !sent.entries?.some((s) => s.term === entry.term && s.usedAt === entry.usedAt),
    )
    outbox.deleted = outbox.deleted.filter(
      (deletion) =>
        !sent.deleted?.some((s) => s.term === deletion.term && s.deletedAt === deletion.deletedAt),
    )
    if (outbox.clearedAt && outbox.clearedAt === sent.clearedAt) delete outbox.clearedAt
  })
}

/** Removes the history of `account` from this device, sent or not (sign-out). */
export function clearSearchHistory(account: string): void {
  remove(local(), keyOf(account))
  remove(local(), legacyKeyOf(account))
}
