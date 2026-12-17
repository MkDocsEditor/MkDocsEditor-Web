<script setup lang="ts">
import { mdiCubeOutline, mdiFileOutline, mdiRotate3dVariant } from '@mdi/js'
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from 'vue'

import type { ResourceModel } from '@/api'
import { activeModels, closeModel, openModel } from '@/services/activeModels'
import { ModelError, isScad, loadModel, modelRevision } from '@/services/models'
import type { Mesh } from '@/services/stl'
import { modelStillUrl } from '@/services/thumbnails'

/** three.js is large: loaded only when a viewer opens. */
const StlViewer = defineAsyncComponent(() => import('@/components/resources/StlViewer.vue'))

/**
 * A 3D model in the preview of a page: a still (from the backend) until it is clicked, then
 * the viewer to turn it. Only a few viewers draw at a time (`activeModels`); one that scrolls
 * far out of view goes back to its still, which frees its WebGL context.
 */
const props = defineProps<{
  resource: ResourceModel
  /** The alt text of the image in the text, as the caption. */
  alt: string
  /** Unique among all viewers of the app. */
  modelKey: string
  /** The scrolling box around, to notice when the model is far out of view. */
  scroller?: HTMLElement | null
}>()

const root = ref<HTMLElement | null>(null)
const active = computed(() => activeModels.value.includes(props.modelKey))
const label = computed(() => props.alt || props.resource.name)

const stillUrl = ref<string | null>(null)
const stillFailed = ref(false)
/**
 * Changes when the model changes. Not the resource object: the tree loads again for changes of
 * any file, with new objects.
 */
const revision = computed(() => `${props.resource.id} ${modelRevision(props.resource)}`)

watch(
  [revision, () => props.resource.thumbnail],
  () => {
    const url = modelStillUrl(props.resource)
    stillFailed.value = false
    if (!url) {
      stillUrl.value = null
      return
    }
    const resource = props.resource
    url
      .then((u) => {
        if (resource === props.resource) stillUrl.value = u
      })
      .catch(() => {
        if (resource === props.resource) stillFailed.value = true
      })
  },
  { immediate: true },
)

const mesh = shallowRef<Mesh | null>(null)
const problem = ref<ModelError | null>(null)
const failed = ref(false)
const noWebGl = ref(false)
watch(
  [active, revision],
  async ([on], previous, onCleanup) => {
    problem.value = null
    failed.value = false
    if (!on) {
      mesh.value = null
      return
    }
    // A new revision of the model: the old one stays until the new one is there, so that the
    // viewer swaps it in place and keeps its view. On a failure it stays, with the message.
    const sameModel = previous?.[0] === true && previous[1]?.split(' ')[0] === props.resource.id
    if (!sameModel) mesh.value = null
    // closed (another one opened, scrolled away, gone) or a newer revision: no more download
    const download = new AbortController()
    onCleanup(() => download.abort())
    try {
      mesh.value = await loadModel(props.resource, { signal: download.signal })
    } catch (error) {
      if (download.signal.aborted) return
      if (error instanceof ModelError) problem.value = error
      else failed.value = true
    }
  },
  { immediate: true },
)

function open(event: Event): void {
  // a model image inside a link opens the viewer, not the link
  event.preventDefault()
  openModel(props.modelKey)
}

/** Far out of view: more than a screen above or below. */
let observer: IntersectionObserver | null = null
onMounted(() => {
  if (typeof IntersectionObserver === 'undefined' || !root.value) return
  observer = new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) closeModel(props.modelKey)
    },
    { root: props.scroller ?? null, rootMargin: '100% 0px' },
  )
  observer.observe(root.value)
})

onBeforeUnmount(() => {
  observer?.disconnect()
  closeModel(props.modelKey)
})
</script>

