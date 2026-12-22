import { shallowRef } from 'vue'
import type { Ref } from 'vue'

import type { ResourceModel } from '@/api'
import { isSvg } from '@/services/icons'
import { useTreeStore } from '@/stores/tree'

/** Space between the corner of the image and the button. */
const BUTTON_INSET = 8

/**
 * The button to copy an SVG image of a rendered page. There is one for the page, at the top right
 * corner of the image under the pointer or with the keyboard's focus. `outer` is the box around
 * the page and the button; the button has the class `buttonClass`.
 *
 * The button comes after the page in the document, so Tab is led here: from the image to its
 * button, and from there to what follows the image.
 */
export function useSvgButton(outer: Ref<HTMLElement | null>, buttonClass: string) {
  const tree = useTreeStore()
  /** The image and the place of its button, in `outer`. */
  const shown = shallowRef<{ resource: ResourceModel; top: number; right: number } | null>(null)
  let image: HTMLImageElement | null = null

  function hide(): void {
    image = null
    shown.value = null
  }

  /** The file of an image, if it is an SVG. */
  function svgOf(img: HTMLImageElement | null | undefined): ResourceModel | undefined {
    const item = tree.get(img?.dataset.resourceId ?? '')
    return item?.type === 'resource' && isSvg(item) ? item : undefined
  }

  /** Places the button again, after the page moved or was rendered. */
  function place(): void {
    if (!image) return
    const resource = svgOf(image)
    if (!image.isConnected || !outer.value || !resource) return hide()
    const frame = outer.value.getBoundingClientRect()
    const box = image.getBoundingClientRect()
    if (box.bottom < frame.top || box.top > frame.bottom) return hide()
    shown.value = {
      resource,
      // stays in view while the top of a tall image is scrolled away
      top: Math.max(box.top, frame.top) - frame.top + BUTTON_INSET,
      right: frame.right - box.right + BUTTON_INSET,
    }
  }

  function show(img: HTMLImageElement): void {
    if (img === image) return
    image = img
    place()
  }

  const button = () => outer.value?.querySelector<HTMLElement>(`.${buttonClass}`)

  /** What takes the focus for an image: the link around it, or the image itself (`tabindex`). */
  const focusTarget = (img: HTMLImageElement) => img.closest<HTMLElement>('a[href]') ?? img

  /** The keyboard is on the image or its button, which then stays without the pointer. */
  function hasKeyboard(): boolean {
    const active = document.activeElement
    if (!image || !active?.matches(':focus-visible')) return false
    return active === button() || active === focusTarget(image)
  }

  function onPointerOver(event: PointerEvent): void {
    const img = (event.target as HTMLElement).closest<HTMLImageElement>('img[data-resource-id]')
    if (img && svgOf(img)) show(img)
    else onPointerLeave()
  }

  function onPointerLeave(): void {
    if (!hasKeyboard()) hide()
  }

  function onFocusIn(event: FocusEvent): void {
    const target = event.target as HTMLElement
    // not after a click: the pointer shows the button by itself
    if (!target.matches('img, a') || !target.matches(':focus-visible')) return
    const img = target.matches('img') ? target : target.querySelector('img[data-resource-id]')
    if (!(img instanceof HTMLImageElement) || !svgOf(img)) return
    img.scrollIntoView({ block: 'nearest' })
    show(img)
  }

  function onFocusOut(event: FocusEvent): void {
    // still active: the window lost the focus, and gets it back at the same place
    if (!image || document.activeElement === event.target) return
    const from = event.target as HTMLElement
    if (from !== focusTarget(image) && !button()?.contains(from)) return
    if (event.relatedTarget !== focusTarget(image) && event.relatedTarget !== button()) hide()
  }

  /** Tab on the image goes to its button. */
  function onPageKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab' || event.shiftKey || !image || !shown.value) return
    if (event.target !== focusTarget(image)) return
    event.preventDefault()
    button()?.focus()
  }

  /** Shift+Tab on the button goes back to the image, Tab to what comes after the image. */
  function onButtonKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab' || !image) return
    // without preventDefault, the browser goes on from the image
    if (event.shiftKey) event.preventDefault()
    focusTarget(image).focus()
  }

  /** Lets the keyboard reach the SVG images, but for those in a link, which it reaches already. */
  function makeFocusable(images: Iterable<HTMLImageElement>): void {
    for (const img of images) {
      if (svgOf(img) && !img.closest('a[href]')) img.tabIndex = 0
      else img.removeAttribute('tabindex')
    }
  }

  return {
    shown,
    place,
    makeFocusable,
    onPointerOver,
    onPointerLeave,
    onFocusIn,
    onFocusOut,
    onPageKeydown,
    onButtonKeydown,
  }
}
