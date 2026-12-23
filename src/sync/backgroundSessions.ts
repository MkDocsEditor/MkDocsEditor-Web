/**
 * The sessions in the background (`unsentPages.ts`), by page: whoever opens a page ends the one of
 * that page first, because it holds the stored copy.
 */
const running = new Map<string, () => Promise<void>>()

/** Registers a session; `end` closes it and resolves once it gave up the copy. */
export function backgroundStarted(id: string, end: () => Promise<void>): () => void {
  running.set(id, end)
  return () => {
    if (running.get(id) === end) running.delete(id)
  }
}

export function endBackground(id: string): Promise<void> {
  return running.get(id)?.() ?? Promise.resolve()
}
