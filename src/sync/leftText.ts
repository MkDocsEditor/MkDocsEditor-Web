/**
 * Tells all tabs that the texts beside the stored copy of a page changed: a tab without the claim on
 * that copy keeps there what the server does not have (`storedCopy.ts`). When such a tab closes, the
 * one with the claim takes the text in, which would otherwise wait until it connects again. When a
 * text is gone, the others stop showing it under "Kept copies".
 */
const CHANNEL = 'mkdocseditor-left-text'

type Listener = (documentId: string) => void

const listeners = new Set<Listener>()
let channel: BroadcastChannel | null | undefined

function open(): BroadcastChannel | null {
  if (channel !== undefined) return channel
  channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL)
  channel?.addEventListener('message', (event: MessageEvent<unknown>) => tell(String(event.data)))
  return channel
}

const tell = (documentId: string) => listeners.forEach((listener) => listener(documentId))

export function announceTexts(documentId: string): void {
  // a channel does not hear itself, and another session of this tab can have the page
  tell(documentId)
  open()?.postMessage(documentId)
}

export function onTexts(listener: Listener): () => void {
  open()
  listeners.add(listener)
  return () => listeners.delete(listener)
}
