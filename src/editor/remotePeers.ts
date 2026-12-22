import { StateEffect, StateField } from '@codemirror/state'

import { instanceName } from '@/sync/session'
import type { Peer } from '@/sync/session'

/**
 * The peers whose cursors show, and their selections: what `remoteCursors` draws and
 * `cursorGlide` and `selectionGlide` move.
 */

/** Replaces the shown peers (their selections are indices of the current document). */
export const setPeers = StateEffect.define<readonly ShownPeer[]>()

/** Someone whose cursor shows. A ghost has left and is faint. */
export type ShownPeer = Pick<
  Peer,
  'username' | 'displayName' | 'color' | 'selections' | 'deviceName' | 'accountId' | 'avatar'
> & {
  ghost?: boolean
  /** The client instance: one that leaves stays the same cursor as its ghost. */
  instanceId?: string
}

export const GHOST_OPACITY = 0.4

/** A caret that went away, while it fades out (`cursorGlide`): styled the same, but no caret. */
export const GONE = 'cm-remote-gone'

/** `#rgb` or `#rrggbb` as `#rrggbb`, or null for anything else. */
export function fullHex(color: string): string | null {
  const hex = color.replace('#', '')
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((c) => c + c)
          .join('')
      : hex
  return /^[0-9a-f]{6}$/i.test(full) ? `#${full}` : null
}

/** Selection colour: the user colour with transparency. Accepts #rgb and #rrggbb. */
export function withAlpha(color: string, alpha: number): string {
  const full = fullHex(color)
  if (!full) return color
  const a = Math.round(alpha * 255)
    .toString(16)
    .padStart(2, '0')
  return `${full}${a}`
}

/**
 * Which cursor of whom: a caret and its selection share it, so that both can glide. By instance,
 * so that someone who leaves stays the same cursor as a ghost (it only fades).
 */
export function peerKey(peer: ShownPeer, index: number): string {
  return `${index} ${peer.instanceId ?? instanceName(peer)}`
}

/** A selection of a peer, drawn behind the text (it can then glide). Empty for a bare caret. */
export interface RemoteSelection {
  key: string
  from: number
  to: number
  /** Where the caret is: `from` or `to`. Its move decides whether the selection glides. */
  head: number
  /** The fill: the peer's colour, see-through. */
  color: string
}

export function peerSelections(
  peers: readonly ShownPeer[],
  docLength: number,
): readonly RemoteSelection[] {
  const clamp = (n: number) => Math.max(0, Math.min(docLength, n))
  return peers.flatMap((peer) =>
    peer.selections.map((selection, index) => {
      const anchor = clamp(selection.anchor)
      const head = clamp(selection.head)
      return {
        key: peerKey(peer, index),
        from: Math.min(anchor, head),
        to: Math.max(anchor, head),
        head,
        color: withAlpha(peer.color, peer.ghost ? 0.25 * GHOST_OPACITY : 0.25),
      }
    }),
  )
}

/** The selections of the peers, moved along with edits like the carets. */
export const remoteSelections = StateField.define<readonly RemoteSelection[]>({
  create: () => [],
  update(selections, tr) {
    let next = selections
    if (!tr.changes.empty)
      next = next.map((s) => {
        const from = tr.changes.mapPos(s.from, 1)
        const to = Math.max(from, tr.changes.mapPos(s.to, -1))
        // the caret stays at its end of the selection
        return { ...s, from, to, head: s.head === s.to ? to : from }
      })
    for (const effect of tr.effects) {
      if (effect.is(setPeers)) next = peerSelections(effect.value, tr.state.doc.length)
    }
    return next
  },
})
