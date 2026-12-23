<script setup lang="ts">
import {
  mdiDotsVertical,
  mdiEyeOutline,
  mdiFileDocumentEditOutline,
  mdiHistory,
  mdiImageSearchOutline,
  mdiPaperclip,
  mdiPrinterOutline,
  mdiQrcode,
  mdiRobotOutline,
  mdiShareVariant,
  mdiTune,
  mdiViewSplitVertical,
} from '@mdi/js'
import type { EditorView } from '@codemirror/view'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDisplay } from 'vuetify'

import { useApi } from '@/api'
import type { QrKey, ResourceModel } from '@/api'
import ChangesBanner from '@/components/changes/ChangesBanner.vue'
import KeptCopiesBanner from '@/components/changes/KeptCopiesBanner.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import HistoryDialog from '@/components/history/HistoryDialog.vue'
import LinkPickerDialog from '@/components/pickers/LinkPickerDialog.vue'
import ResourcePickerDialog from '@/components/pickers/ResourcePickerDialog.vue'
import UserAvatar from '@/components/common/UserAvatar.vue'
import BacklinksList from '@/components/references/BacklinksList.vue'
import ResourcesPanel from '@/components/resources/ResourcesPanel.vue'
import ItemActionItems from '@/components/tree/ItemActionItems.vue'
import ItemBreadcrumbs from '@/components/tree/ItemBreadcrumbs.vue'
import FeedAudienceIndicator from '@/components/tree/FeedAudienceIndicator.vue'
import ShowInTreeItem from '@/components/tree/ShowInTreeItem.vue'
import PageQrDialog from '@/components/qr/PageQrDialog.vue'
import ViewPanel from '@/editor/ViewPanel.vue'
import FormatToolbar from '@/editor/FormatToolbar.vue'
import { flashLines } from '@/editor/flashLines'
import { isMac, shortcutLabel } from '@/editor/formatting'
import MarkdownEditor from '@/editor/MarkdownEditor.vue'
import { NO_REVEAL_PLACES, withRevealHeads } from '@/editor/revealHeads'
import type { RevealPlaces } from '@/editor/revealHeads'
import { placeRanges, textHash } from '@/markdown/changeRanges'
import type { ChangeRange, ChangeTarget } from '@/markdown/changeRanges'
import { sectionOf } from '@/markdown/headings'
import { withQrKeys } from '@/markdown/qrKeys'
import { pageTitle } from '@/markdown/pageTitle'
import { findReferences } from '@/markdown/references'
import type { TextReference } from '@/markdown/references'
import MarkdownPreview from '@/markdown/MarkdownPreview.vue'
import '@/markdown/printColors.css'
import { lineRange } from '@/markdown/sourceLines'
import type { ScrollAnchor } from '@/markdown/sourceLines'
import { pageForAgent } from '@/services/agentSnippets'
import { isImage, resourceKind } from '@/services/icons'
import { copyText } from '@/services/clipboard'
import { listNames } from '@/services/names'
import { joinLink } from '@/services/join'
import { linkDestination } from '@/services/linkPath'
import { isNewPageText, takeCreated } from '@/services/newDocument'
import {
  authorHighlight,
  fadeIn,
  formatTables,
  filesSidebar,
  imageWidth,
  lineNumbers,
  syncScroll,
} from '@/composables/preferences'
import { useSidebar } from '@/composables/sidebar'
import { useDebounced } from '@/composables/useDebounced'
import { useStored } from '@/composables/useStored'
import { instanceColor, instanceId } from '@/sync/instance'
import { markdownFor } from '@/services/upload'
import { naturalWidth, withWidth } from '@/services/imageSize'
import { useAuthStore } from '@/stores/auth'
import { useLocalPagesStore } from '@/stores/localPages'
import { useNotifyStore } from '@/stores/notify'
import { usePageMetaStore } from '@/stores/pageMeta'
import { useQrStore } from '@/stores/qr'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import type { LinkSource } from '@/stores/uploads'

import { connectionBadge } from './document/connectionBadge'
import { useChangesSinceVisit } from './document/useChangesSinceVisit'
import { useDocumentSession } from './document/useDocumentSession'
import { useEditorInsertion } from './document/useEditorInsertion'
import { useFollow } from './document/useFollow'
import { useJoinJump } from './document/useJoinJump'
import { useViewMemory } from './document/useViewMemory'
import { useSearchText } from './document/useSearchText'

const props = defineProps<{ id: string }>()

const tree = useTreeStore()
const uploads = useUploadsStore()
const notify = useNotifyStore()
const router = useRouter()
const { mobile } = useDisplay()

