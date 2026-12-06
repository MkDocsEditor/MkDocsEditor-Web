<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import AppDialog from '@/components/common/AppDialog.vue'
import UserAvatar from '@/components/common/UserAvatar.vue'
import type { SectionModel } from '@/api'
import { ancestorsOf } from '@/services/treeIndex'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useTreeStore } from '@/stores/tree'

/**
 * Who sees the changes of a folder in "What's going on": like the folder above, everyone, or only
 * some accounts. Opened from the menu of a folder by editors and admins; lives in the app shell.
 */
const audiences = useFeedAudiencesStore()
const tree = useTreeStore()

type Choice = 'inherit' | 'everyone' | 'only'
const choice = ref<Choice>('inherit')
const chosen = ref<string[]>([])
const busy = ref(false)

const open = computed({
  get: () => audiences.editing !== null,
  set: (value) => {
    if (!value) audiences.editing = null
  },
})
const folder = computed(() => audiences.editing)

/** Its path without the root, as the tree shows it: `MIC Orga/Markus`. */
function pathOf(section: SectionModel): string {
  return [...ancestorsOf(tree.index, section.id).slice(1), section].map((s) => s.name).join('/')
}

/** What the folder gets without its own setting. */
const inherited = computed(() => {
  const section = folder.value
  const parent = section && tree.index.parents.get(section.id)
  const above = parent ? tree.get(parent) : undefined
  return above?.type === 'section' && tree.index.parents.has(above.id)
    ? audiences.resolve(above)
    : { audience: 'everyone' as const, from: null }
})

const inheritedText = computed(() => {
  const { audience, from } = inherited.value
  return from
    ? `Inherited from ${pathOf(from)}: ${audiences.describe(audience)}`
    : 'Inherited: everyone'
})

watch(folder, (section) => {
  if (!section) return
  const own = audiences.ownSetting(section.id)
  choice.value = own === undefined ? 'inherit' : own === 'everyone' ? 'everyone' : 'only'
  const start = own ?? inherited.value.audience
  chosen.value = start === 'everyone' ? [] : [...start]
})

const canSave = computed(() => choice.value !== 'only' || chosen.value.length > 0)

async function save(): Promise<void> {
  const section = folder.value
  if (!section || !canSave.value || busy.value) return
  const own = audiences.ownSetting(section.id)
  busy.value = true
  try {
    let done = true
    if (choice.value === 'inherit') {
      if (own !== undefined) done = await audiences.set(section, null)
    } else {
      done = await audiences.set(section, choice.value === 'everyone' ? 'everyone' : chosen.value)
    }
    if (done) open.value = false
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="medium">
    <v-card v-if="folder" data-testid="feed-audience-dialog">
      <v-card-title class="text-wrap">Who sees changes in What’s going on</v-card-title>
      <v-card-subtitle>{{ pathOf(folder) }}</v-card-subtitle>
      <v-card-text>
        <p class="text-medium-emphasis mb-4">
          Pages stay visible and searchable for everyone. This only hides their changes in What’s
          going on.
        </p>
        <v-radio-group v-model="choice" hide-details data-testid="feed-audience-choice">
          <v-radio value="inherit" data-testid="feed-audience-inherit">
            <template #label>
              <div>
                <div>Like the folder above</div>
                <div class="text-body-small text-medium-emphasis">{{ inheritedText }}</div>
              </div>
            </template>
          </v-radio>
          <v-radio value="everyone" label="Everyone" data-testid="feed-audience-everyone" />
          <v-radio value="only" label="Only these accounts" data-testid="feed-audience-only" />
        </v-radio-group>
        <v-list
          v-if="choice === 'only'"
          density="compact"
          class="ms-6"
          data-testid="feed-audience-accounts"
        >
          <v-list-item
            v-for="account in audiences.accounts"
            :key="account.accountId"
            :title="account.displayName"
            data-testid="feed-audience-account"
            @click="
              chosen = chosen.includes(account.accountId!)
                ? chosen.filter((id) => id !== account.accountId)
                : [...chosen, account.accountId!]
            "
          >
            <template #prepend>
              <v-checkbox-btn
                :model-value="chosen.includes(account.accountId!)"
                :aria-label="account.displayName"
                tabindex="-1"
                class="me-2"
              />
              <UserAvatar
                :name="account.displayName"
                :color="account.color"
                :account-id="account.accountId"
                :avatar="account.avatar"
                :size="24"
                class="me-2"
              />
            </template>
          </v-list-item>
        </v-list>
        <p v-if="choice === 'only' && chosen.length === 0" class="text-error text-body-small ms-6">
          Choose at least one account.
        </p>
      </v-card-text>
      <v-card-actions>
        <v-spacer />
        <v-btn @click="open = false">Cancel</v-btn>
        <v-btn
          color="primary"
          variant="flat"
          :disabled="!canSave"
          :loading="busy"
          data-testid="feed-audience-save"
          @click="save"
        >
          Save
        </v-btn>
      </v-card-actions>
    </v-card>
  </AppDialog>
</template>
