import { useApi } from '@/api'
import { serverFeatures } from '@/services/serverFeatures'

import { loadAutomerge } from './automerge'
import { createAutomergeSession } from './automergeSession'
import { localCopies } from './localCopies'
import { endBackground } from './backgroundSessions'
import { completeRenew, formerCopy, headsUsable, noteStored, pagePath } from './localPages'
import { SENT, pageQueue } from './pageQueue'
import { announceTexts, onTexts } from './leftText'
import { pageActorAdded, pageActorChanged, uploadGate } from './uploads'
import type { DocumentSession } from './session'

export interface SessionOptions {
  /** The server renamed the document (or a folder above it); the session follows by itself. */
  onRenamed?: (newDocumentId: string) => void
  /** A session without a view, which ends when the page is opened (`backgroundSessions.ts`). */
  background?: boolean
}

/**
 * Creates the live session for a document: Automerge over the backend's document websocket
 * (protocol v1, see docs/sync-protocol.md in MkDocsEditor-Backend), with an offline copy per
 * account in IndexedDB.
 */
/** The sessions open in this tab, with the id they were opened under. */
const openSessions = new Map<DocumentSession, string>()

/**
 * Whether the pages open in this tab have edits the server does not have yet, by document id. They
 * know it better than their stored copy, which is written a moment later.
 */
export function openSessionsUnsynced(): Map<string, boolean> {
  const result = new Map<string, boolean>()
  for (const [session, openedAs] of openSessions) {
    const id = session.linkSource()?.documentId ?? openedAs
    const { unsynced, unreadable } = session.status.value
    // edits in a copy that cannot be read are not on the server either
    result.set(id, unsynced || unreadable === true)
  }
  return result
}

export function createDocumentSession(
  documentId: string,
  options: SessionOptions = {},
): DocumentSession {
  const session = createAutomergeSession({
    documentId,
    automerge: loadAutomerge(),
    api: useApi(),
    ...localCopies(),
    onRenamed: options.onRenamed,
    clientName: `MkDocsEditor-Web/${import.meta.env.VITE_APP_VERSION ?? 'dev'}`,
    features: serverFeatures(),
    startAfter: options.background ? undefined : endBackground(documentId),
    beforeConnect: () => uploadGate(),
    localPages: {
      record: (id) => pageQueue().get(id),
      formerCopy: (record) => formerCopy(record),
      onChange: (listener) => pageQueue().onChange(listener),
      completeRenew,
      saved: (id, durable) => {
        pageQueue().copySaved()
        noteStored(id, durable).catch((error: unknown) => {
          console.warn('mkdocseditor: could not note where a new page is stored', error)
        })
      },
      applied: async (id) => {
        await pageQueue().patch(id, { applied: true, unsent: true })
      },
      synced: async (id) => {
        await pageQueue().patch(id, (r) => (r.unsent ? SENT : null))
      },
      headsUsable,
    },
    pathOf: pagePath,
    leftText: { announce: announceTexts, onAnnounced: onTexts },
    onActorAdded: (id) => {
      pageActorAdded(id).catch((error: unknown) => {
        console.warn('mkdocseditor: could not register the files of a page again', error)
      })
    },
    onActorChanged: (page) => {
      pageActorChanged(page).catch((error: unknown) => {
        console.warn('mkdocseditor: could not register the items a page links to again', error)
      })
    },
  })
  openSessions.set(session, documentId)
  const close = session.close.bind(session)
  return Object.assign(session, {
    close() {
      openSessions.delete(session)
      close()
    },
  })
}

export type * from './session'
