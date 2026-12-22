<script setup lang="ts">
import { mdiUpload } from '@mdi/js'
import { computed, ref, watch } from 'vue'

import type { TreeItem } from '@/api'
import AppDialog from '@/components/common/AppDialog.vue'
import TreeBrowser from '@/components/tree/TreeBrowser.vue'
import { imageWidth } from '@/composables/preferences'
import { resourceKind } from '@/services/icons'
import { IMAGE_SIZES, naturalWidth, parseWidth, withWidth } from '@/services/imageSize'
import { resourceUrl } from '@/services/resources'
import { describeError } from '@/stores/notify'
import { useTreeStore } from '@/stores/tree'
import { useUploadsStore } from '@/stores/uploads'
import type { LinkSource } from '@/stores/uploads'

import { cleanUrl, escapeLinkText, markdownLink } from './markdown'

/**
 * Picks an image or file for the page: an existing one from anywhere in the wiki, a new upload
 * into a folder of choice (the page's folder by default), or a web address. Emits Markdown with
 * the right relative path: `![alt](path)` for images, `[name](path)` for other files. Images get
 * the width chosen here (`imageSize`), remembered for the next time.
 */
const props = defineProps<{
  documentId: string
  /** The selected text, which becomes the alt text. */
  selection: string
  /** Who inserts the links to uploaded files, for their registration. */
  linkSource?: () => LinkSource | null
}>()
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ insert: [snippets: string[]] }>()

const tree = useTreeStore()
const uploads = useUploadsStore()
const tab = ref<'wiki' | 'upload' | 'web'>('wiki')
const altText = ref('')
const imagesOnly = ref(true)
const browseSection = ref('')
const uploadSection = ref('')
const url = ref('')
const uploading = ref(false)
const uploadError = ref<unknown>(null)

const pageFolder = computed(() => tree.parentOf(props.documentId)?.id ?? tree.root?.id ?? '')

watch(
  open,
  (isOpen) => {
    if (!isOpen) return
    tab.value = 'wiki'
    altText.value = props.selection
    browseSection.value = pageFolder.value
    uploadSection.value = pageFolder.value
    url.value = ''
  },
  { immediate: true },
)

const imageFilter = (item: TreeItem) =>
  !imagesOnly.value || (item.type === 'resource' && resourceKind(item) === 'image')

const widthText = computed({
  get: () => (imageWidth.value > 0 ? String(imageWidth.value) : ''),
  set: (text: string) => (imageWidth.value = parseWidth(text)),
})

/** `markdown` of an image at `source` with the chosen width, if it is wider. */
async function sized(markdown: string, source: () => string | Blob): Promise<string> {
  const width = imageWidth.value
  if (!markdown.startsWith('![') || width <= 0) return markdown
  return withWidth(markdown, width, await naturalWidth(source()))
}

const inserting = ref(false)

async function pick(item: TreeItem): Promise<void> {
  if (inserting.value) return
  inserting.value = true
  try {
    const markdown = markdownLink(tree, props.documentId, item, { text: altText.value })
    emit('insert', [await sized(markdown, () => resourceUrl(item.id))])
    open.value = false
  } finally {
    inserting.value = false
  }
}

const uploadPath = computed(() => tree.folderLabel(uploadSection.value))
const fileInput = ref<HTMLInputElement | null>(null)

async function onFilesChosen(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (files.length === 0) return
  uploading.value = true
  uploadError.value = null
  try {
    const created = await uploads.stage(uploadSection.value, files, props.linkSource?.())
    const text = files.length === 1 ? altText.value : ''
    emit(
      'insert',
      await Promise.all(
        created.map((resource, i) =>
          sized(markdownLink(tree, props.documentId, resource, { text }), () => files[i]!),
        ),
      ),
    )
    open.value = false
  } catch (error) {
    uploadError.value = error
  } finally {
    uploading.value = false
  }
}