const page = computed(() => tree.document(props.id))
/** A page of this browser the server does not have yet: no versions, links or authors there. */
const local = computed(() => page.value?.local !== undefined)
const ancestors = computed(() => tree.ancestors(props.id))
const parent = computed(() => tree.parentOf(props.id))
const parentId = computed(() => parent.value?.id)

type Mode = 'edit' | 'split' | 'preview'
const storedMode = useStored<Mode | null>('mkdocseditor.documentMode', null)
/** Following someone needs the editor, without changing the stored choice. */
const editorWanted = ref(false)
const mode = computed<Mode>({
  get: () => {
    const m = storedMode.value ?? (mobile.value ? 'preview' : 'split')
    if (editorWanted.value && m === 'preview') return mobile.value ? 'edit' : 'split'
    return mobile.value && m === 'split' ? 'edit' : m
  },
  set: (m) => {
    editorWanted.value = false
    storedMode.value = m
  },
})

/** Leaves the preview-only mode, for actions that need the editor on screen. */
function showEditor(): void {
  if (mode.value === 'preview') mode.value = mobile.value ? 'edit' : 'split'
}

/** The files panel: closed unless the user opens it, then open on any width. */
const { open: filesOpen, dismiss: closeFilesOnPhone } = useSidebar(filesSidebar, mobile, false)
// another page in the same view: the overlay of the last one goes, as Vuetify's own drawers do
watch(() => props.id, closeFilesOnPhone)
const historyOpen = ref(false)

// QR codes of the page: in its front matter, changed through the editor like typing
const qr = useQrStore()
void qr.checkAvailable()
const qrOpen = ref(false)
/** A key to put on the page, from a sticker without a page (`?qr=key`). */
const qrSuggested = ref<string | undefined>()

function openQr(suggested?: string): void {
  qrSuggested.value = suggested
  qrOpen.value = true
}

/** Writes `keys` into the front matter as one edit of the changed part. */
function setQrKeys(keys: QrKey[]): void {
  const view = editorView()
  if (!view) return
  const before = view.state.doc.toString()
  const after = withQrKeys(before, keys)
  let start = 0
  while (start < before.length && before[start] === after[start]) start++
  let end = 0
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++
  view.dispatch({
    changes: {
      from: start,
      to: before.length - end,
      insert: after.slice(start, after.length - end),
    },
  })
}

const { session, text, ready, status, peers, ghosts, presenceKnown, onlineUsers } =
  useDocumentSession(
    () => props.id,
    (newId) => {
      void tree.load().catch(() => undefined)
      void router.replace({ name: 'document', params: { id: newId } })
    },
  )
// a page of this browser that got a new id without this session: it was created again after its
// session ended, or another tab gave it the id
const localPages = useLocalPagesStore()
watch(
  () => localPages.currentId(props.id),
  (id) => {
    if (id !== props.id) void router.replace({ name: 'document', params: { id } })
  },
  { immediate: true },
)
useSearchText(() => props.id, text, ready)
const seen = useChangesSinceVisit(() => props.id, session, ready)
const sinceVisit = seen.changes

// The name of the page as MkDocs shows it, as it is typed; from the tree until the text is there.
const pageMeta = usePageMetaStore()
const typed = useDebounced(() => (ready.value ? { id: props.id, text: text.value } : null), 300)
const title = computed(() => {
  if (!page.value) return ''
  if (typed.value?.id !== props.id) return pageMeta.title(page.value)
  return pageTitle(typed.value.text, tree.path(props.id) || `${page.value.name}.md`)
})
const connection = computed(() => connectionBadge(status.value))

/** Where the editor is while it drives in split mode; the preview shows the same place. */
const editorAnchor = ref<ScrollAnchor | undefined>()

/**
 * Split mode scrolls both panes together. Only the pane the user last touched drives, so the
 * scroll it causes on the other side does not come back.
 */
type Pane = 'editor' | 'preview'
const scrollDriver = ref<Pane>('editor')

// Off, neither pane drives the other; on again, the preview goes to where the editor is.
watch(syncScroll, (on) => {
  if (!on) {
    editorAnchor.value = undefined
    return
  }
  scrollDriver.value = 'editor'
  editorAnchor.value = editor.value?.currentAnchor() ?? undefined
})

// a place from before the preview drove would pull it back once the editor drives again
watch(scrollDriver, (driver) => {
  if (driver === 'preview') editorAnchor.value = undefined
})

function onEditorAnchor(anchor: ScrollAnchor): void {
  memory.onEditorAnchor(anchor)
  if (syncScroll.value && scrollDriver.value === 'editor') editorAnchor.value = anchor
}

