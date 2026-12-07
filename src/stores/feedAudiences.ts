import { defineStore } from 'pinia'
import { computed, reactive, ref, shallowRef, watch } from 'vue'

import { useApi, useAuthApi } from '@/api'
import type { ActivityPerson, DocumentModel, FeedAudiences, SectionModel } from '@/api'
import { ancestorsOf } from '@/services/treeIndex'

import { useAuthStore } from './auth'
import { useLiveStore } from './live'
import { useNotifyStore } from './notify'
import { useTreeStore } from './tree'

/** The setting of a folder or page: everyone, or these accounts; none is nobody. */
export type Audience = 'everyone' | string[]

/** `Everyone` and `Nobody` inside a sentence; names stay as they are. */
export function lowerCased(description: string): string {
  return description === 'Everyone' || description === 'Nobody'
    ? description.toLowerCase()
    : description
}

/** How long a change may take before it counts as failed. */
const REQUEST_TIMEOUT_MS = 15_000
const UNKNOWN = Symbol('unknown')

/** Whether two own settings are the same, accounts in any order; undefined is none. */
function sameSetting(a: Audience | undefined, b: Audience | undefined): boolean {
  if (a === undefined || b === undefined || a === 'everyone' || b === 'everyone') return a === b
  return a.length === b.length && a.every((id) => b.includes(id))
}

/** What can have an audience: a folder, and a page (`feed-audience-documents`). */
export type AudienceItem = SectionModel | DocumentModel

/** Whom the changes of a folder or page show to in the feed, and where that is set. */
export interface ResolvedAudience {
  audience: Audience
  /** The item with the setting: this one, a folder above it, or null when none has one. */
  from: AudienceItem | null
}

/**
 * The audiences of folders and pages in "What's going on" (`feed-audience`): a folder can show its
 * changes to some accounts only, or to nobody; what is in it inherits that, and a page can have its
 * own (`feed-audience-documents`). The item's own setting wins, then the nearest folder. This is
 * not access control: the pages stay readable and searchable. Loaded on first use, again when they
 * changed.
 */