<template>
  <figure ref="root" class="model-preview" data-testid="model-preview">
    <div v-if="active" class="model-preview__active">
      <v-alert v-if="noWebGl" type="info" variant="tonal" data-testid="model-no-webgl">
        This browser cannot draw 3D models (no WebGL).
      </v-alert>
      <template v-else>
        <StlViewer v-if="mesh" :mesh="mesh" @failed="noWebGl = true" />
        <div v-else-if="!problem && !failed" class="model-preview__loading">
          <v-progress-circular indeterminate :aria-label="`Loading ${label}`" />
          <span v-if="isScad(resource)" class="text-body-small">Rendering with OpenSCAD …</span>
        </div>
        <!-- over the model shown before, when its new version failed -->
        <div v-if="problem || failed" :class="{ 'model-preview__banner': mesh }">
          <v-alert
            v-if="problem?.reason === 'render'"
            type="warning"
            variant="tonal"
            :title="`OpenSCAD could not render ${resource.name}`"
            data-testid="model-render-error"
          >
            <pre class="model-preview__error">{{ problem.message }}</pre>
          </v-alert>
          <v-alert v-else-if="problem" type="warning" variant="tonal" data-testid="model-problem">
            {{
              problem.reason === 'too-large'
                ? problem.message
                : `The model could not be read: ${problem.message}`
            }}
          </v-alert>
          <v-alert v-else type="warning" variant="tonal" data-testid="model-failed">
            The model could not be loaded.
          </v-alert>
        </div>
      </template>
    </div>
    <button
      v-else
      type="button"
      class="model-preview__still"
      :title="`Show ${label} in 3D`"
      data-testid="model-open"
      @click="open"
    >
      <img v-if="stillUrl && !stillFailed" :src="stillUrl" :alt="label" />
      <v-icon v-else :icon="mdiCubeOutline" size="64" class="model-preview__placeholder" />
      <span class="model-preview__hint">
        <v-icon :icon="mdiRotate3dVariant" size="18" />
        Show in 3D
      </span>
    </button>
    <figcaption class="model-preview__caption">
      <span>{{ label }}</span>
      <RouterLink
        :to="{ name: 'resource', params: { id: resource.id } }"
        class="model-preview__file"
        :title="`Open the page of ${resource.name}`"
        data-testid="model-file-link"
      >
        <v-icon :icon="mdiFileOutline" size="16" />
        {{ resource.name }}
      </RouterLink>
    </figcaption>
  </figure>
</template>

<style scoped>
.model-preview {
  display: block;
  margin: var(--app-space-2) 0;
  max-width: 640px;
}
.model-preview :deep(.stl-viewer) {
  height: 360px;
  min-height: 0;
}
.model-preview__still {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 160px;
  padding: 0;
  border: 0;
  border-radius: var(--md-sys-shape-corner-small);
  background: rgb(var(--v-theme-surface-light));
  cursor: pointer;
  overflow: hidden;
}
.model-preview__still img {
  display: block;
  max-width: 100%;
  max-height: 360px;
}
.model-preview__placeholder {
  opacity: 0.5;
}
.model-preview__hint {
  position: absolute;
  right: 8px;
  bottom: 8px;
  display: inline-flex;
  align-items: center;
  gap: var(--app-space-1);
  padding: var(--app-space-half) var(--app-space-2);
  border-radius: var(--md-sys-shape-corner-full);
  background: rgb(var(--v-theme-surface));
  color: rgb(var(--v-theme-on-surface));
  font-size: var(--md-sys-typescale-body-small-size);
}
.model-preview__active {
  position: relative;
}
.model-preview__banner {
  position: absolute;
  inset: auto var(--app-space-2) var(--app-space-2);
  max-height: calc(100% - 2 * var(--app-space-2));
  overflow: auto;
  background: rgb(var(--v-theme-surface));
  border-radius: var(--md-sys-shape-corner-extra-small);
}
.model-preview__loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--app-space-2);
  height: 360px;
  border-radius: var(--md-sys-shape-corner-small);
  background: rgb(var(--v-theme-surface-light));
}
.model-preview__error {
  white-space: pre-wrap;
  font-family: var(--app-font-mono);
  font-size: var(--md-sys-typescale-body-small-size);
  margin: 0;
}
.model-preview__caption {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--app-space-2);
  margin-top: var(--app-space-1);
  font-size: var(--md-sys-typescale-body-medium-size);
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.model-preview__file {
  display: inline-flex;
  align-items: center;
  gap: var(--app-space-half);
}
</style>
