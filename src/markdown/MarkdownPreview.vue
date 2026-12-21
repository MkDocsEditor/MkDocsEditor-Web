<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { RouteLocationRaw } from 'vue-router'

import type { ResourceModel } from '@/api'
import CopySvgButton from '@/components/resources/CopySvgButton.vue'
import ModelPreview from '@/components/resources/ModelPreview.vue'
import { useDebounced } from '@/composables/useDebounced'
import { findReferences } from '@/markdown/references'
import { isSvg } from '@/services/icons'
import { isExternalUrl } from '@/services/linkPath'
import { isModel } from '@/services/models'
import { pendingLabel, placeholderUrl } from '@/services/pendingUploads'
import { resourceObjectUrl } from '@/services/resourceUrls'
import { useAuthStore } from '@/stores/auth'
import { useNotifyStore } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'

import './preview.css'
import { renderMarkdown } from './render'
import { previewAnchor, previewScrollTop, visibleSourceLines } from './sourceLines'
import type { ScrollAnchor } from './sourceLines'
import type { ChangeTarget } from './changeRanges'

const props = defineProps<{
  text: string
  /** Folder of the document, for relative links and images. */
  sectionId?: string
  /** The page itself: its links to files of this browser the server placed elsewhere. */
  documentId?: string
  /** Where the editor is (split mode, while it drives); the preview shows the same place. */
  anchor?: ScrollAnchor
}>()
const emit = defineEmits<{
  /** The source lines on screen (0-based, inclusive), after every scroll, render or resize. */
  visibleLines: [lines: { first: number; last: number } | null]
  /** The reading place after a scroll, for scrolling the editor along. */
  anchor: [anchor: ScrollAnchor]
}>()

const tree = useTreeStore()
const router = useRouter()
const notify = useNotifyStore()
const container = ref<HTMLElement | null>(null)
const outerBox = ref<HTMLElement | null>(null)

// Rendering is cheap, but not free: re-render at most every 150 ms while typing.
const debounced = useDebounced(() => props.text, 150)
const html = computed(() => holdImages(renderMarkdown(debounced.value)))

/**
 * Takes the images of the wiki out of the browser's hands: their `src` moves to
 * `data-resource-src`, and `loadImages` gives them their content. The browser would ask the web
 * server for the path of the text, which it cannot answer: for a link the tree does not know
 * (yet), for example a file that was moved, when the new link arrives before the new tree.
 * Images from elsewhere (`https:`, `data:`) keep their `src`.
 */
function holdImages(rendered: string): string {
  if (!rendered.includes('<img')) return rendered
  // the content of a template is inert: nothing loads while it is parsed
  const template = document.createElement('template')
  template.innerHTML = rendered
  for (const img of template.content.querySelectorAll('img[src]')) {
    const src = img.getAttribute('src') ?? ''
    if (isExternalUrl(src)) continue
    img.setAttribute('data-resource-src', src)
    img.removeAttribute('src')
  }
  return template.innerHTML
}

/** The page's links, for its links to files of this browser the server placed elsewhere. */
const pageLinks = computed(() =>
  props.documentId
    ? tree.pageLinks(
        props.documentId,
        findReferences(debounced.value).map((r) => r.destination),
      )
    : undefined,
)

function resolve(href: string) {
  return props.sectionId ? tree.resolve(props.sectionId, href, pageLinks.value) : undefined
}

/** A 3D model in place of an image of the text: where it goes, and which file it shows. */
interface ModelSlot {
  /** Resource, alt text and how many such came before: the viewer stays while the text changes. */
  key: string
  el: HTMLElement
  resourceId: string
  alt: string
}
const modelSlots = shallowRef<ModelSlot[]>([])
/** Keys of viewers are unique in the app: more than one preview may be on screen. */
const previewId = useId()

