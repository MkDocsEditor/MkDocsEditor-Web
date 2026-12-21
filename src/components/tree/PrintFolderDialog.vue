<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import type { DocumentModel, SectionModel } from '@/api'
import AppDialog from '@/components/common/AppDialog.vue'
import { getConfig } from '@/config'
import { pageTitle } from '@/markdown/pageTitle'
import { countPrintImages, renderForPrint } from '@/markdown/print'
import { FOLDER_PRINT_LIMITS, folderDocuments } from '@/services/folderPrint'
import { listNames, plural } from '@/services/names'
import { indexDocumentOf } from '@/services/treeIndex'
import { wikiPageUrl } from '@/services/wiki'
import { folderTexts } from '@/stores/folderTexts'
import type { UnavailableReason } from '@/stores/folderTexts'
import { useItemActionsStore } from '@/stores/itemActions'
import { useNotifyStore } from '@/stores/notify'
import { usePageMetaStore } from '@/stores/pageMeta'
import { useTreeStore } from '@/stores/tree'

/**
 * "Print folder / save as PDF…" (`docs/pdf.md` of the backend, section 7), once for the whole
 * app: gets the pages of the folder, says how many pages and images it prints, then prints them
 * as one document from a hidden iframe.
 */
const actions = useItemActionsStore()
const tree = useTreeStore()
const pageMeta = usePageMetaStore()
const notify = useNotifyStore()

/**
 * A print above the limits: with subfolders, only the pages directly in the folder are offered
 * (`firstLevel`, with the numbers of everything); without, it is printed with a warning (`large`).
 */
type Limit =
  | { kind: 'firstLevel'; pages: number; images: number | null }
  | { kind: 'large'; pages: number; images: number }

/** What the dialog shows: the pages being got, what would be printed, the print on its way. */
type Step =
  | { kind: 'collecting'; done: number; total: number }
  | {
      kind: 'ready'
      documents: DocumentModel[]
      images: number
      unavailable: { document: DocumentModel; reason: UnavailableReason }[]
      limit: Limit | null
    }
  | { kind: 'printing'; done: number; total: number }
  | { kind: 'missing'; names: string[] }

const step = ref<Step | null>(null)
/** Kept while the dialog closes, so its text does not change on the way out. */
const folder = ref<SectionModel | null>(null)
let texts = new Map<string, string>()
/** The pages rendered for printing (`renderForPrint`), by document id: rendered once. */
let rendered = new Map<string, string>()
let stop: AbortController | null = null
let answerMissing: ((print: boolean) => void) | null = null

const open = computed({
  get: () => actions.printingFolder !== null,
  set: (value: boolean) => {
    if (!value) close()
  },
})

const folderTitle = computed(() =>
  folder.value && folder.value.id === tree.root?.id ? 'Wiki' : (folder.value?.name ?? ''),
)

/** Lets go of the texts and their HTML: a big folder holds megabytes. */
function forget(): void {
  texts = new Map()
  rendered = new Map()
}

/** How long rendering may hold the page before it lets the browser draw and react. */
const RENDER_SLICE_MS = 50

/** Renders the pages for printing, a slice at a time, so a big folder does not freeze the tab. */
async function renderAll(
  all: Map<string, string>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  let since = performance.now()
  for (const [id, text] of all) {
    result.set(id, renderForPrint(text))
    if (performance.now() - since > RENDER_SLICE_MS) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      signal.throwIfAborted()
      since = performance.now()
    }
  }
  return result
}

/** Closes the dialog; a print whose browser dialog did not open yet stops. */
function close(): void {
  actions.printingFolder = null
}

watch(
  () => actions.printingFolder,
  (section) => {
    stop?.abort()
    stop = null
    answerMissing?.(false)
    answerMissing = null
    forget()
    if (section) void collect(section)
  },
)

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