export const useFeedAudiencesStore = defineStore('feedAudiences', () => {
  const data = shallowRef<FeedAudiences | null>(null)
  /**
   * Items whose loaded setting may not be the server's: a request failed (it may still have been
   * applied, e.g. after a timeout) or its answer was dropped for a newer one. Until a load.
   */
  const uncertain = new Set<string>()
  /** How many loads were shown: a flush trusts its confirmed values only until the next. */
  let loadsApplied = 0
  /** Null until the first load; false on a server without `feed-audience`. */
  const available = ref<boolean | null>(null)
  /** Whether pages can have their own setting (`feed-audience-documents`). */
  const pagesAvailable = ref(false)
  /** The folder or page whose audience is open from its menu. */
  const editing = ref<AudienceItem | null>(null)
  let wanted = false
  let generation = 0

  const auth = useAuthStore()
  const tree = useTreeStore()
  const canChange = computed(
    () => available.value === true && (auth.role === 'admin' || auth.role === 'editor'),
  )
  /** Whether this account can change the audience of an item. */
  function canChangeItem(item: AudienceItem): boolean {
    return canChange.value && (item.type === 'section' || pagesAvailable.value)
  }
  const accounts = computed<ActivityPerson[]>(() => data.value?.accounts ?? [])
  /** The settings by folder and page id. */
  const settings = computed(() => {
    const map = new Map<string, Audience>()
    for (const a of data.value?.audiences ?? []) {
      map.set(a.sectionId, a.everyone ? 'everyone' : a.accountIds)
    }
    if (pagesAvailable.value) {
      for (const a of data.value?.documents ?? []) {
        map.set(a.documentId, a.everyone ? 'everyone' : a.accountIds)
      }
    }
    return map
  })

  async function loadFeatures(): Promise<void> {
    try {
      const info = await useAuthApi().serverInfo()
      pagesAvailable.value = info.features?.includes('feed-audience-documents') === true
    } catch {
      // pages show what their folders say until the next sign-in
    }
  }

  async function load(): Promise<void> {
    if (!wanted) void loadFeatures()
    wanted = true
    const mine = ++generation
    // what was in doubt when it started is known again once its answer is used
    const doubts = [...uncertain]
    try {
      const next = await useApi().getFeedAudiences()
      if (mine !== generation) return
      // without authentication everyone is the same user, and nothing is hidden
      available.value = next !== null && !auth.anonymous
      data.value = next
      loadsApplied++
      for (const id of doubts) uncertain.delete(id)
    } catch {
      // the tree shows no markers until the next load
    }
  }

  /** Starts loading, once. */
  function ensureLoaded(): void {
    if (!wanted) void load()
  }

  const live = useLiveStore()
  // also for another account: a kiosk acts for one user after another, with other roles
  watch([() => live.feedAudiencesVersion, () => tree.root, () => auth.user?.id], () => {
    if (wanted && available.value !== false) void load()
  })

  /** The setting of the folder or page itself; undefined when it has none. */
  function ownSetting(id: string): Audience | undefined {
    return settings.value.get(id)
  }

  /** The setting that applies to an item: its own, or that of the nearest folder above. */
  function resolve(item: AudienceItem): ResolvedAudience {
    const chain: AudienceItem[] = [...ancestorsOf(tree.index, item.id), item]
    for (const it of chain.reverse()) {
      const audience = settings.value.get(it.id)
      if (audience) return { audience, from: it }
    }
    return { audience: 'everyone', from: null }
  }

  /** What an item gets without its own setting: that of its folder. */
  function inherited(item: AudienceItem): ResolvedAudience {
    const parent = tree.parentOf(item.id)
    return parent ? resolve(parent) : { audience: 'everyone', from: null }
  }

  /** Whether the changes of an item are shown to some accounts only, by its own or an inherited setting. */
  function isRestricted(item: AudienceItem): boolean {
    return available.value === true && resolve(item).audience !== 'everyone'
  }

  /** The accounts of an audience this account knows; readers get none. */
  function peopleOf(audience: Audience): ActivityPerson[] {
    if (audience === 'everyone') return []
    return audience.flatMap((id) => accounts.value.filter((a) => a.accountId === id))
  }

  /**
   * Whom an audience shows the changes to, in words: `Everyone`, `Nobody`, `Anna, Ben`, for
   * readers (who get no account list) `2 accounts`, with a disabled account `Anna and 1 other
   * account`.
   */
  function describe(audience: Audience): string {
    if (audience === 'everyone') return 'Everyone'
    if (audience.length === 0) return 'Nobody'
    const names = peopleOf(audience).map((a) => a.displayName)
    // readers get no accounts; disabled accounts stay in an audience, but are not offered
    const others = audience.length - names.length
    const count = (n: number) => (n === 1 ? '1 account' : `${n} accounts`)
    if (names.length === 0) return count(others)
    if (others === 0) return names.join(', ')
    return `${names.join(', ')} and ${others === 1 ? '1 other account' : `${others} other accounts`}`
  }

  /** Whether an item shows a mark: it has a setting of its own (also everyone), or inherits one. */
  function isMarked(item: AudienceItem): boolean {
    return available.value === true && (isRestricted(item) || ownSetting(item.id) !== undefined)
  }

  /**
   * The tooltip of a marked item (see isMarked): `Activity shown to Anna, Ben (from Rezepte)`;
   * undefined for one that shows its changes to everyone without a setting of its own.
   */
  function hint(item: AudienceItem): string | undefined {
    if (!isMarked(item)) return undefined
    const { audience, from } = resolve(item)
    const where = from && from.id !== item.id ? ` (from ${from.name})` : ''
    return `Activity shown to ${lowerCased(describe(audience))}${where}`
  }

  /**
   * The choices tapped but not confirmed yet, by item: the newest only. Kept here and not in the
   * popover, so that closing it while a request runs still sends what was tapped after it.
   */
  const queued = reactive(new Map<string, Audience | null>())
  const sending = new Set<string>()

  /** The own setting of an item as the person chose it last: queued, or what the server has. */
  function chosenSetting(id: string): Audience | undefined {
    return queued.has(id) ? (queued.get(id) ?? undefined) : ownSetting(id)
  }

  /**
   * Chooses the audience of an item (null: inherit again) and sends it; one request per item at
   * a time, then the newest choice tapped meanwhile. A failure shows the server's state again,
   * unless a newer choice waits, and reloads it: a timed-out request may still have been applied.
   */
  function choose(item: AudienceItem, audience: Audience | null): void {
    queued.set(item.id, audience)
    if (!sending.has(item.id)) void flush(item)
  }

  async function flush(item: AudienceItem): Promise<void> {
    sending.add(item.id)
    // what the server has, as far as known: loaded, then what its answers confirmed
    let known: Audience | undefined | typeof UNKNOWN = uncertain.has(item.id)
      ? UNKNOWN
      : ownSetting(item.id)
    let reload = false
    let loadsSeen = loadsApplied
    try {
      while (queued.has(item.id)) {
        const next = queued.get(item.id)!
        // a load shown meanwhile may say otherwise than the answers so far: ask the server
        if (loadsApplied !== loadsSeen) {
          known = UNKNOWN
          loadsSeen = loadsApplied
        }
        const target = next ?? undefined
        // what the server is known to have needs no request
        const result =
          known !== UNKNOWN && sameSetting(target, known) ? 'known' : await set(item, next)
        if (result === 'failed') {
          known = UNKNOWN
          uncertain.add(item.id)
          reload = true
        } else if (result !== 'known') {
          known = target
        }
        if (result === 'dropped') {
          uncertain.add(item.id)
          reload = true
        }
        if (queued.get(item.id) !== next) continue // a newer choice waits: send that one
        queued.delete(item.id)
      }
    } finally {
      sending.delete(item.id)
    }
    if (reload) void load()
  }

  /**
   * Sets the audience of an item; null removes its own setting, so it inherits again. `applied`
   * when its answer is shown, `dropped` when a newer request or load came first (the change is
   * made, but not shown), `failed` otherwise: then it may or may not have been made.
   */
  async function set(
    item: AudienceItem,
    audience: Audience | null,
  ): Promise<'applied' | 'dropped' | 'failed'> {
    const mine = ++generation
    const api = useApi()
    // a request that never ends would hold back the item's next choices
    const init = { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
    try {
      const answer =
        item.type === 'section'
          ? audience === null
            ? await api.removeFeedAudience(item.id, init)
            : await api.setFeedAudience(item.id, audience, init)
          : audience === null
            ? await api.removeDocumentFeedAudience(item.id, init)
            : await api.setDocumentFeedAudience(item.id, audience, init)
      if (mine !== generation) return 'dropped'
      data.value = answer
      return 'applied'
    } catch (e) {
      useNotifyStore().error(e, 'Could not change whom the activity is shown to')
      return 'failed'
    }
  }

  /** After a sign-out: the next account loads them anew. */
  function reset(): void {
    generation++
    queued.clear()
    uncertain.clear()
    wanted = false
    data.value = null
    available.value = null
    pagesAvailable.value = false
    editing.value = null
  }

  return {
    available,
    pagesAvailable,
    accounts,
    canChange,
    canChangeItem,
    editing,
    load,
    ensureLoaded,
    ownSetting,
    resolve,
    inherited,
    isRestricted,
    isMarked,
    peopleOf,
    hint,
    describe,
    set,
    choose,
    chosenSetting,
    open: (item: AudienceItem) => void (editing.value = item),
    reset,
  }
})