/**
 * Puts a holder for a 3D model in place of an image that shows one (`ModelPreview`, mounted
 * there by a teleport). An image holds the file's content, which is no picture for a model.
 */
function modelHolder(img: HTMLImageElement, src: string): HTMLElement {
  const holder = document.createElement('span')
  holder.className = 'markdown-preview__model'
  holder.dataset.resourceSrc = src
  holder.dataset.alt = img.alt
  img.replaceWith(holder)
  return holder
}

/**
 * How long an image keeps its picture while its link does not resolve. Its file was moved or
 * renamed: the server rewrote the link, and the new text arrived before the new tree.
 */
const KEEP_MS = 3000
let keepTimer: ReturnType<typeof setTimeout> | undefined

/** An image of the wiki on screen: an image, or the holder of a 3D model in its place. */
interface ShownImage {
  alt: string
  /** Its picture, if it has one: an object URL. */
  src: string | null
  keepUntil?: string
}

/** The images of the wiki on screen, in their order. */
function shownImages(): ShownImage[] {
  const elements = container.value?.querySelectorAll<HTMLElement>('[data-resource-src]') ?? []
  return [...elements].map((element) =>
    element instanceof HTMLImageElement
      ? { alt: element.alt, src: element.getAttribute('src'), keepUntil: element.dataset.keepUntil }
      : { alt: element.dataset.alt ?? '', src: null },
  )
}

/**
 * Points the images at their resources. Runs again when the tree changes, so that a replaced
 * image shows its new content: the cached URL changes with the resource's modification time.
 * When only links changed (the same number of images, with the same alt texts in the same
 * order), a new image element shows the picture of the image in its place before until its own
 * is there. Not when images came or went: a half-typed image would show another one's picture.
 */
async function loadImages(): Promise<void> {
  // the images on screen; the new HTML is not there yet (watchers run before rendering)
  const before = shownImages()
  await nextTick()
  clearTimeout(keepTimer)
  let nextExpiry = Infinity
  const after = shownImages()
  const carry =
    before.length === after.length && before.every((image, i) => image.alt === after[i]?.alt)
  let index = -1
  const images =
    container.value?.querySelectorAll<HTMLElement>(
      'img[src], img[data-resource-src], .markdown-preview__model',
    ) ?? []
  const slots: ModelSlot[] = []
  const seen = new Map<string, number>()
  for (const element of images) {
    // the src of the text; the element's own src is an object URL once loaded
    const src = element.dataset.resourceSrc ?? element.getAttribute('src') ?? ''
    // the place among the images of the wiki, as `shownImages` counts them
    if (element.dataset.resourceSrc !== undefined) index++
    const item = resolve(src)
    // a model not on the server yet has no viewer: its box says why
    if (item?.type === 'resource' && isModel(item) && !item.pending) {
      const holder = element instanceof HTMLImageElement ? modelHolder(element, src) : element
      // A viewer follows the image of its model with its alt text: the same one again (by
      // count) when the text changes elsewhere. A new image of the same model with the same
      // alt text above it takes its viewer; a key by place would lose it on every new line.
      const alt = holder.dataset.alt ?? ''
      const identity = `${item.id} ${alt}`
      const count = seen.get(identity) ?? 0
      seen.set(identity, count + 1)
      slots.push({
        key: `${identity}#${count}`,
        el: holder,
        resourceId: item.id,
        alt,
      })
      continue
    }
    if (!(element instanceof HTMLImageElement) || isExternalUrl(src)) continue
    const img = element
    img.dataset.resourceSrc = src
    const previous = carry ? before[index] : undefined
    if (previous?.src && !img.hasAttribute('src')) {
      img.src = previous.src
      if (previous.keepUntil) img.dataset.keepUntil = previous.keepUntil
    }
    if (item?.type !== 'resource') {
      if (img.hasAttribute('src')) {
        img.dataset.keepUntil ??= String(Date.now() + KEEP_MS)
        const until = Number(img.dataset.keepUntil)
        if (until > Date.now()) {
          nextExpiry = Math.min(nextExpiry, until)
          continue
        }
        img.removeAttribute('src')
      }
      delete img.dataset.keepUntil
      delete img.dataset.resourceKey
      delete img.dataset.resourceId
      img.classList.add('preview-image-missing')
      continue
    }
    delete img.dataset.keepUntil
    if (item.pending && (item.pending.uploader || isModel(item))) {
      // another browser still uploads it, or a model of this one has no viewer yet: a box says so
      const label = pendingLabel(item.pending, item.filesize, undefined, useAuthStore().user?.id)
      const pendingKey = `${item.id} pending ${label}`
      if (img.dataset.resourceKey === pendingKey) continue
      img.dataset.resourceKey = pendingKey
      img.dataset.resourceId = item.id
      img.classList.remove('preview-image-missing')
      img.classList.add('preview-image-pending')
      img.title = label
      img.src = placeholderUrl(img.alt || item.name, label)
      continue
    }
    if (img.classList.contains('preview-image-pending')) {
      img.classList.remove('preview-image-pending')
      img.removeAttribute('title')
    }
    const key = `${item.id} ${item.modtime} ${item.filesize}`
    // a failed image is asked for again: the server may be back
    if (img.dataset.resourceKey === key && !img.classList.contains('preview-image-missing'))
      continue
    img.dataset.resourceKey = key
    // the old picture stays until the new one is there
    img.dataset.resourceId = item.id
    resourceObjectUrl(item)
      .then((url) => {
        if (img.dataset.resourceKey !== key) return
        img.classList.remove('preview-image-missing')
        img.src = url
      })
      .catch(() => {
        if (img.dataset.resourceKey === key) img.classList.add('preview-image-missing')
      })
  }
  modelSlots.value = slots
  // the pictures kept for links that do not resolve go when their time is up
  if (nextExpiry < Infinity)
    keepTimer = setTimeout(() => void loadImages(), Math.max(0, nextExpiry - Date.now()))
}

