import type { AuthorHighlightMode } from '@/editor/authorship'

import { local, readJson } from '@/services/storage'

import type { SidebarChoice } from './sidebar'
import type { DashboardFeedChoice } from '@/services/feedFilter'
import { DEFAULT_DASHBOARD_CHOICE } from '@/services/feedFilter'

import { useStored } from './useStored'

/**
 * Settings of this browser, shown under Settings. One ref each for the whole app, so that a
 * change on the settings page reaches every place that uses it at once.
 */

export type StartPage = 'dashboard' | 'files'
export type ThemeChoice = 'system' | 'light' | 'dark'

/** What `/` shows: "What's going on" (the default) or the files of the top folder. */
export const startPage = useStored<StartPage>('mkdocseditor.startPage', 'dashboard')

/** Light, dark, or like the system. */
export const themeChoice = useStored<ThemeChoice>('mkdocseditor.theme', 'system')

/** Files (resources) in the navigation tree; can be hidden in large wikis. */
export const showFilesInTree = useStored('mkdocseditor.treeShowFiles', true)

/** Who wrote what, in the editor. */
export const authorHighlight = useStored<AuthorHighlightMode>(
  'mkdocseditor.authorHighlight',
  'marker',
)

/** Text that others (people and AI agents) write fades in, in the editor. */
export const fadeIn = useStored('mkdocseditor.fadeIn', true)

/** Line numbers next to the text, on wide screens (phones never have room for them). */
export const lineNumbers = useStored('mkdocseditor.lineNumbers', true)

/** In split view, scrolling one pane scrolls the other along. Off, both move on their own. */
export const syncScroll = useStored('mkdocseditor.syncScroll', true)

/** The navigation tree on the left: open on wide windows unless the user closes it. */
export const treeSidebar = useStored<SidebarChoice>('mkdocseditor.sidebar.tree', 'auto')

/** The width of the navigation tree on wide windows, in px; the user drags its edge. */
export const TREE_WIDTH = { min: 220, default: 300, max: 600 }
export const treeWidth = useStored('mkdocseditor.treeWidth', TREE_WIDTH.default)

/** The files of a page on the right: closed unless the user opens it. */
export const filesSidebar = useStored<SidebarChoice>(
  'mkdocseditor.sidebar.files',
  // until 2026-11 only an open panel on wide windows was remembered, as `true`
  readJson<boolean>(local(), 'mkdocseditor.filesPanel') === true ? 'open' : 'auto',
)

/** Lets the sidebars follow the width of the window again. */
export function resetSidebars(): void {
  treeSidebar.value = 'auto'
  filesSidebar.value = 'auto'
}

/** The filter chips of the changes on the dashboard (`dashboardFilter`). */
export const dashboardFeed = useStored<Partial<DashboardFeedChoice>>(
  'mkdocseditor.dashboardFeed',
  DEFAULT_DASHBOARD_CHOICE,
)

/** The width inserted images get, in px (`imageSize`); 0 for their own size. */
export const imageWidth = useStored('mkdocseditor.imageWidth', 640)
