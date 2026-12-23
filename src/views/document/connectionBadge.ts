import {
  mdiCloudAlertOutline,
  mdiCloudCheckOutline,
  mdiCloudOffOutline,
  mdiCloudSyncOutline,
  mdiLockOutline,
} from '@mdi/js'

import type { SessionStatus } from '@/sync'

export interface ConnectionBadge {
  icon: string
  color: string
  text: string
}

const UNREADABLE: ConnectionBadge = {
  icon: mdiCloudAlertOutline,
  color: 'warning',
  text: 'Stored changes not readable',
}

/** How the state of the session looks in the title bar. */
export function connectionBadge(status: SessionStatus | undefined): ConnectionBadge | null {
  if (!status) return null
  switch (status.connection) {
    case 'online':
      if (status.unsynced) return { icon: mdiCloudSyncOutline, color: 'info', text: 'Saving …' }
      // "Saved" would be wrong for the edits in that copy
      return status.unreadable
        ? UNREADABLE
        : { icon: mdiCloudCheckOutline, color: 'success', text: 'Saved' }
    case 'connecting':
      if (status.unreadable) return UNREADABLE
      return { icon: mdiCloudSyncOutline, color: 'info', text: 'Connecting …' }
    case 'offline':
      return {
        icon: mdiCloudOffOutline,
        color: 'warning',
        text: !status.unsynced
          ? 'Offline'
          : status.onlyInTab
            ? 'Offline – changes only in this tab'
            : 'Offline – changes stay here',
      }
    case 'local':
      return {
        icon: mdiCloudOffOutline,
        color: 'warning',
        // a tab that only reads the page of another one does not hold its text
        text:
          status.onlyInTab && !status.readOnly
            ? 'Not on the server yet – only in this tab'
            : 'Not on the server yet',
      }
    case 'snapshot':
      return { icon: mdiLockOutline, color: 'default', text: 'Read only' }
    case 'closed':
      return { icon: mdiCloudOffOutline, color: 'error', text: 'Disconnected' }
  }
  return null
}
