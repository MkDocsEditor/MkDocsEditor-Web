import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'

import { createDocumentSession } from '@/sync'
import type { DocumentSession } from '@/sync'
import { instanceName } from '@/sync/session'
import { useTreeStore } from '@/stores/tree'

export interface OnlineInstance {
  instanceId: string
  name: string
  /** The name of the person, for the avatar. */
  initials: string
  color: string
  accountId?: string
  avatar?: string | null
  /** The name of the app token when this is an AI agent: shown with a robot. */
  agent?: string
  /** An agent can be followed once it has a focus (servers with `agent-focus`). */
  followable: boolean
}

/**
 * The live session of the page `id` points at: a new one for every page, closed when leaving. A
 * new page that gets another id before the server has it is the exception: the session follows by
 * itself and only the route changes.
 */
export function useDocumentSession(id: () => string, onRenamed: (newId: string) => void) {
  const session = shallowRef<DocumentSession | null>(null)
  const text = ref('')
  const ready = ref(false)

  /** Set while the route follows a new id of the page: the session already moved to it. */
  let renamedTo: string | null = null

  watch(
    id,
    (current) => {
      // only for the change of the route right after it: when the user went to another page
      // instead, the new id later opens like any other
      const followed = renamedTo
      renamedTo = null
      if (current === followed) return
      session.value?.close()
      const next = createDocumentSession(current, {
        onRenamed: (newId) => {
          // a session that is closed already must not take the route, or the next page, along
          if (session.value !== next) return
          if (newId !== id()) renamedTo = newId
          onRenamed(newId)
        },
      })
      session.value = next
      ready.value = false
      text.value = next.getText()
      next.ready
        .then(() => {
          if (session.value === next) {
            text.value = next.getText()
            ready.value = true
          }
        })
        .catch(() => {
          // status.message is shown
        })
    },
    { immediate: true },
  )
  onBeforeUnmount(() => session.value?.close())

  const status = computed(() => session.value?.status.value)
  // a page in sync with the server is an answer from it, for "Synced …" on the folder pages
  const tree = useTreeStore()
  watch(
    () => status.value?.connection === 'online' && !status.value.unsynced,
    (synced) => {
      if (synced) tree.markAnswered()
    },
    { immediate: true },
  )
  const peers = computed(() => session.value?.peers.value ?? [])
  const ghosts = computed(() => session.value?.ghosts.value ?? [])
  const presenceKnown = computed(() => session.value?.presenceKnown.value ?? false)
  /** Who is here: every client instance by itself, those of one person next to each other. */
  const onlineUsers = computed(() => {
    const seen = new Map<string, OnlineInstance>()
    for (const peer of peers.value) {
      if (!seen.has(peer.instanceId))
        seen.set(peer.instanceId, {
          instanceId: peer.instanceId,
          name: instanceName(peer),
          initials: peer.displayName || peer.username,
          color: peer.color,
          accountId: peer.accountId,
          avatar: peer.avatar,
          ...(peer.agent ? { agent: peer.agent.name } : {}),
          followable: !peer.agent || !!peer.agent.focus,
        })
    }
    return [...seen.values()].sort(
      (a, b) => a.name.localeCompare(b.name) || a.instanceId.localeCompare(b.instanceId),
    )
  })

  return { session, text, ready, status, peers, ghosts, presenceKnown, onlineUsers }
}