function modelResource(id: string): ResourceModel | undefined {
  const item = tree.get(id)
  return item?.type === 'resource' ? item : undefined
}
watch([html, () => tree.root], loadImages, { immediate: true })

/**
 * The page of the app that a link of the text goes to: the page, folder or file it points to in
 * the wiki. None for anchors, web addresses and targets not in the tree.
 */
function appRoute(href: string): RouteLocationRaw | undefined {
  if (!href || href.startsWith('#') || isExternalUrl(href)) return undefined
  const item = resolve(href)
  return item && { name: item.type, params: { id: item.id } }
}

/**
 * Points the links into the wiki at their pages in the app, so that the browser shows where
 * they go and opens them in a new tab (middle or Ctrl+click, the context menu). The link of the
 * text stays in `data-wiki-href`; a link whose target went away gets it back.
 */
async function linkPages(): Promise<void> {
  await nextTick()
  const anchors =
    container.value?.querySelectorAll<HTMLAnchorElement>('a[href], a[data-wiki-href]') ?? []
  for (const anchor of anchors) {
    const href = anchor.dataset.wikiHref ?? anchor.getAttribute('href') ?? ''
    const route = appRoute(href)
    if (route) {
      anchor.dataset.wikiHref = href
      anchor.setAttribute('href', router.resolve(route).href)
    } else if (anchor.dataset.wikiHref !== undefined) {
      anchor.setAttribute('href', href)
      delete anchor.dataset.wikiHref
    }
  }
}
watch([html, () => tree.root], linkPages, { immediate: true })

/** The SVG image under the pointer, with a button to copy it as SVG at its top right corner. */
const svgImage = shallowRef<{ resource: ResourceModel; top: number; right: number } | null>(null)
let hoveredImage: HTMLImageElement | null = null
/** Space between the corner of the image and the button. */
const BUTTON_INSET = 8

