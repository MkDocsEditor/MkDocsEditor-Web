import DiffMatchPatch, { DIFF_DELETE, DIFF_EQUAL, DIFF_INSERT } from 'diff-match-patch'
import type { Diff } from 'diff-match-patch'
import type { Ref } from 'vue'

import type { AgentInfo } from './protocol'

/**
 * The contract between the editor and a sync implementation.
 *
 * The editor (CodeMirror) only talks to a DocumentSession. Implementations: a read-only REST
 * snapshot, and the Automerge websocket session of the backend's sync protocol. All positions
 * are UTF-16 indices into the current text, like JavaScript strings and CodeMirror.
 */

/** One replacement. A list of changes applies in order: each one sees the text after the previous. */
export interface TextChange {
  from: number
  to: number
  insert: string
}

/**
 * Text another writer just inserted, in the text after the changes it came with. `writer` is the
 * Automerge actor id of the person's or agent's copy.
 */
export interface WrittenRange {
  writer: string
  from: number
  to: number
  /** Text of a live agent change (`agent-change`): revealed bit by bit, as if typed. */
  reveal?: boolean
}

export interface TextSelection {
  anchor: number
  head: number
}

type ConnectionState =
  /** Opening the connection or loading the document. */
  | 'connecting'
  /** Connected and in sync (or syncing). */
  | 'online'
  /** Lost the connection; local edits are kept and sent after the reconnect. */
  | 'offline'
  /** No live connection by design (read-only snapshot). */
  | 'snapshot'
  /**
   * A page of this browser the server does not have yet: edits stay here, and it connects once
   * the server adopted it (`docs/offline-resources.md` section 7).
   */
  | 'local'
  /** The session ended (document deleted, logged out, fatal error). */
  | 'closed'

/** The text someone is looking at: the indices of the first and the last visible character. */
export interface TextRange {
  top: number
  bottom: number
}

export interface SessionUser {
  username: string
  displayName: string
  color: string
  /** The account, for its profile picture; absent on older servers. */
  accountId?: string
  /** Hash of the profile picture, see `avatarUrl`. */
  avatar?: string | null
}

/** The user of this connection. */
export interface SessionMe extends SessionUser {
  /** The instance id the server uses for this connection, which can differ from the one sent. */
  instanceId?: string
}

/** Whom a cursor belongs to, with the device so that two instances of a person can be told apart. */
export function instanceName(who: {
  displayName?: string
  username: string
  deviceName?: string
  agent?: AgentInfo
}): string {
  const name = who.displayName || who.username
  if (who.agent) return `${who.agent.name} (agent of ${name})`
  return who.deviceName ? `${name} · ${who.deviceName}` : name
}

export interface Peer extends SessionUser {
  clientId: string
  /** The Automerge actor of its edits; absent on older servers. */
  actorId?: string
  /** The client instance. Following and ghosts go by this: a reconnect has a new `clientId`. */
  instanceId: string
  deviceName?: string
  lastActiveAt?: string
  /** Resolved to indices of the local text. Empty when the peer's editor is not focused. */
  selections: TextSelection[]
  /** The text this connection is looking at; absent while its editor is not visible. */
  viewport?: TextRange
  /**
   * An AI agent or script with an app token of the account. It has a cursor and can be followed
   * once it has a focus (servers with `agent-focus`).
   */
  agent?: AgentInfo
}

/** The cursor of an instance that has left, which stays for a while. The server sets how long. */
export interface Ghost extends SessionUser {
  instanceId: string
  accountId: string
  deviceName?: string
  selections: TextSelection[]
  viewport?: TextRange
  agent?: AgentInfo
}

/** A range of text written by one user. Runs are sorted and do not overlap. */
export interface AuthorRun {
  from: number
  to: number
  /** The name to show: the person, and the agent when one wrote it ("Anna via Claude Code"). */
  username: string
  color: string
}

