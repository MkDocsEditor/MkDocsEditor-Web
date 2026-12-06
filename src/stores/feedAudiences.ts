import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'

import { useApi } from '@/api'
import type { ActivityPerson, FeedAudiences, SectionModel } from '@/api'
import { ancestorsOf } from '@/services/treeIndex'

import { useAuthStore } from './auth'
import { useLiveStore } from './live'
import { useNotifyStore } from './notify'
import { useTreeStore } from './tree'

/** The setting of a folder: everyone, or these accounts (at least one). */
export type Audience = 'everyone' | string[]

/** Whom the changes of a folder show to in the feed, and where that is set. */
export interface ResolvedAudience {
  audience: Audience
  /** The folder with the setting: this one, one above it, or null when none has one. */
  from: SectionModel | null
}

/**
 * The audiences of folders in "What's going on" (`feed-audience`): a folder can show its changes
 * only to some accounts, its subfolders inherit that, the nearest setting wins. This is not access
 * control: the pages stay readable and searchable. Loaded on first use, again when they changed.
 */
export const useFeedAudiencesStore = defineStore('feedAudiences', () => {
  const data = shallowRef<FeedAudiences | null>(null)
  /** Null until the first load; false on a server without `feed-audience`. */
  const available = ref<boolean | null>(null)
  /** The folder whose audience is being changed in the dialog. */
  const editing = ref<SectionModel | null>(null)
  let wanted = false
  let generation = 0

  const auth = useAuthStore()
  const tree = useTreeStore()
  const canChange = computed(
    () => available.value === true && (auth.role === 'admin' || auth.role === 'editor'),
  )
  const accounts = computed<ActivityPerson[]>(() => data.value?.accounts ?? [])
  /** The settings by folder id. */
  const settings = computed(
    () =>
      new Map<string, Audience>(
        data.value?.audiences.map((a) => [a.sectionId, a.everyone ? 'everyone' : a.accountIds]) ??
          [],
      ),
  )

  async function load(): Promise<void> {
    wanted = true
    const mine = ++generation
    try {
      const next = await useApi().getFeedAudiences()
      if (mine !== generation) return
      // without authentication everyone is the same user, and nothing is hidden
      available.value = next !== null && !auth.anonymous
      data.value = next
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

  /** The setting of the folder itself; undefined when it has none. */
  function ownSetting(sectionId: string): Audience | undefined {
    return settings.value.get(sectionId)
  }

  /** The setting that applies to a folder: its own, or that of the nearest folder above. */
  function resolve(section: SectionModel): ResolvedAudience {
    const chain = [...ancestorsOf(tree.index, section.id), section]
    for (const folder of chain.reverse()) {
      const audience = settings.value.get(folder.id)
      if (audience) return { audience, from: folder }
    }
    return { audience: 'everyone', from: null }
  }

  /** Whether the changes of a folder are shown to some accounts only, by its own or an inherited setting. */
  function isRestricted(section: SectionModel): boolean {
    return resolve(section).audience !== 'everyone'
  }

  /**
   * Whom an audience shows the changes to, in words: `everyone`, `only Anna, Ben`, for readers
   * (who get no account list) `only 2 accounts`, with a disabled account `only Anna and 1 other
   * account`.
   */
  function describe(audience: Audience): string {
    if (audience === 'everyone') return 'everyone'
    const names = audience.flatMap((id) => {
      const name = accounts.value.find((a) => a.accountId === id)?.displayName
      return name === undefined ? [] : [name]
    })
    // readers get no accounts; disabled accounts stay in an audience, but are not offered
    const others = audience.length - names.length
    const count = (n: number) => (n === 1 ? '1 account' : `${n} accounts`)
    if (names.length === 0) return `only ${count(others)}`
    if (others === 0) return `only ${names.join(', ')}`
    return `only ${names.join(', ')} and ${others === 1 ? '1 other account' : `${others} other accounts`}`
  }

  /**
   * The hint for a folder whose changes What's going on shows to some accounts only, by its own
   * or an inherited setting; undefined when it shows them to everyone (or the server hides none).
   */
  function hint(section: SectionModel): string | undefined {
    if (!available.value) return undefined
    const { audience } = resolve(section)
    return audience === 'everyone'
      ? undefined
      : `Changes shown in What’s going on: ${describe(audience)}`
  }

  /** Sets the audience of a folder; null removes its own setting, so it inherits again. */
  async function set(section: SectionModel, audience: Audience | null): Promise<boolean> {
    const mine = ++generation
    try {
      const answer =
        audience === null
          ? await useApi().removeFeedAudience(section.id)
          : await useApi().setFeedAudience(section.id, audience)
      if (mine === generation) data.value = answer
    } catch (e) {
      useNotifyStore().error(e, 'Could not change who sees the changes of the folder')
      return false
    }
    return true
  }

  /** After a sign-out: the next account loads them anew. */
  function reset(): void {
    generation++
    wanted = false
    data.value = null
    available.value = null
    editing.value = null
  }

  return {
    available,
    accounts,
    canChange,
    editing,
    load,
    ensureLoaded,
    ownSetting,
    resolve,
    isRestricted,
    hint,
    describe,
    set,
    open: (section: SectionModel) => void (editing.value = section),
    reset,
  }
})
