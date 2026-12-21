<script setup lang="ts">
import { mdiClose } from '@mdi/js'
import { ref, watch } from 'vue'

import { useApi } from '@/api'
import AppDialog from '@/components/common/AppDialog.vue'
import LoadError from '@/components/common/LoadError.vue'
import { linkedFromLabel, useLinkingPages } from '@/components/references/backlinks'
import { formatWhen } from '@/services/time'
import { useTreeStore } from '@/stores/tree'

/**
 * Two pages side by side, to merge them by hand: the page of this browser that the server gave
 * another name, and the one that had its name (`docs/offline-resources.md` section 12).
 */
const props = defineProps<{ mine: string; theirs: string }>()
const open = defineModel<boolean>({ required: true })

interface Side {
  id: string
  label: string
  path: string
  created: string
  text: string
}

const tree = useTreeStore()
const { pagesOf } = useLinkingPages('document')
const sides = ref<Side[]>([])
const loading = ref(false)
const error = ref<unknown>(null)

/** "Created by Anna 2 hours ago", or '' when the server has no history. */
async function createdBy(id: string): Promise<string> {
  try {
    const first = (await useApi().getHistory(id))?.at(-1)
    if (!first) return ''
    return `Created by ${first.author.displayName || first.author.name} ${formatWhen(first.time)}`
  } catch (e) {
    console.warn('mkdocseditor: could not load who created a page', e)
    return ''
  }
}

async function side(id: string, label: string): Promise<Side> {
  const [text, created] = await Promise.all([useApi().getDocumentContent(id), createdBy(id)])
  return { id, label, path: tree.path(id), created, text }
}

let loads = 0
async function load(): Promise<void> {
  const seq = ++loads
  loading.value = true
  error.value = null
  sides.value = []
  try {
    const loaded = await Promise.all([
      side(props.theirs, 'The other page'),
      side(props.mine, 'Your page'),
    ])
    if (seq === loads) sides.value = loaded
  } catch (e) {
    console.warn('mkdocseditor: could not load the pages to compare', e)
    if (seq === loads) error.value = e
  } finally {
    if (seq === loads) loading.value = false
  }
}
watch(
  () => [open.value, props.mine, props.theirs] as const,
  ([isOpen]) => {
    if (isOpen) void load()
  },
  { immediate: true },
)
</script>

<template>
  <AppDialog v-model="open" size="large" scrollable>
    <v-card data-testid="compare-pages">
      <v-toolbar density="comfortable" color="surface">
        <v-toolbar-title>Compare pages</v-toolbar-title>
        <v-btn :icon="mdiClose" aria-label="Close" @click="open = false" />
      </v-toolbar>
      <v-divider />
      <v-progress-linear v-if="loading" indeterminate />
      <v-card-text>
        <LoadError v-if="error" title="Could not load the pages" :error="error" @retry="load" />
        <div class="compare-pages">
          <section v-for="page in sides" :key="page.id" data-testid="compare-pages-side">
            <div class="d-flex align-center ga-2">
              <div class="flex-grow-1">
                <div class="text-title-medium">{{ page.label }}</div>
                <div class="text-body-medium">{{ page.path }}</div>
              </div>
              <v-btn
                size="small"
                variant="text"
                :to="{ name: 'document', params: { id: page.id } }"
                @click="open = false"
              >
                Open
              </v-btn>
            </div>
            <div class="text-body-small text-medium-emphasis">{{ page.created }}</div>
            <div class="text-body-small text-medium-emphasis">
              {{ linkedFromLabel(pagesOf(page.id)) }}
            </div>
            <pre class="compare-pages__text">{{ page.text }}</pre>
          </section>
        </div>
      </v-card-text>
    </v-card>
  </AppDialog>
</template>

<style scoped>
.compare-pages {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: var(--app-space-4);
}

.compare-pages__text {
  margin-top: var(--app-space-2);
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--app-font-mono);
}
</style>