/** Gets the texts of the folder's pages and counts what would be printed. */
async function collect(section: SectionModel): Promise<void> {
  const own = new AbortController()
  stop = own
  folder.value = section
  const all = folderDocuments(section, true, pageMeta.title)
  const firstLevel = folderDocuments(section, false, pageMeta.title)
  const subfolders = firstLevel.length < all.length
  // a folder over the page limit does not fetch what it will not print
  const overPages = all.length > FOLDER_PRINT_LIMITS.pages
  let documents = overPages && subfolders ? firstLevel : all
  step.value = { kind: 'collecting', done: 0, total: documents.length }
  try {
    const got = await folderTexts(documents, {
      signal: own.signal,
      progress: (done) => {
        if (stop === own && step.value?.kind === 'collecting') step.value = { ...step.value, done }
      },
    })
    own.signal.throwIfAborted()
    const html = await renderAll(got.texts, own.signal)
    texts = got.texts
    rendered = html
    const imagesOf = (docs: DocumentModel[]) =>
      docs.reduce((sum, d) => sum + countPrintImages(rendered.get(d.id) ?? ''), 0)
    let images = imagesOf(documents)
    let limit: Limit | null = null
    if (overPages && subfolders) {
      limit = { kind: 'firstLevel', pages: all.length, images: null }
    } else if (images > FOLDER_PRINT_LIMITS.images && subfolders) {
      limit = { kind: 'firstLevel', pages: all.length, images }
      documents = firstLevel
      images = imagesOf(documents)
    } else if (overPages || images > FOLDER_PRINT_LIMITS.images) {
      limit = { kind: 'large', pages: documents.length, images }
    }
    const printable = new Set(documents.map((d) => d.id))
    step.value = {
      kind: 'ready',
      documents: documents.filter((d) => texts.has(d.id)),
      images,
      unavailable: got.unavailable.filter((u) => printable.has(u.document.id)),
      limit,
    }
  } catch (error) {
    // closed: nothing to say; stopped otherwise: the dialog goes
    if (own.signal.aborted) return
    if (!isAbortError(error)) notify.error(error, 'Could not get the pages')
    close()
  }
}

const summary = computed(() => {
  const current = step.value
  if (current?.kind !== 'ready') return ''
  if (current.documents.length === 0) return `“${folderTitle.value}” has no pages to print.`
  const what = `${plural(current.documents.length, 'page')} with ${plural(current.images, 'image')}`
  return `${what} from “${folderTitle.value}”, after a contents page. Every page starts on a new sheet.`
})

const warning = computed(() => {
  const current = step.value
  if (current?.kind !== 'ready' || !current.limit) return ''
  const limit = current.limit
  if (limit.kind === 'large') {
    return `${plural(limit.pages, 'page')} with ${plural(limit.images, 'image')} is a lot: the print may take a long while.`
  }
  const amount =
    limit.images === null
      ? `With its subfolders it has ${limit.pages} pages, more than ${FOLDER_PRINT_LIMITS.pages}`
      : `With its subfolders it has ${limit.images} images, more than ${FOLDER_PRINT_LIMITS.images}`
  return `${amount}: printing that much at once takes long and may fail. Only the pages directly in “${folderTitle.value}” are printed; print the subfolders one by one.`
})

const UNAVAILABLE: Record<UnavailableReason, string> = {
  offline: 'Not on this device and the server is out of reach',
  gone: 'Not on the server any more',
  refused: 'The server refused them; sign in again to print them',
  failed: 'Could not be loaded',
}

/** The pages left out, a line per reason. */
const unavailableLines = computed(() => {
  const current = step.value
  if (current?.kind !== 'ready') return []
  return (Object.keys(UNAVAILABLE) as UnavailableReason[]).flatMap((reason) => {
    const names = current.unavailable
      .filter((u) => u.reason === reason)
      .map((u) => pageMeta.title(u.document))
    if (names.length === 0) return []
    return [`${UNAVAILABLE[reason]}, so left out: ${listNames(names, (n) => `“${n}”`)}.`]
  })
})

const missingText = computed(() => {
  const current = step.value
  if (current?.kind !== 'missing') return ''
  const names = current.names
  const what =
    names.length === 1
      ? `The image "${names[0]}" could not be loaded.`
      : `${names.length} images could not be loaded: ${listNames(names)}.`
  return `${what} They print as a box with their name.`
})

function askMissing(names: string[]): Promise<boolean> {
  step.value = { kind: 'missing', names }
  return new Promise((resolve) => (answerMissing = resolve))
}