function onPreviewAnchor(anchor: ScrollAnchor): void {
  memory.onPreviewAnchor(anchor)
  if (syncScroll.value && mode.value === 'split' && scrollDriver.value === 'preview')
    editor.value?.scrollToAnchor(anchor)
}

/** While only the preview shows, its lines are what followers of this user see. */
function onPreviewLines(lines: { first: number; last: number } | null): void {
  if (mode.value !== 'preview' || !session.value) return
  session.value.setLocalViewport(lines && lineRange(text.value, lines.first, lines.last))
}
const editor = ref<InstanceType<typeof MarkdownEditor> | null>(null)
const editorView = () => editor.value?.getView() ?? null
const preview = ref<InstanceType<typeof MarkdownPreview> | null>(null)

// where the page was left on this device; links, following and join links place it instead
/** The editor once it is there: `editor` is set a moment before it has made its view. */
const mountedView = shallowRef<EditorView | null>(null)
const panes = ref<HTMLElement | null>(null)
const memory = useViewMemory({
  id: () => props.id,
  view: () => mountedView.value,
  text: () => text.value,
  ready: () => ready.value,
  editorShown: () => mode.value !== 'preview',
  previewShown: () => mode.value !== 'edit',
  previewFollows: () => mode.value === 'split' && syncScroll.value,
  scrollEditor: (anchor) => editor.value?.scrollToAnchor(anchor),
  scrollPreview: (anchor) => preview.value?.scrollToAnchor(anchor),
  panes: () => panes.value,
})
const { selectedText, replaceSelection, insertSnippets, reveal, revealLine, revealEnd } =
  useEditorInsertion(editorView, () => text.value, showEditor)

/** Who inserts links to new files here, for their registration; null before the first sync. */
function linkSource(): LinkSource | null {
  const source = session.value?.linkSource()
  return source ? { ...source, path: tree.path(props.id) || `${page.value?.name}.md` } : null
}

/** Pasted or dropped files go into the folder of the page. */
const uploading = ref(0)
async function upload(files: File[]): Promise<string[]> {
  const folder = parentId.value
  if (!folder) return []
  uploading.value++
  try {
    const created = await uploads.stage(folder, files, linkSource())
    // images get the width last chosen in the picker, if they are wider
    const width = imageWidth.value
    return await Promise.all(
      created.map(async (r, i) => {
        const markdown = markdownFor(r.name, isImage(r.name))
        if (!isImage(r.name) || width <= 0) return markdown
        return withWidth(markdown, width, await naturalWidth(files[i]!))
      }),
    )
  } catch (error) {
    notify.error(error, 'Upload failed')
    throw error
  } finally {
    uploading.value--
  }
}

/** The link and image pickers replace the toolbar buttons and Ctrl+K / Ctrl+Shift+K. */
const linkOpen = ref(false)
const resourceOpen = ref(false)
const pickerSelection = ref('')

function openLinkPicker(): void {
  pickerSelection.value = selectedText()
  linkOpen.value = true
}

function openResourcePicker(): void {
  pickerSelection.value = selectedText()
  resourceOpen.value = true
  closeFilesOnPhone()
}

const toolbarOverride = { link: openLinkPicker, image: openResourcePicker }
const shortcutOverride = {
  link: () => (openLinkPicker(), true),
  image: () => (openResourcePicker(), true),
}

function insertFromPicker(snippets: string[]): void {
  if (snippets.length === 1) replaceSelection(snippets[0]!)
  else insertSnippets(snippets)
}

/** Markdown for a resource, relative to this page. */
function markdownOf(resource: ResourceModel): string {
  const destination = linkDestination(tree.path(props.id), tree.linkTarget(resource))
  return markdownFor(resource.name, resourceKind(resource) === 'image', destination)
}

function insertResource(resource: ResourceModel): void {
  insertSnippets([markdownOf(resource)])
  closeFilesOnPhone()
}

async function uploadAndInsert(files: File[]): Promise<void> {
  try {
    insertSnippets(await upload(files))
  } catch {
    // upload() reports it
  }
}

function revealReference(reference: TextReference): void {
  reveal(reference)
  closeFilesOnPhone()
}

/**
 * `?line=12` (from "linked from" lists): select that line once the text is there. The line is
 * one of the server's text, and the stored copy the page is ready with can be older: wait for
 * the server's text, unless the page is offline.
 */
const route = useRoute()
watch(
  () => [ready.value && status.value?.connection !== 'connecting', route.query.line] as const,
  ([isReady, line]) => {
    const number = Number(line)
    if (!isReady || !Number.isInteger(number) || number < 1) return
    memory.cancel()
    showEditor()
    void router.replace({ query: { ...route.query, line: undefined } })
    revealLine(number)
  },
  // after the id watcher below, so a new page's line waits for that page's text
  { flush: 'post' },
)

