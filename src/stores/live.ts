import { defineStore } from 'pinia'
import { ref, shallowRef } from 'vue'

import { useApi } from '@/api'
import type { MovedItem } from '@/api'
import { connectEvents } from '@/sync/events'
import type { EventsConnection, OnlineUser } from '@/sync/events'
import { followMoves, rescueStoredCopies } from '@/sync/moves'
import type { SocketLike } from '@/sync/socket'
import { forgetViews, moveView } from '@/sync/viewMemory'

import { useTreeStore } from './tree'

/** Live updates from the server: tree changes and who has which page open. */
export const useLiveStore = defineStore('live', () => {
  const online = shallowRef<Map<string, OnlineUser[]>>(new Map())
  /** The connection worked and is gone; the tree may be out of date until it is back. */
  const connectionLost = ref(false)
  /** Access requests that wait for an admin. */
  const pendingAccessRequests = ref(0)
  /**
   * Go up when pins or the feed may have changed: on their events, and after every connect,
   * because events are lost while disconnected.
   */
  const pinsVersion = ref(0)
  const feedVersion = ref(0)
  /** Goes up when the audiences of folders in the feed may have changed. */
  const feedAudiencesVersion = ref(0)
  /** Goes up when the search history may have changed, like `pinsVersion`. */
  const searchHistoryVersion = ref(0)
  /**
   * Goes up when the files registered for upload may have changed (`GET /reservations/`): on
   * `reservations-changed`, after a tree change (a file is done) and after every connect.
   */
  const reservationsVersion = ref(0)
  let connection: EventsConnection | null = null
  let reloadRunning = false
  let reloadAgain = false
  const moveListeners = new Set<(moves: MovedItem[]) => void>()

  /** Registers a listener for moved items (to update the route); returns the unregister. */
  function onItemsMoved(listener: (moves: MovedItem[]) => void): () => void {
    moveListeners.add(listener)
    return () => moveListeners.delete(listener)
  }

  function itemsMoved(moves: MovedItem[]): void {
    for (const move of moves) if (move.type === 'document') moveView(move.oldId, move.newId)
    void followMoves(moves)
    for (const listener of moveListeners) listener(moves)
  }

  /** Reloads the tree; changes arriving during a reload trigger one more. */
  async function reloadTree(): Promise<void> {
    if (reloadRunning) {
      reloadAgain = true
      return
    }
    reloadRunning = true
    try {
      const tree = useTreeStore()
      do {
        reloadAgain = false
        await tree.load().catch(() => undefined)
      } while (reloadAgain)
      if (tree.root) {
        void rescueStoredCopies((id) => tree.get(id) !== undefined)
        // deleted documents; a move this client missed loses the view of its document
        forgetViews((id) => tree.get(id) !== undefined)
      }
    } finally {
      reloadRunning = false
    }
  }

  function start(
    options: { createSocket?: (url: string) => SocketLike; onUnauthorized?: () => void } = {},
  ): void {
    if (connection) return
    const api = useApi()
    connection = connectEvents({
      wsTicket: () => api.wsTicket(),
      wsUrl: (path) => api.wsUrl(path),
      createSocket: options.createSocket,
      clientName: `MkDocsEditor-Web/${import.meta.env.VITE_APP_VERSION ?? 'dev'}`,
      onTreeChanged: () => {
        reservationsVersion.value++
        void reloadTree()
      },
      onPinsChanged: () => pinsVersion.value++,
      onFeedChanged: () => feedVersion.value++,
      onFeedAudiencesChanged: () => {
        feedAudiencesVersion.value++
        feedVersion.value++
      },
      onSearchHistoryChanged: () => searchHistoryVersion.value++,
      onReservationsChanged: () => reservationsVersion.value++,
      onItemsMoved: itemsMoved,
      onOnline: (documents) => (online.value = documents),
      onAccessRequests: (pending) => (pendingAccessRequests.value = pending),
      onConnectionChanged: (connected) => {
        connectionLost.value = !connected
        if (!connected) return
        pinsVersion.value++
        feedVersion.value++
        searchHistoryVersion.value++
        feedAudiencesVersion.value++
        reservationsVersion.value++
      },
      onUnauthorized: options.onUnauthorized,
    })
  }

  function stop(): void {
    connection?.close()
    connection = null
    online.value = new Map()
    connectionLost.value = false
    pendingAccessRequests.value = 0
  }

  function usersOf(documentId: string): OnlineUser[] {
    return online.value.get(documentId) ?? []
  }

  return {
    online,
    connectionLost,
    pendingAccessRequests,
    pinsVersion,
    feedVersion,
    searchHistoryVersion,
    feedAudiencesVersion,
    reservationsVersion,
    start,
    stop,
    usersOf,
    reloadTree,
    onItemsMoved,
  }
})
