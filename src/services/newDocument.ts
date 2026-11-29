/**
 * A page the user just created: the server gives it front matter with its title and an empty
 * line (`---\ntitle: Name\n---\n\n`), and the editor puts the cursor at its end, where the text
 * of the page begins. Pages opened in any other way keep their own place.
 */

const created = new Set<string>()

/** Marks the page `id` as just created, for the next time it opens. */
export function markCreated(id: string): void {
  created.add(id)
}

/** Whether the page `id` was just created; only the first time it is asked. */
export function takeCreated(id: string): boolean {
  return created.delete(id)
}

/** Text that is only the front matter the server gives a new page: a title, then an empty line. */
export function isNewPageText(text: string): boolean {
  return /^---\ntitle: [^\n]*\n---\n\n$/.test(text)
}
