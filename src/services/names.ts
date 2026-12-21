/** Validation of section, document and resource names (they become file and folder names). */
const FORBIDDEN = /[/\\:*?"<>|]/

export function validateName(name: string): true | string {
  const trimmed = name.trim()
  if (trimmed === '') return 'Please enter a name.'
  if (trimmed === '.' || trimmed === '..') return 'This name is not allowed.'
  if (trimmed.startsWith('.')) return 'The name must not start with a dot.'
  if (FORBIDDEN.test(trimmed)) return 'These characters are not allowed: / \\ : * ? " < > |'
  // the server refuses them: YAML readers end a page title at a line separator, or not
  if (/[\p{Cc}\u2028\u2029]/u.test(trimmed))
    return 'The name must not contain line breaks or control characters.'
  return true
}

/** Document names are shown and sent without the `.md` extension. */
export function stripMarkdownExtension(name: string): string {
  return name.trim().replace(/\.md$/i, '')
}

/** Up to two initials for an avatar: "Anna Müller" gives "AM". */
export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((p) => [...p][0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

/** "1 page", "3 pages" */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** The first five names, and how many more: `"A", "B", "C", "D", "E" and 2 more`. */
export function listNames(names: readonly string[], quote = (name: string) => `"${name}"`): string {
  const shown = names.slice(0, 5).map(quote)
  const more = names.length - shown.length
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ')
}

/** What the items are called in sentences. */
export const ITEM_LABELS = { section: 'folder', document: 'page', resource: 'file' } as const