function answer(print: boolean): void {
  answerMissing?.(print)
  answerMissing = null
  if (print) step.value = { kind: 'printing', done: 0, total: 0 }
}

/** Prints the pages that were counted, unsynced edits included. */
async function print(): Promise<void> {
  const current = step.value
  const section = folder.value
  if (current?.kind !== 'ready' || !section || current.documents.length === 0 || !stop) return
  const own = stop
  step.value = { kind: 'printing', done: 0, total: current.images }
  try {
    const { printFolder } = await import('@/services/printPage')
    own.signal.throwIfAborted()
    const index = indexDocumentOf(section)
    const url = index ? wikiPageUrl(index.url) : null
    await printFolder({
      folder: { title: folderTitle.value, path: tree.path(section.id), ...(url ? { url } : {}) },
      pages: current.documents.map((document) => {
        const path = tree.path(document.id) || `${document.name}.md`
        const text = texts.get(document.id) ?? ''
        const pageUrl = wikiPageUrl(document.url)
        return {
          text,
          html: rendered.get(document.id),
          header: {
            title: pageTitle(text, path),
            path,
            changed: document.modtime,
            ...(pageUrl ? { url: pageUrl } : {}),
          },
        }
      }),
      wikiUrl: getConfig().wikiUrl || undefined,
      resolve: (href) => {
        const item = tree.resolve(section.id, href)
        return item?.type === 'resource' ? item : undefined
      },
      confirmMissing: askMissing,
      signal: own.signal,
      progress: (done, total) => {
        if (stop === own && step.value?.kind === 'printing')
          step.value = { kind: 'printing', done, total }
      },
    })
    // the print frame stays until the browser's dialog is closed (`printFolder`): this dialog
    // goes without stopping it
    if (stop === own) stop = null
    forget()
    close()
  } catch (error) {
    // closed: nothing to say; stopped otherwise (another print started): the dialog goes
    if (own.signal.aborted) return
    if (!isAbortError(error)) notify.error(error, 'Printing failed')
    close()
  }
}
</script>

<template>
  <AppDialog v-model="open">
    <v-card :title="`Print “${folderTitle}”`" data-testid="print-folder-dialog">
      <v-card-text>
        <template v-if="step?.kind === 'collecting'">
          <p class="mb-4">Getting the pages… {{ step.done }} / {{ step.total }}</p>
          <v-progress-linear
            :model-value="step.total ? (100 * step.done) / step.total : 0"
            color="primary"
          />
        </template>
        <template v-else-if="step?.kind === 'ready'">
          <p data-testid="print-folder-summary">{{ summary }}</p>
          <v-alert
            v-if="warning"
            type="warning"
            variant="tonal"
            density="compact"
            class="mt-4"
            data-testid="print-folder-warning"
          >
            {{ warning }}
          </v-alert>
          <v-alert
            v-if="unavailableLines.length > 0"
            type="info"
            variant="tonal"
            density="compact"
            class="mt-4"
            data-testid="print-folder-unavailable"
          >
            <p v-for="line in unavailableLines" :key="line">{{ line }}</p>
          </v-alert>
        </template>
        <template v-else-if="step?.kind === 'printing'">
          <p class="mb-4" data-testid="print-folder-progress">
            Loading the pictures…
            <template v-if="step.total > 0">{{ step.done }} / {{ step.total }}</template>
          </p>
          <v-progress-linear
            :model-value="step.total ? (100 * step.done) / step.total : undefined"
            :indeterminate="step.total === 0"
            color="primary"
          />
        </template>
        <p v-else-if="step?.kind === 'missing'" data-testid="print-folder-missing">
          {{ missingText }}
        </p>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="close">Cancel</v-btn>
        <v-btn
          v-if="step?.kind === 'ready' && step.documents.length > 0"
          color="primary"
          variant="flat"
          data-testid="print-folder-confirm"
          @click="print"
        >
          Print…
        </v-btn>
        <v-btn
          v-if="step?.kind === 'missing'"
          color="primary"
          variant="flat"
          data-testid="print-folder-anyway"
          @click="answer(true)"
        >
          Print anyway
        </v-btn>
      </v-card-actions>
    </v-card>
  </AppDialog>
</template>