function hideCopySvg(): void {
  hoveredImage = null
  svgImage.value = null
}

function placeCopySvg(): void {
  const img = hoveredImage
  const item = img ? tree.get(img.dataset.resourceId ?? '') : undefined
  if (!img?.isConnected || !outerBox.value || item?.type !== 'resource') return hideCopySvg()
  const outer = outerBox.value.getBoundingClientRect()
  const box = img.getBoundingClientRect()
  if (box.bottom < outer.top || box.top > outer.bottom) return hideCopySvg()
  svgImage.value = {
    resource: item,
    // stays in view while the top of a tall image is scrolled away
    top: Math.max(box.top, outer.top) - outer.top + BUTTON_INSET,
    right: outer.right - box.right + BUTTON_INSET,
  }
}

function onPointerOver(event: PointerEvent): void {
  const img = (event.target as HTMLElement).closest<HTMLImageElement>('img[data-resource-id]')
  const item = img ? tree.get(img.dataset.resourceId ?? '') : undefined
  if (!img || item?.type !== 'resource' || !isSvg(item)) return hideCopySvg()
  if (img === hoveredImage) return
  hoveredImage = img
  placeCopySvg()
}

function onScroll(): void {
  measure(true)
  if (hoveredImage) placeCopySvg()
}

async function onClick(event: MouseEvent): Promise<void> {
  const anchor = (event.target as HTMLElement).closest('a')
  const href = anchor?.dataset.wikiHref ?? anchor?.getAttribute('href')
  if (!anchor || !href || event.defaultPrevented || event.button !== 0) return
  if (href.startsWith('#')) {
    // a heading's permalink or a footnote: scroll the preview, the address stays the page's
    event.preventDefault()
    let id = href.slice(1)
    try {
      id = decodeURIComponent(id)
    } catch {
      // not encoded
    }
    container.value?.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' })
    return
  }
  if (isExternalUrl(href)) {
    anchor.target = '_blank'
    anchor.rel = 'noopener'
    return
  }
  const route = appRoute(href)
  // with a modifier the browser opens the page (`linkPages`): a new tab or window
  if (route && (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return
  event.preventDefault()
  // a file goes to its page too, which opens and downloads it
  if (route) await router.push(route)
  else notify.push(`Link target not found: ${href}`, 'warning')
}

/** The last line of the text that is rendered right now. */
function lastLine(): number {
  return debounced.value.split('\n').length - 1
}

/** Measures at most once per frame. */
let frame = 0
let scrolledSince = false
function measure(scrolled = false): void {
  scrolledSince ||= scrolled
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    const root = container.value
    if (!root) return
    emit('visibleLines', visibleSourceLines(root, lastLine()))
    if (!scrolledSince) return
    scrolledSince = false
    const anchor = previewAnchor(root, lastLine())
    if (anchor) emit('anchor', anchor)
  })
}

let resizes: ResizeObserver | null = null
onMounted(() => {
  // also when the pane appears: it grows from nothing
  resizes = new ResizeObserver(() => {
    measure()
    if (hoveredImage) placeCopySvg()
  })
  if (container.value) resizes.observe(container.value)
})
onBeforeUnmount(() => {
  resizes?.disconnect()
  cancelAnimationFrame(frame)
  clearTimeout(keepTimer)
})
function showAnchor(): void {
  const root = container.value
  if (!props.anchor || !root) return
  const top = previewScrollTop(root, lastLine(), props.anchor)
  if (top !== null) root.scrollTo({ top })
}

/** A place to scroll to once, when the whole text is rendered (`scrollToAnchor`). */
let pendingAnchor: ScrollAnchor | null = null
function applyPendingAnchor(): void {
  const root = container.value
  if (!pendingAnchor || !root || debounced.value !== props.text) return
  const top = previewScrollTop(root, lastLine(), pendingAnchor)
  if (top === null) return
  pendingAnchor = null
  root.scrollTo({ top })
}

