import { onBeforeUnmount, shallowReactive, watch } from 'vue'

import type { SyntaxSpan } from '@/editor/syntaxSpans'

/**
 * The syntax highlighting of the pages of search results, made one page at a time after the
 * results are on screen: typing never waits for it, and an excerpt shows plain text until its
 * page is done. The highlighter is loaded on first use (it brings the editor's parsers).
 */

/** The spans of `spans` within `from`..`to`, cut to it and moved to start at 0. */
export function spansIn(spans: SyntaxSpan[], from: number, to: number): SyntaxSpan[] {
  const result: SyntaxSpan[] = []
  for (const span of spans) {
    if (span.to <= from) continue
    if (span.from >= to) break
    result.push({
      from: Math.max(span.from, from) - from,
      to: Math.min(span.to, to) - from,
      classes: span.classes,
    })
  }
  return result
}

type Highlighter = typeof import('@/editor/syntaxSpans')

/** The pages last highlighted, by id; the oldest go first. */
const CACHE_SIZE = 100
const cache = new Map<string, { text: string; spans: SyntaxSpan[] | null }>()
let highlighter: Promise<Highlighter> | null = null

function remember(id: string, text: string, spans: SyntaxSpan[] | null): void {
  cache.delete(id)
  cache.set(id, { text, spans })
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
}

export function useSyntaxHighlights(pages: () => { id: string; text: string }[]): {
  spansOf: (id: string, text: string) => SyntaxSpan[] | null | undefined
} {
  // the pages done since the results changed, so that their excerpts render again
  const done = shallowReactive(new Map<string, SyntaxSpan[] | null>())
  let run = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  async function highlightAll(todo: { id: string; text: string }[]): Promise<void> {
    const mine = ++run
    clearTimeout(timer)
    if (todo.length === 0) return
    highlighter ??= import('@/editor/syntaxSpans')
    let syntaxSpans: Highlighter['syntaxSpans']
    try {
      ;({ syntaxSpans } = await highlighter)
    } catch (error) {
      // the excerpts stay plain text; the next results try again, which some browsers may only do after a reload
      highlighter = null
      console.warn('mkdocseditor: could not load the syntax highlighting', error)
      return
    }
    const next = (i: number) => {
      if (mine !== run || i >= todo.length) return
      const { id, text } = todo[i]!
      const spans = syntaxSpans(text)
      remember(id, text, spans)
      done.set(id, spans)
      // one page per task: a key pressed meanwhile is handled before the next page
      timer = setTimeout(() => next(i + 1), 0)
    }
    next(0)
  }

  watch(
    pages,
    (list) => {
      done.clear()
      void highlightAll(list.filter(({ id, text }) => cache.get(id)?.text !== text))
    },
    { immediate: true },
  )
  onBeforeUnmount(() => {
    run++
    clearTimeout(timer)
  })

  return {
    spansOf(id, text) {
      const fresh = done.get(id)
      if (fresh !== undefined) return fresh
      const cached = cache.get(id)
      return cached?.text === text ? cached.spans : undefined
    },
  }
}
