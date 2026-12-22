/**
 * Tells the other tabs that a page was closed with text the server does not have: a tab without the
 * claim on the page's stored copy keeps it beside that copy (`storedCopy.ts`). The tab that has the
 * claim takes it in, which would otherwise wait until it connects again.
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

export function announceLeftText(documentId: string): void {
  // a channel does not hear itself, and another session of this tab can have the page
  tell(documentId)
  open()?.postMessage(documentId)
}

export function onLeftText(listener: Listener): () => void {
  open()
  listeners.add(listener)
  return () => listeners.delete(listener)
}