export interface SessionStatus {
  connection: ConnectionState
  readOnly: boolean
  /** True while local edits have not been confirmed by the server. */
  unsynced: boolean
  /** Human readable reason for `closed`, `offline` or a read-only state. */
  message?: string
  /**
   * Why a `closed` session will not connect again, where the server decided it: the page is gone,
   * its changes are too large, or the server does not take this connection.
   */
  failure?: 'deleted' | 'too-large' | 'refused'
  /** The copy in this browser cannot be read now: it may have edits the server does not have. */
  unreadable?: boolean
  /** What is typed here does not outlive this tab until the server has it. */
  onlyInTab?: boolean
  /** Counts the copies this session set aside ("Kept copies"); changes with every one. */
  keptVersion?: number
  /** Changes when a tab left text beside the copy of the page, or when such text is gone. */
  leftTexts?: number
  /**
   * The epoch of texts beside the copy that still come into the page; null when it may take none (it
   * is read-only, or its copy cannot be read, for example), undefined while that is not known.
   */
  takesIn?: string | null
}

export interface DocumentSession {
  readonly status: Readonly<Ref<SessionStatus>>
  /** Other users in this document (not including this connection). */
  readonly peers: Readonly<Ref<Peer[]>>
  /** Instances that have left this document a moment ago. Removed when they return or time out. */
  readonly ghosts: Readonly<Ref<Ghost[]>>
  /** Whether the server has told this connection who is here; false while disconnected. */
  readonly presenceKnown: Readonly<Ref<boolean>>
  /** Who wrote which part of the text. Empty when unknown. */
  readonly authorship: Readonly<Ref<AuthorRun[]>>
  /** The user of this connection, once known. */
  readonly me: Readonly<Ref<SessionMe | null>>
  /** Resolves when the first text is available. */
  readonly ready: Promise<void>

  /** The current text. */
  getText(): string
  /**
   * The revision of the text the server has too (its sorted heads joined by '.', like the
   * content API's ETag); null before the first sync.
   */
  sharedRevision(): string | null
  /**
   * Who inserts text here, for a file whose link goes into the page (`POST /reservations/`): the
   * page's id and this session's actor. Null before the first sync.
   */
  linkSource(): { documentId: string; actorId: string } | null
  /** Applies edits made in the local editor. */
  applyLocalChanges(changes: readonly TextChange[]): void
  /**
   * Where the cursor of an account was last in this document, also if it is offline; null if
   * unknown or not resolvable. Reactive: it changes with the presence snapshot.
   */
  lastPositionOf(accountId: string): number | null
  /** Publishes the local cursor and selections (empty when the editor is not focused). */
  setLocalSelections(selections: readonly TextSelection[]): void
  /** Publishes the text the user is looking at; null when the editor pane is not visible. */
  setLocalViewport(viewport: TextRange | null): void
  /** Publishes the color of this instance; null goes back to the one of the account. */
  setLocalColor(color: string | null): void
  /**
   * Subscribes to text changes made by others (or by a resync). `written` gives the text the
   * changes inserted, by writer, when it is known (live edits, not a resync or a catch-up). It
   * costs work with several writers, so it is a function: call it only when needed, and only
   * inside the listener. Returns an unsubscribe function.
   */
  onRemoteChanges(
    listener: (changes: readonly TextChange[], written: () => readonly WrittenRange[]) => void,
  ): () => void
  /** Closes the connection. Unsynced edits stay persisted by implementations that support it. */
  close(): void
  /** Resolves once the closed session wrote its stored copy and gave it up. */
  readonly released?: Promise<void>
}

/** Applies a list of sequential changes to a string. */
export function applyChanges(text: string, changes: readonly TextChange[]): string {
  let result = text
  for (const { from, to, insert } of changes) {
    result = result.slice(0, from) + insert + result.slice(to)
  }
  return result
}

/** How long the diff for a merge may compare the characters of changed lines. */
const MERGE_SECONDS = 2

