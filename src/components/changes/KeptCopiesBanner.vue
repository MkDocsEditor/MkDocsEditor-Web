<script setup lang="ts">
import {
  mdiClose,
  mdiContentCopy,
  mdiDeleteOutline,
  mdiDownload,
  mdiFileRestoreOutline,
} from '@mdi/js'
import { ref, watch } from 'vue'

import AppDialog from '@/components/common/AppDialog.vue'
import ConfirmDialog from '@/components/common/ConfirmDialog.vue'
import { copyText, downloadBytes, downloadText } from '@/services/clipboard'
import { formatDate } from '@/services/time'
import { useNotifyStore } from '@/stores/notify'
import { discardKeptCopy, keptCopiesOf } from '@/sync/localCopies'
import type { KeptCopyText } from '@/sync/localCopies'

/**
 * "Kept copies": texts of this page that were set aside in this browser instead of merged (a new
 * version of the page could not take them in, or the server refused them from this account).
 * Each can be viewed, copied, downloaded or discarded.
 */
const props = defineProps<{
  documentId: string
  /** The file name of the page, for downloads. */
  name: string
  /** Which texts the page still takes in by itself (`SessionStatus.takesIn`): they are not shown. */
  takesIn?: string | null
  /** Read the copies again when this changes (the session's `keptVersion` and `leftTexts`). */
  refresh?: unknown
}>()

const copies = ref<KeptCopyText[]>([])
const viewing = ref<KeptCopyText | null>(null)
const discarding = ref<KeptCopyText | null>(null)
const notify = useNotifyStore()

/** Counts the loads: only the newest one shows, so a slow older one cannot bring back a copy. */
let loads = 0

async function load(): Promise<void> {
  const seq = ++loads
  try {
    const found = await keptCopiesOf(props.documentId, props.takesIn)
    if (seq === loads) copies.value = found
  } catch (error) {
    console.error('mkdocseditor: could not read the kept copies', error)
  }
}
watch(() => [props.documentId, props.takesIn, props.refresh], load, { immediate: true })

const when = (copy: KeptCopyText) => formatDate(new Date(copy.savedAt).toISOString())

async function copy(kept: KeptCopyText): Promise<void> {
  if (kept.text === null) return
  if (await copyText(kept.text)) notify.success('Copied the kept text.')
  else notify.error('The browser did not allow copying. Download the text instead.')
}

function download(kept: KeptCopyText): void {
  const stamp = new Date(kept.savedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-')
  const base = (props.name.split('/').pop() ?? props.name).replace(/\.md$/, '')
  if (kept.text === null) downloadBytes(`${base} (damaged ${stamp}).automerge`, kept.bytes)
  else downloadText(`${base} (kept ${stamp}).md`, kept.text)
}

async function discard(kept: KeptCopyText): Promise<void> {
  try {
    await discardKeptCopy(props.documentId, kept.key)
  } catch (error) {
    console.error('mkdocseditor: could not discard a kept copy', error)
    notify.error('Could not discard the kept copy.')
  }
  if (viewing.value?.key === kept.key) viewing.value = null
  await load()
}

const viewOpen = ref(false)
const discardOpen = ref(false)
watch(viewing, (copy) => (viewOpen.value = copy !== null))
watch(viewOpen, (open) => {
  if (!open) viewing.value = null
})
function askDiscard(kept: KeptCopyText): void {
  discarding.value = kept
  discardOpen.value = true
}
</script>

<template>
  <v-alert
    v-if="copies.length > 0"
    type="warning"
    variant="tonal"
    density="compact"
    :icon="mdiFileRestoreOutline"
    class="mb-2"
    data-testid="kept-copies"
  >
    <div class="text-body-medium">
      Kept copies: your text of this page that could not be merged or sent, kept in this browser.
      Copy or download what you need, then discard it.
    </div>
    <div v-for="kept in copies" :key="kept.key" class="kept-copy" data-testid="kept-copy">
      <span class="flex-grow-1">
        From {{ when(kept) }}{{ kept.text === null ? ', damaged: it cannot be shown' : '' }}
      </span>
      <v-btn
        v-if="kept.text !== null"
        variant="text"
        size="small"
        data-testid="kept-view"
        @click="viewing = kept"
      >
        View
      </v-btn>
      <v-btn
        v-if="kept.text !== null"
        variant="text"
        size="small"
        :prepend-icon="mdiContentCopy"
        data-testid="kept-copy-text"
        @click="copy(kept)"
      >
        Copy
      </v-btn>
      <v-btn
        variant="text"
        size="small"
        :prepend-icon="mdiDownload"
        data-testid="kept-download"
        @click="download(kept)"
      >
        Download
      </v-btn>
      <v-btn
        variant="text"
        size="small"
        :prepend-icon="mdiDeleteOutline"
        data-testid="kept-discard"
        @click="askDiscard(kept)"
      >
        Discard
      </v-btn>
    </div>
  </v-alert>

  <AppDialog v-model="viewOpen" size="medium" scrollable>
    <v-card v-if="viewing" data-testid="kept-dialog">
      <v-toolbar density="comfortable" color="surface">
        <v-toolbar-title>Kept copy from {{ when(viewing) }}</v-toolbar-title>
        <v-btn :icon="mdiClose" aria-label="Close" @click="viewOpen = false" />
      </v-toolbar>
      <v-divider />
      <v-card-text>
        <pre class="kept-text" data-testid="kept-text">{{ viewing.text }}</pre>
      </v-card-text>
      <v-divider />
      <v-card-actions>
        <v-btn :prepend-icon="mdiDeleteOutline" @click="askDiscard(viewing)">Discard</v-btn>
        <v-spacer />
        <v-btn :prepend-icon="mdiDownload" @click="download(viewing)">Download</v-btn>
        <v-btn :prepend-icon="mdiContentCopy" variant="flat" color="primary" @click="copy(viewing)">
          Copy
        </v-btn>
      </v-card-actions>
    </v-card>
  </AppDialog>

  <ConfirmDialog
    v-model="discardOpen"
    title="Discard the kept copy?"
    text="Its text is gone from this browser afterwards. The page itself does not change."
    confirm-text="Discard"
    danger
    @confirm="discarding && discard(discarding)"
  />
</template>

<style scoped>
.kept-copy {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--app-space-1);
}

.kept-text {
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--app-font-mono);
}
</style>
