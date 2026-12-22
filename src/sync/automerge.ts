import * as Automerge from '@automerge/automerge/slim'

let ready: Promise<typeof Automerge> | null = null

/**
 * Loads the Automerge WebAssembly module on first use. The module is bundled as base64 in a
 * separate chunk, so pages without an open document do not download it.
 */
export function loadAutomerge(): Promise<typeof Automerge> {
  ready ??= import('@automerge/automerge/automerge.wasm.base64')
    .then(({ automergeWasmBase64 }) => Automerge.initializeBase64Wasm(automergeWasmBase64))
    .then(() => Automerge)
    .catch((error: unknown) => {
      ready = null
      throw error
    })
  return ready
}

/**
 * Fetches the chunk of the module without starting it: `loadAutomerge` then works without a
 * connection.
 */
export async function preloadAutomerge(): Promise<void> {
  await import('@automerge/automerge/automerge.wasm.base64')
}

export type { Automerge }

export type AutomergeApi = typeof Automerge

export interface DocContent {
  content: string
}
export type AmDoc = Automerge.Doc<DocContent>

/**
 * Whether Automerge refused changes because the document has others of the same actor under the
 * same numbers: the two can never be merged.
 */
export function isDuplicateSeq(error: unknown): boolean {
  return error instanceof Error && error.message.includes('duplicate seq')
}

/**
 * Who typed a part of the text of a stored copy, as far as the server may not have it: the actors
 * with a character there from a change it did not confirm. The actor of the copy counts for all it
 * typed: the server can have that without the copy knowing.
 */
export function unsentAuthors(
  A: AutomergeApi,
  doc: AmDoc,
  copy: { actorId: string; serverHeads: readonly string[] },
): (from: number, to: number) => Set<string> {
  const heads = [...copy.serverHeads]
  // without heads, the changes of others cannot be told apart
  const known = heads.length > 0 && A.hasHeads(doc, heads)
  const unsent = known ? A.getChangesMetaSince(doc, heads) : []
  return (from, to) => {
    const authors = new Set<string>()
    for (let i = from; i < to; i++) {
      // the operation that inserted the character
      const [counter, actor] = A.getCursor(doc, ['content'], i).split('@') as [string, string]
      const op = Number(counter)
      if (actor === copy.actorId || unsent.some((c) => c.actor === actor && c.startOp <= op))
        authors.add(actor)
    }
    return authors
  }
}

export function sameHeads(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((h) => b.includes(h))
}
