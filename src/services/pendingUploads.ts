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
    case 'page-rejected':
      return 'the page it belongs to was refused'
    case 'lost':
      return 'the file is not in this browser any more'
    default:
      return message || reason || 'refused by the server'
  }
}

/** Who uploads a file of another browser: "Anna (Pixel 8)", "you (Firefox on Linux)". */
export function uploaderName(pending: PendingResource, me?: string): string {
  const uploader = pending.uploader
  if (!uploader) return 'you'
  const name = me && uploader.accountId === me ? 'you' : uploader.displayName
  return uploader.device ? `${name} (${uploader.device})` : name
}

/**
 * Where a file that is not on the server yet stands, in a few words: "Not on the server yet",
 * "Waiting to upload", "Uploading 40 %", "Failed: file too large". `sent` is the progress of an
 * upload under way. A file of another browser: "Waiting for upload from Anna (Pixel 8)", with
 * its progress, or "Upload from Anna failed: file too large"; `me` is the signed-in account.
 */
export function pendingLabel(
  pending: PendingResource,
  size: number,
  sent?: number,
  me?: string,
): string {
  const percent = (done: number) => (size > 0 ? Math.min(99, Math.floor((100 * done) / size)) : 0)
  if (pending.uploader) {
    if (pending.state === 'rejected') {
      const name = me && pending.uploader.accountId === me ? 'you' : pending.uploader.displayName
      return `Upload from ${name} failed: ${rejectionText(pending.reason, pending.message)}`
    }
    const received = pending.received ?? 0
    const waiting = `Waiting for upload from ${uploaderName(pending, me)}`
    return received > 0 ? `${waiting}, ${percent(received)} %` : waiting
  }
  if (pending.replaces) {
    // a new version: the server still has the one before
    switch (pending.state) {
      case 'staged':
        return 'New version not on the server yet'
      case 'registered':
        return 'New version waiting to upload'
      case 'uploading':
        return `New version uploading ${percent(sent ?? pending.received ?? 0)} %`
      case 'rejected':
        return `New version failed: ${rejectionText(pending.reason, pending.message)}`
    }
  }
  switch (pending.state) {
    case 'staged':
      return 'Not on the server yet'
    case 'registered':
      return 'Waiting to upload'
    case 'uploading':
      return `Uploading ${percent(sent ?? pending.received ?? 0)} %`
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
 * A picture for a file that cannot show yet (`docs/offline-resources.md` of the backend, section
 * 11): an image another browser still has to upload, or a 3D model not on the server yet. A dashed
 * box with its name and `text` ("Waiting for upload from Anna (Pixel 8)", "Uploading 40 %"), as a
 * `data:` URL. The preview and the print show it in place of the image.
 */
export function placeholderUrl(name: string, text: string): string {
  const [first, second] = wrap(text, 48)
  const line = (y: number, content: string) =>
    `<text x="16" y="${y}" font-family="sans-serif" font-size="13" fill="#616161">` +
    `${escapeXml(content)}</text>`
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="96" viewBox="0 0 360 96">' +
    '<rect x="1" y="1" width="358" height="94" rx="6" fill="#f5f5f5" stroke="#9e9e9e" ' +
    'stroke-width="2" stroke-dasharray="6 4"/>' +
    '<text x="16" y="34" font-family="sans-serif" font-size="15" font-weight="bold" fill="#424242">' +
    `${escapeXml(fit(name, 40))}</text>` +
    line(58, first) +
    (second ? line(78, second) : '') +
    '</svg>'
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

/** `text` on at most two lines of `max` characters, broken between words where it can. */
function wrap(text: string, max: number): [string, string] {
  if (text.length <= max) return [text, '']
  const cut = text.lastIndexOf(' ', max)
  const at = cut > max / 2 ? cut : max
  return [text.slice(0, at), fit(text.slice(at).trim(), max)]
}