/**
 * The changes turning `before` into `after`, as sequential TextChanges: only the parts that differ,
 * each on its own, so that a caret in text that stayed keeps its place, and one in a changed word
 * lands there, not at the start of everything between the first and the last difference. The
 * diff of the backend's `spliceDiff` (diff-match-patch with its semantic cleanup, so changes are
 * whole words where that reads better). Never splits a UTF-16 surrogate pair.
 */
export function diffText(before: string, after: string): TextChange[] {
  // on a huge text, a coarser diff rather than a long wait
  return diffWithin(0.5, before, after)
}

function diffWithin(seconds: number, before: string, after: string): TextChange[] {
  if (before === after) return []
  return changesOf(diffsWithin(seconds, before, after), before, after)
}

function diffsWithin(seconds: number, before: string, after: string): Diff[] {
  const dmp = new DiffMatchPatch()
  dmp.Diff_Timeout = seconds
  const diffs = dmp.diff_main(before, after)
  dmp.diff_cleanupSemantic(diffs)
  return diffs
}

/** The most words (and other characters) that `onlyInserts` compares. */
const MAX_INSERTED = 5000

const hasRemoved = (diffs: readonly Diff[]) => diffs.some(([op]) => op === DIFF_DELETE)

/**
 * The diff of two texts when all words of `before` are in `after`, in the same order: then text was
 * only added, and no word counts as removed. Null when that is not so, or too much was added.
 */
function onlyInserts(before: string, after: string): Diff[] | null {
  const tokens = (text: string) => text.match(/[\p{L}\p{Nd}\p{M}]+|[^\p{L}\p{Nd}\p{M}]/gu) ?? []
  const old = tokens(before)
  const now = tokens(after)
  if (now.length - old.length > MAX_INSERTED) return null
  let found = 0
  for (const token of now) if (token === old[found]) found++
  if (found < old.length) return null
  // one character for each different token
  const known = [...new Set(now)]
  if (known.length > 0xffff) return null
  const codes = new Map(known.map((token, i) => [token, String.fromCharCode(i)]))
  const encoded = (list: string[]) => list.map((token) => codes.get(token)!).join('')
  const dmp = new DiffMatchPatch()
  dmp.Diff_Timeout = 0
  const diffs = dmp.diff_main(encoded(old), encoded(now), false)
  if (hasRemoved(diffs)) return null
  return diffs.flatMap(([op, text], i): Diff[] => {
    const words = Array.from({ length: text.length }, (_, k) => known[text.charCodeAt(k)]).join('')
    // a space or a point between two inserts is one that was typed with them
    const isTyped =
      op === DIFF_EQUAL && i > 0 && i < diffs.length - 1 && /^[^\p{L}\p{Nd}\p{M}\n]+$/u.test(words)
    return isTyped
      ? [
          [DIFF_DELETE, words],
          [DIFF_INSERT, words],
        ]
      : [[op, words]]
  })
}

/**
 * Like `diffText`, for a merge, which has to tell the text that stayed from the text that changed:
 * a line that stayed is never part of a change, also when all around it is new. Only blank lines
 * between removed and new ones are compared together with those, as they may not be the same ones:
 * else a line next to them could count as removed and typed again. Takes as long as it needs for
 * the lines (seconds when no line of a huge page stayed). Changed lines are compared by characters,
 * each with the one in its place when there are as many as before; they count as changed as a whole
 * when that takes too long. When all words of a changed part, or of the whole text, are still there
 * in the same order, no word in it counts as removed (`onlyInserts`).
 */