/**
 * A page the user just created: the cursor goes to the end of its front matter, where its text
 * begins. Only while the text is still the server's front matter; other pages keep their place.
 */
watch(
  () => [ready.value && status.value?.connection !== 'connecting', props.id] as const,
  ([isReady, id]) => {
    if (!isReady || !takeCreated(id) || !isNewPageText(text.value)) return
    memory.cancel()
    showEditor()
    revealEnd()
  },
  { flush: 'post', immediate: true },
)

/**
 * From the feed, in the mode the page is in, highlighted for a moment; like `?line`, after the
 * server's text:
 * - `?change={"hash","ranges"}`: the lines an edit changed (`placeRanges`), scrolled to the first.
 * - `?section=Zutaten&section=…`: the section of the first of these headings the page has (from
 *   servers without changed lines). Without a match, the page stays at the top.
 */
let changeTimer: ReturnType<typeof setTimeout> | undefined
onBeforeUnmount(() => clearTimeout(changeTimer))

/** Who wrote which lines and when, for the editor's gutter (phones have no hover). */
function loadBlame() {
  return useApi().getBlame(props.id)
}

/** From the history: the lines of a change, like a feed entry's (`?change=`). */
function showHistoryRange(range: ChangeRange): void {
  void router.replace({ query: { ...route.query, change: JSON.stringify({ ranges: [range] }) } })
}

type ChangeQuery = { ranges: ChangeRange[]; hash?: string } | { sections: string[] }

/** What the query asks to show; undefined without (or with a broken) one. */
function changeQuery(change: unknown, section: unknown): ChangeQuery | undefined {
  if (typeof change === 'string') {
    try {
      const parsed = JSON.parse(change) as { ranges?: unknown; hash?: unknown }
      if (Array.isArray(parsed.ranges))
        return {
          ranges: parsed.ranges as ChangeRange[],
          hash: typeof parsed.hash === 'string' ? parsed.hash : undefined,
        }
    } catch {
      // a broken link opens the page at the top
    }
    return undefined
  }
  if (section === undefined || section === null) return undefined
  const names = (Array.isArray(section) ? section : [section]).filter((n): n is string => !!n)
  return { sections: names }
}

async function targetsOf(query: ChangeQuery): Promise<ChangeTarget[]> {
  if ('sections' in query) {
    const section = sectionOf(text.value, query.sections)
    return section ? [section] : []
  }
  // the hash is over the text as Automerge has it (the editor turns CRLF into LF)
  const exact = session.value?.getText() ?? text.value
  const matches = query.hash !== undefined && (await textHash(exact)) === query.hash
  return placeRanges(exact, query.ranges, matches)
}

async function showChange(query: ChangeQuery, attempt = 0): Promise<void> {
  const view = editorView()
  const editorShown = mode.value !== 'preview'
  // the panes come a moment after the text is ready
  if ((editorShown && (!view || view.state.doc.length < text.value.length)) || !preview.value) {
    // up to 10 s: on a slow device or connection the panes take a while
    if (attempt < 200) changeTimer = setTimeout(() => void showChange(query, attempt + 1), 50)
    return
  }
  const targets = await targetsOf(query)
  if (targets.length === 0) return
  if (editorShown) flashLines(view!, targets)
  if (mode.value !== 'edit') preview.value?.flashLines(targets)
}

watch(
  () =>
    [
      ready.value && status.value?.connection !== 'connecting',
      route.query.change,
      route.query.section,
    ] as const,
  ([isReady, change, section]) => {
    if (!isReady || (change === undefined && section === undefined)) return
    memory.cancel()
    void router.replace({ query: { ...route.query, change: undefined, section: undefined } })
    clearTimeout(changeTimer)
    const query = changeQuery(change, section)
    if (query) void showChange(query)
  },
  { flush: 'post' },
)

// `?qr=key` (from a sticker without a page): the QR codes of the page, with the key to add
watch(
  () => [ready.value && status.value?.connection !== 'connecting', route.query.qr] as const,
  ([isReady, key]) => {
    if (!isReady || typeof key !== 'string') return
    void router.replace({ query: { ...route.query, qr: undefined } })
    openQr(key)
  },
  { flush: 'post' },
)