const webValid = computed(() => url.value.trim() !== '')
async function insertWeb(): Promise<void> {
  if (!webValid.value || inserting.value) return
  const address = cleanUrl(url.value)
  const alt = escapeLinkText(
    altText.value.trim() || url.value.trim().split(/[/?#]/).filter(Boolean).pop() || 'image',
  )
  inserting.value = true
  try {
    emit('insert', [await sized(`![${alt}](${address})`, () => address)])
    open.value = false
  } finally {
    inserting.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="medium" scrollable>
    <v-card data-testid="resource-picker">
      <v-card-title>Insert image or file</v-card-title>
      <v-tabs v-model="tab" class="px-4">
        <v-tab value="wiki" data-testid="resource-tab-wiki">In the wiki</v-tab>
        <v-tab value="upload" data-testid="resource-tab-upload">Upload</v-tab>
        <v-tab value="web" data-testid="resource-tab-web">Web address</v-tab>
      </v-tabs>
      <v-card-text class="resource-picker__body">
        <v-alert
          v-if="uploadError"
          type="error"
          role="alert"
          class="mb-4"
          title="Upload failed"
          :text="describeError(uploadError)"
          data-testid="picker-upload-error"
        />
        <v-text-field
          v-model="altText"
          label="Description (alt text)"
          placeholder="From the file name"
          persistent-placeholder
          hide-details
          class="mb-2"
          data-testid="resource-alt"
        />
        <div class="resource-picker__size mb-2" data-testid="resource-size">
          <span class="text-body-medium">Image size</span>
          <v-btn-group density="compact" variant="outlined" divided>
            <v-btn
              v-for="size in IMAGE_SIZES"
              :key="size.width"
              :active="imageWidth === size.width"
              :aria-pressed="imageWidth === size.width"
              color="primary"
              :data-testid="`resource-size-${size.label.toLowerCase()}`"
              @click="imageWidth = size.width"
            >
              {{ size.label }}
            </v-btn>
          </v-btn-group>
          <v-text-field
            v-model="widthText"
            label="Width"
            suffix="px"
            inputmode="numeric"
            placeholder="Own size"
            persistent-placeholder
            density="compact"
            hide-details
            class="resource-picker__width"
            data-testid="resource-width"
          />
        </div>
        <p class="text-body-small text-medium-emphasis mb-2">
          Only limits images that are wider; smaller ones keep their size.
        </p>
        <template v-if="tab === 'wiki'">
          <v-switch
            v-model="imagesOnly"
            label="Images only"
            density="compact"
            color="primary"
            hide-details
            class="mb-1"
            data-testid="resource-images-only"
          />
          <TreeBrowser
            v-model:section="browseSection"
            :types="['resource']"
            :filter="imageFilter"
            search-placeholder="Search files…"
            @pick="pick"
          />
        </template>
        <template v-else-if="tab === 'upload'">
          <p class="text-body-medium mb-2">
            Upload into <strong data-testid="upload-target">{{ uploadPath }}</strong>
          </p>
          <v-btn
            :prepend-icon="mdiUpload"
            color="primary"
            variant="flat"
            :loading="uploading"
            class="mb-4"
            data-testid="resource-choose-files"
            @click="fileInput?.click()"
          >
            Choose files
          </v-btn>
          <input
            ref="fileInput"
            type="file"
            multiple
            hidden
            aria-label="Choose files"
            data-testid="resource-file-input"
            @change="onFilesChosen"
          />
          <p class="text-body-small text-medium-emphasis mb-1">Pick another folder:</p>
          <TreeBrowser
            v-model:section="uploadSection"
            :types="[]"
            search-placeholder="Search folders…"
          />
        </template>
        <v-form v-else @submit.prevent="insertWeb">
          <v-text-field
            v-model="url"
            label="Image address"
            placeholder="https://"
            type="url"
            autofocus
            data-testid="resource-url"
          />
        </v-form>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="open = false">Cancel</v-btn>
        <v-btn
          v-if="tab === 'web'"
          color="primary"
          variant="flat"
          :disabled="!webValid"
          :loading="inserting"
          data-testid="resource-insert-web"
          @click="insertWeb"
        >
          Insert
        </v-btn>
      </v-card-actions>
    </v-card>
  </AppDialog>
</template>

<style scoped>
.resource-picker__body {
  min-height: 360px;
}
.resource-picker__size {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--app-space-2) var(--app-space-4);
}
.resource-picker__width {
  flex: 0 0 8rem;
}
</style>
