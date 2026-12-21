import type { LocalItem } from '@/api'

/** Why the server refused a page or folder of this browser, in a few words. */
const REASONS: Record<string, string> = {
  'page-deleted': 'Deleted on the server since it was created',
  'too-long': 'Too long for the server',
  lost: 'Not in this browser any more',
  'invalid-document': 'The server cannot take this page',
  'foreign-actor': 'Written in another account',
  'not-allowed': 'You may not create it',
}

/**
 * Where a page or folder of this browser stands that the server does not have yet: "Not on the
 * server yet", or why the server refused it.
 */
export function localLabel(local: LocalItem): string {
  if (local.state !== 'rejected') return 'Not on the server yet'
  const reason = (local.reason && REASONS[local.reason]) ?? local.message ?? local.reason
  return reason ? `Failed: ${reason}` : 'Failed'
}