watch(html, () =>
  nextTick(() => {
    // the image under the pointer was rendered again: the next pointer move finds the new one
    if (hoveredImage && !hoveredImage.isConnected) hideCopySvg()
    // the new text moved the blocks: the place of the editor is somewhere else now
    showAnchor()
    applyPendingAnchor()
    measure()
  }),
)
watch(() => props.anchor, showAnchor)

/** How long a highlight stays (it fades out over that time); the same as in the editor. */
const FLASH_MS = 2_000
/** What to highlight once the text with it is rendered. */
let pendingFlash: readonly ChangeTarget[] | null = null

/** The rendered top-level blocks with their first source line (0-based), in text order. */
function blocks(root: HTMLElement): { el: HTMLElement; line: number }[] {
  return [...root.querySelectorAll<HTMLElement>(':scope > [data-source-line]')]
    .map((el) => ({ el, line: Number(el.dataset.sourceLine) }))
    .filter((b) => Number.isFinite(b.line))
}

/** One band over the blocks of a target, or a thin marker for removed lines. */
function bandOf(
  root: HTMLElement,
  all: { el: HTMLElement; line: number }[],
  target: ChangeTarget,
): { top: number; height: number } | undefined {
  const origin = root.getBoundingClientRect().top - root.scrollTop
  const from = target.from - 1
  const to = target.to - 1
  if (target.removal) {
    const after = all.find((b) => b.line >= from)
    if (after) return { top: after.el.getBoundingClientRect().top - origin - 3, height: 3 }
    const last = all.at(-1)
    return last && { top: last.el.getBoundingClientRect().bottom - origin, height: 3 }
  }
  // a block covers the lines up to the next block, without the blank lines after it; take those
  // that touch the target
  const lines = debounced.value.split('\n')
  const endOf = (i: number) => {
    let end = (all[i + 1]?.line ?? lines.length) - 1
    while (end > all[i]!.line && !lines[end]?.trim()) end--
    return end
  }
  const hit = all.filter((b, i) => b.line <= to && endOf(i) >= from)
  if (hit.length === 0) return undefined
  const top = hit[0]!.el.getBoundingClientRect().top - origin
  const bottom = Math.max(...hit.map((b) => b.el.getBoundingClientRect().bottom)) - origin
  return { top: top - 4, height: bottom - top + 8 }
}

function applyFlash(): void {
  const root = container.value
  if (!pendingFlash || !root || debounced.value !== props.text) return
  const all = blocks(root)
  const bands = pendingFlash
    .map((target) => {
      const band = bandOf(root, all, target)
      return band && { ...band, removal: target.removal === true }
    })
    .filter((b) => !!b)
  if (bands.length === 0) return
  pendingFlash = null
  root.scrollTo({ top: bands[0]!.top - 12 })
  // the next render of the text replaces the bands along with the rest
  for (const old of root.querySelectorAll('.markdown-preview__flash')) old.remove()
  for (const { top, height, removal } of bands) {
    const band = document.createElement('div')
    band.className = removal
      ? 'markdown-preview__flash markdown-preview__flash--removed'
      : 'markdown-preview__flash'
    band.dataset.testid = 'preview-flash'
    band.setAttribute('aria-hidden', 'true')
    band.style.top = `${top}px`
    band.style.height = `${height}px`
    root.append(band)
    setTimeout(() => band.remove(), FLASH_MS)
  }
}
watch(html, () => nextTick(applyFlash))

defineExpose({
  /** Scrolls to a reading place, once the text is rendered. */
  scrollToAnchor(anchor: ScrollAnchor): void {
    pendingAnchor = anchor
    void nextTick(applyPendingAnchor)
  },
  /** Scrolls the first target to the top and highlights all for a moment, once rendered. */
  flashLines(targets: readonly ChangeTarget[]): void {
    if (targets.length === 0) return
    pendingFlash = targets
    void nextTick(applyFlash)
  },
})
</script>