const auth = useAuthStore()
/** Where the editor types out live changes of agents: their cursors are there meanwhile. */
const revealPlaces = shallowRef<RevealPlaces>(NO_REVEAL_PLACES)
const follow = useFollow({
  view: editorView,
  peers: () => withRevealHeads(peers.value, revealPlaces.value),
  ghosts: () => ghosts.value,
  presenceKnown: () => presenceKnown.value,
  onEnded: (name) => notify.push(`${name} has left, no longer following.`),
})
const { following, paused: followPaused } = follow

function startFollowing(instanceId: string): void {
  memory.cancel()
  editorWanted.value = true
  // the editor scrolls along with the one followed, and the preview with it
  scrollDriver.value = 'editor'
  follow.start(instanceId)
}

function followLabel(user: { name: string; instanceId: string }): string {
  return following.value?.instanceId === user.instanceId
    ? `Stop following ${user.name}`
    : `Follow ${user.name}`
}

/** Everybody listed can be followed, this user too: it is then another tab or device of theirs. */
function toggleFollowing(instanceId: string): void {
  if (following.value?.instanceId === instanceId) follow.stop()
  else startFollowing(instanceId)
}

watch(instanceColor, (color) => session.value?.setLocalColor(color))

// nobody to follow on another page, and the rendered page cannot show where someone is
watch(session, () => follow.stop())
watch(mode, (current) => {
  if (current === 'preview') follow.stop()
})

const jump = useJoinJump({
  view: editorView,
  ready: () => ready.value,
  peers: () => peers.value,
  ghosts: () => ghosts.value,
  presenceKnown: () => presenceKnown.value,
  onFollow: startFollowing,
  lastPosition: (accountId) => session.value?.lastPositionOf(accountId) ?? null,
  onSenderNotFound: () => notify.push('Could not find the position of the person who invited you.'),
})

/** `?join=1&from=…&instance=…`, which `/join/` leads to. Only once, so a reload opens the page normally. */
watch(
  () => route.query.join,
  (join) => {
    if (!join) return
    memory.cancel()
    editorWanted.value = true
    const { from, instance } = route.query
    jump.start(
      typeof from === 'string' ? from : undefined,
      typeof instance === 'string' ? instance : undefined,
    )
    void router.replace({
      query: { ...route.query, join: undefined, from: undefined, instance: undefined },
    })
  },
  { immediate: true },
)

/** Copies what an agent needs to find this page, for "edit this page" in a chat. */
async function copyForAgent(): Promise<void> {
  const text = pageForAgent({
    id: props.id,
    title: title.value,
    path: tree.path(props.id) || undefined,
  })
  if (await copyText(text)) notify.success('Copied. Paste it into the chat with the agent.')
  else notify.push(text, 'warning')
}

/** While the print document is made: the images load, which can take a while. */
const printing = ref(false)
/** Stops the print of this page when it is left. */
let printStop: AbortController | null = null

/** The images that could not be loaded, while the user is asked whether to print anyway. */
const missingImages = ref<string[] | null>(null)
let answerMissing: ((print: boolean) => void) | null = null

function askMissing(names: string[]): Promise<boolean> {
  missingImages.value = names
  return new Promise((resolve) => (answerMissing = resolve))
}

function answer(print: boolean): void {
  answerMissing?.(print)
  answerMissing = null
  missingImages.value = null
}

const missingText = computed(() => {
  const names = missingImages.value ?? []
  const what =
    names.length === 1
      ? `The image "${names[0]}" could not be loaded.`
      : `${names.length} images could not be loaded: ${listNames(names)}.`
  return `${what} They print as a box with their name.`
})

function stopPrinting(): void {
  printStop?.abort()
  printStop = null
  answer(false)
}
watch(() => props.id, stopPrinting)
onBeforeUnmount(stopPrinting)

/**
 * Prints the rendered page, unsynced edits included, from a hidden iframe: the browser's dialog
 * saves it as PDF or prints it. Also in edit-only mode, where no rendered page is on screen.
 */
