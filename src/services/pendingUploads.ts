import type { PendingResource } from '@/api'

/** Why the server refused a file, for sentences ("Failed: file too large"). */
export function rejectionText(reason: string | undefined, message?: string): string {
  switch (reason) {
    case 'too-large':
      return 'file too large'
    case 'quota':
      return 'too many files waiting to upload'
    case 'invalid-name':
      return 'the name is not allowed'
    case 'blocked':
      return 'the folder is not allowed'
    case 'page-deleted':
      return 'no page uses it any more'
    case 'parent-is-file':
      return 'a folder of its path is a file now'
    case 'foreign-actor':
      return 'the page was edited under another account'
    case 'foreign-reservation':
      return 'its upload belongs to another account'
    case 'changed':
      return 'another file was uploaded under its name'
    case 'hash-mismatch':
      return 'the file arrived damaged'
    default:
      return message || reason || 'refused by the server'
  }
}

/**
 * Where a file that is not on the server yet stands, in a few words: "Not on the server yet",
 * "Waiting to upload", "Uploading 40 %", "Failed: file too large". `sent` is the progress of an
 * upload under way.
 */
export function pendingLabel(pending: PendingResource, size: number, sent?: number): string {
  switch (pending.state) {
    case 'staged':
      return 'Not on the server yet'
    case 'registered':
      return 'Waiting to upload'
    case 'uploading': {
      const done = sent ?? pending.received ?? 0
      const percent = size > 0 ? Math.min(99, Math.floor((100 * done) / size)) : 0
      return `Uploading ${percent} %`
    }
    case 'rejected':
      return `Failed: ${rejectionText(pending.reason, pending.message)}`
  }
}
