/**
 * How wide an inserted image is shown: `![alt](dest){ width="640" }` (attr_list), the rule of
 * docs/references.md, "Image size", that the Android app follows too.
 *
 * - Sizes to pick: small, medium (the default), large and the image's own size; any other width
 *   in px can be typed. Each device remembers the last choice (`imageWidth`).
 * - The width is only written when the image is wider, so a small one is never scaled up. When
 *   its width cannot be read, it is written anyway.
 */
export const IMAGE_SIZES = [
  { label: 'Small', width: 320 },
  { label: 'Medium', width: 640 },
  { label: 'Large', width: 960 },
  { label: 'Original', width: 0 },
] as const

export const DEFAULT_IMAGE_WIDTH = 640

/** How long to wait for an image to tell its width. */
const LOAD_TIMEOUT_MS = 5_000

/** The width of the image at `source` (an address or a file) in px, null if it cannot be read. */
export function naturalWidth(source: string | Blob): Promise<number | null> {
  if (typeof Image === 'undefined') return Promise.resolve(null)
  const url = typeof source === 'string' ? source : URL.createObjectURL(source)
  return new Promise<number | null>((resolve) => {
    const image = new Image()
    const done = (width: number | null) => {
      clearTimeout(timer)
      image.onload = image.onerror = null
      if (typeof source !== 'string') URL.revokeObjectURL(url)
      resolve(width)
    }
    const timer = setTimeout(() => done(null), LOAD_TIMEOUT_MS)
    image.onload = () => done(image.naturalWidth > 0 ? image.naturalWidth : null)
    image.onerror = () => done(null)
    image.src = url
  })
}

/**
 * The image Markdown `markdown` with the width `width` (0: its own size), when the image is
 * wider (`natural`, null if unknown). Not an image: as it is.
 */
export function withWidth(markdown: string, width: number, natural: number | null): string {
  if (!markdown.startsWith('![') || !(width > 0)) return markdown
  if (natural !== null && natural <= width) return markdown
  return `${markdown}{ width="${Math.round(width)}" }`
}

/** A typed width: a whole number of px, 0 for none (empty or not a number). */
export function parseWidth(text: string): number {
  const n = Number.parseInt(text.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : 0
}