async function printDocument(): Promise<void> {
  if (printing.value) return
  if (!ready.value || !page.value) {
    notify.push('The page is still loading.')
    return
  }
  printing.value = true
  let printed = false
  const stop = new AbortController()
  printStop = stop
  try {
    const { printPage } = await import('@/services/printPage')
    stop.signal.throwIfAborted()
    const path = tree.path(props.id) || `${page.value.name}.md`
    const folder = parentId.value
    const links = tree.pageLinks(
      props.id,
      findReferences(text.value).map((r) => r.destination),
    )
    const result = await printPage({
      text: text.value,
      title: title.value,
      header: {
        title: title.value,
        path,
        changed: page.value.modtime,
        id: props.id,
      },
      pagePath: path,
      resolve: (href) => {
        const item = folder ? tree.resolve(folder, href, links) : undefined
        return item?.type === 'resource' ? item : undefined
      },
      itemAt: (itemPath) => tree.byPath(itemPath),
      confirmMissing: askMissing,
      me: auth.user?.id,
      signal: stop.signal,
    })
    // the frame stays while the dialog may be open (Firefox and Safari return from print() at
    // once): leaving the page still takes it away
    printed = result.printed
  } catch (error) {
    // the page was left, or printed again: nothing went wrong
    if (!stop.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError'))
      notify.error(error, 'Printing failed')
  } finally {
    printing.value = false
    if (!printed && printStop === stop) printStop = null
  }
}

/** Ctrl+P (⌘P on a Mac), as it is shown next to the menu item. */
const printShortcut = shortcutLabel('Mod-p')

/**
 * Ctrl+P (⌘P on a Mac) prints the page as the menu does, not the app around it (`docs/pdf.md`).
 * Not when the editor took the keys (Ctrl+P is a cursor key on a Mac) or a dialog is open.
 */
function onKeydown(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.altKey || event.shiftKey) return
  // the letter P where the layout has Latin letters (also Dvorak, Colemak), else the key of P
  const latin = /^[a-z]$/i.test(event.key)
  if (latin ? event.key.toLowerCase() !== 'p' : event.code !== 'KeyP') return
  if (isMac() ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return
  if (document.querySelector('.v-overlay--active.v-dialog')) return
  event.preventDefault()
  void printDocument()
}
onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))

/** Shares the page with a link that leads others to where this user is right now. */
async function share(): Promise<void> {
  const url = joinLink(props.id, auth.user?.id, session.value?.me.value?.instanceId ?? instanceId())
  if (mobile.value && typeof navigator.share === 'function') {
    await navigator.share({ title: title.value, url }).catch(() => undefined)
  } else if (await copyText(url)) {
    notify.success('Link copied. It leads to your position on this page.')
  } else {
    notify.push(url, 'warning')
  }
}
</script>