<template>
  <div ref="outerBox" class="markdown-preview-frame" @mouseleave="hideCopySvg">
    <!-- eslint-disable vue/no-v-html -- the HTML is sanitized with DOMPurify in renderMarkdown -->
    <article
      ref="container"
      class="markdown-preview"
      data-testid="markdown-preview"
      @click="onClick"
      @pointerover="onPointerOver"
      @scroll.passive="onScroll"
      v-html="html"
    />
    <!-- the viewers move along when the text is rendered again: a new holder, the same key -->
    <template v-for="slot in modelSlots" :key="slot.key">
      <Teleport v-if="modelResource(slot.resourceId)" :to="slot.el">
        <ModelPreview
          :resource="modelResource(slot.resourceId)!"
          :alt="slot.alt"
          :model-key="`${previewId} ${slot.key}`"
          :scroller="container"
        />
      </Teleport>
    </template>
    <CopySvgButton
      v-if="svgImage"
      :resource="svgImage.resource"
      class="markdown-preview__copy-svg"
      :style="{ top: `${svgImage.top}px`, right: `${svgImage.right}px` }"
    />
  </div>
</template>

<style>
.markdown-preview-frame {
  position: relative;
  height: 100%;
}
.markdown-preview__model {
  display: block;
}
.markdown-preview__copy-svg {
  position: absolute;
  z-index: 1;
}
/* stylelint-disable color-no-hex -- the highlight of ==marks==, which is not in the theme */
.markdown-preview {
  position: relative;
  height: 100%;
  overflow-y: auto;
  padding: var(--app-space-2) var(--app-space-6) var(--app-space-8);

  /* the variables of preview.css, from the Vuetify theme */
  --md-primary: rgb(var(--v-theme-primary));
  --md-error: rgb(var(--v-theme-error));
  --md-mark-background: #fff3a8;
  --md-on-surface-rgb: var(--v-theme-on-surface);
  --md-border-color-rgb: var(--v-border-color);
  --md-code-annotation: rgb(var(--v-theme-code-annotation));
  --md-code-attribute: rgb(var(--v-theme-code-attribute));
  --md-code-background: rgb(var(--v-theme-code-code-background));
  --md-code-comment: rgb(var(--v-theme-code-comment));
  --md-code-constant: rgb(var(--v-theme-code-constant));
  --md-code-deleted: rgb(var(--v-theme-code-deleted));
  --md-code-function: rgb(var(--v-theme-code-function));
  --md-code-heading: rgb(var(--v-theme-code-heading));
  --md-code-inserted: rgb(var(--v-theme-code-inserted));
  --md-code-keyword: rgb(var(--v-theme-code-keyword));
  --md-code-number: rgb(var(--v-theme-code-number));
  --md-code-property: rgb(var(--v-theme-code-property));
  --md-code-string: rgb(var(--v-theme-code-string));
  --md-code-tag: rgb(var(--v-theme-code-tag));
  --md-code-text: rgb(var(--v-theme-code-text));
  --md-code-url: rgb(var(--v-theme-code-url));
}
.v-theme--dark .markdown-preview {
  --md-mark-background: #6b5a00;
}
@keyframes markdown-preview-flash {
  from {
    background-color: rgba(var(--v-theme-primary), 0.22);
  }
  to {
    background-color: transparent;
  }
}
@keyframes markdown-preview-flash-removed {
  from {
    background-color: rgba(var(--v-theme-primary), 0.9);
  }
  to {
    background-color: transparent;
  }
}
.markdown-preview__flash.markdown-preview__flash--removed {
  animation-name: markdown-preview-flash-removed;
}
.markdown-preview__flash {
  position: absolute;
  inset-inline: 0;
  pointer-events: none;
  animation: markdown-preview-flash 2s ease-in forwards;
}
</style>