export function diffForMerge(before: string, after: string): TextChange[] {
  if (before === after) return []
  const dmp = new DiffMatchPatch()
  dmp.Diff_Timeout = 0
  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(before, after)
  const lines = dmp.diff_main(chars1, chars2, false)
  dmp.diff_charsToLines_(lines, lineArray)
  const until = performance.now() + MERGE_SECONDS * 1000
  let diffs: Diff[] = []
  const compare = (removed: string, added: string) => {
    const seconds = (until - performance.now()) / 1000
    if (removed && added && seconds > 0) diffs = diffs.concat(diffsWithin(seconds, removed, added))
    else {
      if (removed) diffs.push([DIFF_DELETE, removed])
      if (added) diffs.push([DIFF_INSERT, added])
    }
  }
  let removed: string[] = []
  let added: string[] = []
  const compareLines = () => {
    const start = diffs.length
    if (removed.length === added.length) removed.forEach((line, i) => compare(line, added[i]!))
    else compare(removed.join(''), added.join(''))
    if (added.length > 0 && hasRemoved(diffs.slice(start))) {
      const inserts = onlyInserts(removed.join(''), added.join(''))
      if (inserts) diffs = [...diffs.slice(0, start), ...inserts]
    }
    removed = []
    added = []
  }
  /** Changes with nothing but blank lines between them. */
  let group: Diff[] = []
  const compareGroup = () => {
    const last = group.map(([op]) => op !== DIFF_EQUAL).lastIndexOf(true)
    const isMixed = [DIFF_DELETE, DIFF_INSERT].every((kind) => group.some(([op]) => op === kind))
    group.forEach(([op, text], i) => {
      if (op === DIFF_EQUAL && (!isMixed || i > last)) {
        compareLines()
        diffs.push([op, text])
        return
      }
      if (op !== DIFF_INSERT) removed = removed.concat(linesOf(text))
      if (op !== DIFF_DELETE) added = added.concat(linesOf(text))
    })
    compareLines()
    group = []
  }
  for (const diff of lines) {
    const [op, text] = diff
    if (op !== DIFF_EQUAL || (group.length > 0 && !text.trim())) group.push(diff)
    else {
      compareGroup()
      diffs.push(diff)
    }
  }
  compareGroup()
  // a wrong one of several equal lines may count as the one that stayed
  const inserts = hasRemoved(diffs) ? onlyInserts(before, after) : null
  return changesOf(inserts ?? diffs, before, after)
}

const linesOf = (text: string): string[] => text.split(/(?<=\n)/)

function changesOf(diffs: readonly Diff[], before: string, after: string): TextChange[] {
  // the parts that differ, by where they are in both texts
  const hunks: { fromA: number; toA: number; fromB: number; toB: number }[] = []
  let a = 0
  let b = 0
  for (const [op, text] of diffs) {
    if (op === DIFF_EQUAL) {
      a += text.length
      b += text.length
      continue
    }
    const last = hunks.at(-1)
    const hunk =
      last && last.toA === a && last.toB === b ? last : { fromA: a, toA: a, fromB: b, toB: b }
    if (hunk !== last) hunks.push(hunk)
    if (op === DIFF_DELETE) hunk.toA = a += text.length
    else hunk.toB = b += text.length
  }
  const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff
  // a pair split at an edge: the whole pair is in the part
  for (const h of hunks) {
    if (h.fromA > 0 && (isLow(before.charCodeAt(h.fromA)) || isLow(after.charCodeAt(h.fromB)))) {
      h.fromA--
      h.fromB--
    }
    if (isLow(before.charCodeAt(h.toA)) || isLow(after.charCodeAt(h.toB))) {
      h.toA++
      h.toB++
    }
  }
  // parts that grew into each other are one
  const merged: typeof hunks = []
  for (const h of hunks) {
    const last = merged.at(-1)
    if (last && h.fromA <= last.toA) {
      last.toA = Math.max(last.toA, h.toA)
      last.toB = Math.max(last.toB, h.toB)
    } else merged.push({ ...h })
  }
  // each relative to the text after the ones before
  const changes: TextChange[] = []
  let shift = 0
  for (const h of merged) {
    const from = h.fromA + shift
    changes.push({ from, to: from + h.toA - h.fromA, insert: after.slice(h.fromB, h.toB) })
    shift += h.toB - h.fromB - (h.toA - h.fromA)
  }
  return changes
}
