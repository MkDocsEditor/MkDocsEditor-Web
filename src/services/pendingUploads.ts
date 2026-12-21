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
    case 'invalid':
      // a bug of this app: the message names the field the server refused
      return message ? `the server refused its ${message}` : 'the server refused it as malformed'
    case 'empty':
      return 'the file is empty'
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

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/** Text that fits a line of the placeholder, with an ellipsis. */
function fit(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * A picture for a file that cannot show yet (a 3D model not on the server yet): a dashed box
 * with its name and `text` ("Uploading 40 %"), as a `data:` URL.
 */
export function placeholderUrl(name: string, text: string): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="96" viewBox="0 0 360 96">' +
    '<rect x="1" y="1" width="358" height="94" rx="6" fill="#f5f5f5" stroke="#9e9e9e" ' +
    'stroke-width="2" stroke-dasharray="6 4"/>' +
    '<text x="16" y="40" font-family="sans-serif" font-size="15" font-weight="bold" fill="#424242">' +
    `${escapeXml(fit(name, 40))}</text>` +
    '<text x="16" y="66" font-family="sans-serif" font-size="13" fill="#616161">' +
    `${escapeXml(fit(text, 48))}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
