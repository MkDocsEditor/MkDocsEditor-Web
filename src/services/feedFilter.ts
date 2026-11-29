import type { FeedAuthor, FeedFilter, FeedKind } from '@/api'

/** Who the changes on the dashboard are by: everybody, this account, or the others. */
export type FeedWho = 'all' | 'me' | 'others'
/** The kinds the dashboard can show: a deleted page leads nowhere. */
export type DashboardKind = Exclude<FeedKind, 'deleted'>
export const DASHBOARD_KINDS: readonly { kind: DashboardKind; label: string }[] = [
  { kind: 'created', label: 'Created' },
  { kind: 'moved', label: 'Moved or renamed' },
  { kind: 'edited', label: 'Edited' },
]

/** The filter chips of the dashboard, saved on this device. */
export interface DashboardFeedChoice {
  who: FeedWho
  /**
   * With `me` or `others`: also the changes on disk and by the server. Everybody's changes
   * always include them.
   */
  external: boolean
  kinds: DashboardKind[]
}

export const DEFAULT_DASHBOARD_CHOICE: DashboardFeedChoice = {
  who: 'all',
  external: false,
  kinds: ['created', 'moved', 'edited'],
}

/** A choice as stored, made whole: storage may hold an older or broken one. */
export function cleanChoice(stored: Partial<DashboardFeedChoice> | null | undefined) {
  const who: FeedWho = stored?.who === 'me' || stored?.who === 'others' ? stored.who : 'all'
  const known = DASHBOARD_KINDS.map((k) => k.kind)
  const kinds = Array.isArray(stored?.kinds)
    ? known.filter((kind) => stored.kinds!.includes(kind))
    : [...known]
  return {
    who,
    external: stored?.external === true,
    kinds: kinds.length > 0 ? kinds : [...known],
  } satisfies DashboardFeedChoice
}

/**
 * The dashboard leads back into pages: only pages (no folders) that are still there, created,
 * moved or edited, by whom the chips say.
 */
export function dashboardFilter(stored: Partial<DashboardFeedChoice>): FeedFilter {
  const choice = cleanChoice(stored)
  const authors: FeedAuthor[] = []
  if (choice.who !== 'all') {
    authors.push(choice.who)
    if (choice.external) authors.push('external')
  }
  return { exists: true, itemType: 'document', kinds: choice.kinds, authors }
}