<template>
  <div class="document-view">
    <div class="document-view__bar px-4 pt-1">
      <ItemBreadcrumbs v-if="!mobile" :ancestors="ancestors" :current="title" />
      <div class="d-flex align-center ga-2 pb-1">
        <h1 class="text-title-large text-truncate flex-grow-1" data-testid="document-title">
          {{ title }}
        </h1>
        <FeedAudienceIndicator v-if="page" :item="page" />

        <v-avatar-group v-if="onlineUsers.length > 0" data-testid="online-users">
          <v-tooltip
            v-for="user in onlineUsers"
            :key="user.instanceId"
            :text="user.followable ? followLabel(user) : `${user.name} is here`"
            location="bottom"
          >
            <template #activator="{ props: tip }">
              <!-- an agent can be followed once it says where it is (its focus) -->
              <v-avatar
                v-if="user.agent"
                v-bind="tip"
                :tag="user.followable ? 'button' : 'div'"
                :color="user.color"
                size="30"
                :role="user.followable ? undefined : 'img'"
                :aria-label="user.followable ? followLabel(user) : `${user.name} is here`"
                :class="{
                  'document-view__avatar--followed': following?.instanceId === user.instanceId,
                }"
                data-testid="online-agent"
                @click="user.followable && toggleFollowing(user.instanceId)"
              >
                <v-icon :icon="mdiRobotOutline" size="20" />
              </v-avatar>
              <UserAvatar
                v-else
                v-bind="tip"
                tag="button"
                :name="user.initials"
                :color="user.color"
                :account-id="user.accountId"
                :avatar="user.avatar"
                size="30"
                class="text-body-small"
                :class="{
                  'document-view__avatar--followed': following?.instanceId === user.instanceId,
                }"
                :aria-label="followLabel(user)"
                data-testid="online-user"
                @click="toggleFollowing(user.instanceId)"
              />
            </template>
          </v-tooltip>
        </v-avatar-group>

        <v-chip
          v-if="following"
          color="primary"
          size="small"
          closable
          close-label="Stop following"
          data-testid="following"
          @click:close="follow.stop()"
        >
          Following {{ following.name }}<template v-if="followPaused"> (paused)</template>
        </v-chip>

        <v-chip
          v-if="connection"
          :prepend-icon="connection.icon"
          :color="connection.color"
          size="small"
          data-testid="connection-state"
          :title="connection.text"
        >
          <span v-if="!mobile">{{ connection.text }}</span>
        </v-chip>

        <v-btn-toggle v-model="mode" mandatory density="comfortable" border divided color="primary">
          <v-btn value="edit" :icon="mdiFileDocumentEditOutline" aria-label="Edit" />
          <v-btn
            v-if="!mobile"
            value="split"
            :icon="mdiViewSplitVertical"
            aria-label="Edit and preview"
          />
          <v-btn value="preview" :icon="mdiEyeOutline" aria-label="Preview" />
        </v-btn-toggle>

        <!-- keeps the focus in the editor, because the link needs this user's cursor -->
        <v-btn
          :icon="mdiShareVariant"
          aria-label="Share this page"
          title="Share this page"
          data-testid="share-document"
          @mousedown.prevent
          @click="share"
        />

        <v-btn
          :icon="mdiPaperclip"
          :variant="filesOpen ? 'tonal' : 'text'"
          :color="filesOpen ? 'primary' : undefined"
          aria-label="Files"
          title="Files"
          :aria-pressed="filesOpen"
          data-testid="toggle-files"
          @click="filesOpen = !filesOpen"
        />

        <v-menu :close-on-content-click="false" location="bottom end">
          <template #activator="{ props: menu }">
            <v-btn
              v-bind="menu"
              :icon="mdiTune"
              aria-label="View"
              title="View"
              data-testid="open-view-panel"
            />
          </template>
          <ViewPanel
            :split="mode === 'split'"
            :line-numbers-shown="!mobile && mode !== 'preview'"
            :account-color="session?.me.value?.color"
          />
        </v-menu>
        <v-menu>
          <template #activator="{ props: menu }">
            <v-btn v-bind="menu" :icon="mdiDotsVertical" aria-label="More" />
          </template>
          <v-list>
            <v-list-item
              v-if="!local"
              :prepend-icon="mdiHistory"
              title="Versions"
              data-testid="open-history"
              @click="historyOpen = true"
            />
            <v-list-item
              v-if="qr.available && !local"
              :prepend-icon="mdiQrcode"
              title="QR codes"
              data-testid="open-qr"
              @click="openQr()"
            />
            <v-list-item
              :prepend-icon="mdiRobotOutline"
              title="Copy for an AI agent"
              data-testid="copy-for-agent"
              @click="copyForAgent()"
            />
            <v-list-item
              :prepend-icon="mdiPrinterOutline"
              title="Print / save as PDF…"
              :disabled="!ready || printing"
              data-testid="print-document"
              @click="printDocument()"
            >
              <template #append>
                <span class="text-body-small text-medium-emphasis ms-4">{{ printShortcut }}</span>
              </template>
            </v-list-item>
            <template v-if="page">
              <ShowInTreeItem :id="page.id" />
              <v-divider />
              <ItemActionItems :item="page" />
            </template>
          </v-list>
        </v-menu>
      </div>
      <v-alert
        v-if="status?.message"
        :type="status.connection === 'closed' ? 'error' : 'info'"
        class="mb-2"
        data-testid="session-message"
      >
        {{ status.message }}
      </v-alert>
      <KeptCopiesBanner
        :document-id="id"
        :name="tree.path(id) || `${page?.name ?? id}.md`"
        :takes-in="status?.takesIn"
        :refresh="`${status?.keptVersion ?? 0}/${status?.leftTexts ?? 0}`"
      />
      <ChangesBanner
        v-if="sinceVisit"
        :changes="sinceVisit"
        @dismiss="seen.dismiss"
        @show="showHistoryRange"
      />
    </div>

    <v-divider />
    <v-progress-linear
      v-if="uploading > 0"
      indeterminate
      aria-label="Uploading a file"
      data-testid="upload-progress"
    />
    <v-progress-linear
      v-else-if="printing"
      indeterminate
      aria-label="Preparing the print"
      data-testid="print-progress"
    />

    <div
      v-if="session"
      ref="panes"
      class="document-view__panes"
      :class="`document-view__panes--${mode}`"
    >
      <div
        v-show="mode !== 'preview'"
        class="document-view__pane document-view__pane--editor"
        @wheel.passive="scrollDriver = 'editor'"
        @touchstart.passive="scrollDriver = 'editor'"
        @pointerdown="scrollDriver = 'editor'"
        @keydown="scrollDriver = 'editor'"
      >
        <template v-if="ready && !status?.readOnly">
          <FormatToolbar :view="editorView" :override="toolbarOverride" />
          <v-divider />
        </template>
        <v-progress-linear v-if="!ready" indeterminate aria-label="Loading the page" />
        <MarkdownEditor
          v-else
          ref="editor"
          :key="id"
          class="document-view__editor"
          :session="session"
          :author-highlight="authorHighlight"
          :fade-in="fadeIn"
          :format-tables="formatTables"
          :upload="upload"
          :line-numbers="!mobile && lineNumbers"
          :format-override="shortcutOverride"
          :shown="mode !== 'preview'"
          :load-blame="mobile || local ? undefined : loadBlame"
          @change="(t: string) => (text = t)"
          @local-edit="follow.stop()"
          @reveal-places="(places: RevealPlaces) => (revealPlaces = places)"
          @anchor="onEditorAnchor"
          @ready="(view: EditorView) => (mountedView = view)"
        />
      </div>
      <v-divider v-if="mode === 'split'" vertical />
      <div
        v-show="mode !== 'edit'"
        class="document-view__pane"
        @wheel.passive="scrollDriver = 'preview'"
        @touchstart.passive="scrollDriver = 'preview'"
        @pointerdown="scrollDriver = 'preview'"
        @keydown="scrollDriver = 'preview'"
      >
        <v-progress-linear v-if="!ready" indeterminate aria-label="Loading the page" />
        <MarkdownPreview
          v-else
          ref="preview"
          :text="text"
          :section-id="parentId"
          :document-id="props.id"
          :anchor="
            mode === 'split' && syncScroll && scrollDriver === 'editor' ? editorAnchor : undefined
          "
          @visible-lines="onPreviewLines"
          @anchor="onPreviewAnchor"
        />
      </div>
    </div>
    <v-navigation-drawer
      v-model="filesOpen"
      location="end"
      :temporary="mobile"
      disable-resize-watcher
      disable-route-watcher
      width="320"
      data-testid="files-drawer"
    >
      <ResourcesPanel
        v-if="filesOpen"
        :text="text"
        :document-id="id"
        :read-only="!ready || (status?.readOnly ?? true)"
        :uploading="uploading > 0"
        @insert="insertResource"
        @upload="uploadAndInsert"
        @reveal="revealReference"
      >
        <template #footer>
          <div class="pa-4">
            <v-btn
              :prepend-icon="mdiImageSearchOutline"
              variant="outlined"
              block
              :disabled="!ready || (status?.readOnly ?? true)"
              data-testid="panel-browse"
              @click="openResourcePicker"
            >
              Insert from anywhere in the wiki
            </v-btn>
          </div>
          <template v-if="!local">
            <v-list-subheader class="px-4">Linked from</v-list-subheader>
            <BacklinksList :id="id" type="document" :reload-key="tree.root" />
          </template>
        </template>
      </ResourcesPanel>
    </v-navigation-drawer>
    <LinkPickerDialog
      v-model="linkOpen"
      :document-id="id"
      :text="text"
      :selection="pickerSelection"
      @insert="replaceSelection"
    />
    <ResourcePickerDialog
      v-model="resourceOpen"
      :document-id="id"
      :selection="pickerSelection"
      :link-source="linkSource"
      @insert="insertFromPicker"
    />
    <PageQrDialog
      v-model="qrOpen"
      :document-id="id"
      :name="page?.name ?? ''"
      :text="text"
      :read-only="!ready || (status?.readOnly ?? true)"
      :suggested="qrSuggested"
      @change="setQrKeys"
    />
    <ConfirmDialog
      :model-value="missingImages !== null"
      title="Print anyway?"
      :text="missingText"
      confirm-text="Print"
      @update:model-value="(open: boolean) => open || answer(false)"
      @confirm="answer(true)"
    />
    <HistoryDialog
      v-model="historyOpen"
      :document-id="id"
      :read-only="status?.readOnly ?? true"
      @show="showHistoryRange"
    />
  </div>
</template>

<style scoped>
.document-view {
  display: flex;
  flex-direction: column;
  height: calc(100dvh - var(--v-layout-top, 0px));
}
.document-view__avatar--followed {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 1px;
}
.document-view__panes {
  flex: 1;
  display: flex;
  min-height: 0;
}
.document-view__pane {
  flex: 1 1 0;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.document-view__pane--editor {
  display: flex;
  flex-direction: column;
}
.document-view__editor {
  flex: 1 1 0;
}
</style>

<style>
/* Printing from the browser's menu: only the rendered page, as far as it is shown. Ctrl/Cmd+P
   and the menu item print a document of their own instead (services/printPage.ts). */
@media print {
  .v-app-bar,
  .v-navigation-drawer,
  .v-bottom-navigation,
  .v-snackbar,
  .document-view__bar,
  .document-view .v-divider,
  .document-view .v-progress-linear,
  .document-view__panes--split .document-view__pane--editor {
    display: none !important;
  }
  .v-main {
    padding: 0 !important;
  }
  .document-view,
  .document-view__panes,
  .document-view__pane,
  .document-view .markdown-preview {
    display: block;
    height: auto;
    overflow: visible;
  }
}
</style>
