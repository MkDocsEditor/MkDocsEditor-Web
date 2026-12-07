<script setup lang="ts">
import { mdiCheck, mdiFileDocumentOutline, mdiFolderOutline } from '@mdi/js'
import { computed, ref } from 'vue'

import UserAvatar from '@/components/common/UserAvatar.vue'
import { ancestorsOf } from '@/services/treeIndex'
import { useAuthStore } from '@/stores/auth'
import type { Audience, AudienceItem } from '@/stores/feedAudiences'
import { useFeedAudiencesStore } from '@/stores/feedAudiences'
import { useTreeStore } from '@/stores/tree'

/**
 * Whom What's going on shows the changes of a folder or page to: what its folder gives, everyone,
 * or some people (none is nobody). Each tap saves. Read-only for readers. Lives in a popover at the avatars, a
 * bottom sheet on a phone, or the sheet the item's menu opens.
 */
const props = defineProps<{ item: AudienceItem }>()

const audiences = useFeedAudiencesStore()
const tree = useTreeStore()
const auth = useAuthStore()

type Choice = 'inherit' | 'everyone' | 'people'

/** What was tapped last while it saves, so the controls don't jump back meanwhile. */
const pending = ref<Audience | null | undefined>(undefined)
const busy = ref(false)

const canChange = computed(() => audiences.canChangeItem(props.item))
const own = computed(() =>
  pending.value === undefined ? audiences.ownSetting(props.item.id) : (pending.value ?? undefined),
)
const inherited = computed(() => audiences.inherited(props.item))
const choice = computed<Choice>(() =>
  own.value === undefined ? 'inherit' : own.value === 'everyone' ? 'everyone' : 'people',
)
/** What applies now: the own setting, or what the folder gives. */
const effective = computed<Audience>(() => own.value ?? inherited.value.audience)

/** The path of an item without the root, as the tree shows it: `MIC Orga/Markus`. */
const pathOf = (item: AudienceItem) =>
  [...ancestorsOf(tree.index, item.id).slice(1), item].map((s) => s.name).join('/')
const path = computed(() => pathOf(props.item).split('/').join(' / '))

/** What Inherit gives, and from where: `From MIC Orga/Markus: Markus, Anna`. */
const inheritedText = computed(() => {
  const { audience, from } = inherited.value
  const what = audiences.describe(audience)
  return from && tree.index.parents.has(from.id)
    ? `From ${pathOf(from)}: ${what}`
    : `From the wiki: ${what.toLowerCase()}`
})

const people = computed(() => audiences.accounts)
const isShown = (accountId: string) =>
  effective.value === 'everyone' || effective.value.includes(accountId)

async function save(next: Audience | null): Promise<void> {
  if (!canChange.value) return
  pending.value = next
  busy.value = true
  try {
    await audiences.set(props.item, next)
  } finally {
    pending.value = undefined
    busy.value = false
  }
}

function choose(next: Choice | null): void {
  if (next === null || next === choice.value) return
  if (next === 'inherit') void save(null)
  else if (next === 'everyone') void save('everyone')
  else {
    // starts with what it got so far; from everyone, with this account
    const start = inherited.value.audience
    const me = people.value.find((p) => p.accountId === auth.user?.id) ?? people.value[0]
    void save(start !== 'everyone' ? [...start] : me?.accountId ? [me.accountId] : [])
  }
}

/** Shows the changes to one person more or less; without anyone, to nobody. */
function toggle(accountId: string): void {
  if (choice.value !== 'people' || effective.value === 'everyone') return
  const ids = effective.value
  void save(ids.includes(accountId) ? ids.filter((id) => id !== accountId) : [...ids, accountId])
}
</script>

<template>
  <div class="feed-audience-editor" data-testid="feed-audience-editor">
    <div class="px-4 pt-4 pb-2">
      <div class="text-title-medium">Activity shown to</div>
      <div class="d-flex align-center ga-1 text-body-small text-medium-emphasis">
        <v-icon
          :icon="item.type === 'section' ? mdiFolderOutline : mdiFileDocumentOutline"
          size="14"
        />
        <span class="text-truncate">{{ path }}</span>
      </div>
    </div>

    <template v-if="canChange">
      <div class="px-4">
        <v-btn-toggle
          :model-value="choice"
          mandatory
          border
          divided
          density="comfortable"
          color="primary"
          :disabled="busy"
          class="feed-audience-editor__choice"
          data-testid="feed-audience-choice"
          @update:model-value="choose"
        >
          <v-btn value="inherit" data-testid="feed-audience-inherit">Inherit</v-btn>
          <v-btn value="everyone" data-testid="feed-audience-everyone">Everyone</v-btn>
          <v-btn value="people" data-testid="feed-audience-people">People</v-btn>
        </v-btn-toggle>
        <div
          class="text-body-small text-medium-emphasis text-truncate pt-2"
          :title="inheritedText"
          data-testid="feed-audience-inherited"
        >
          {{ inheritedText }}
        </div>
      </div>
      <div class="px-2 pt-2" data-testid="feed-audience-accounts">
        <v-chip
          v-for="person in people"
          :key="person.accountId"
          :variant="isShown(person.accountId!) ? 'tonal' : 'outlined'"
          :color="isShown(person.accountId!) ? 'primary' : undefined"
          :disabled="choice !== 'people' || busy"
          :aria-pressed="isShown(person.accountId!)"
          class="ma-1"
          data-testid="feed-audience-account"
          @click="toggle(person.accountId!)"
        >
          <template #prepend>
            <UserAvatar
              :name="person.displayName"
              :color="person.color"
              :account-id="person.accountId"
              :avatar="person.avatar"
              :size="24"
              class="feed-audience-editor__avatar"
            />
          </template>
          {{ person.displayName }}
          <template v-if="isShown(person.accountId!)" #append>
            <v-icon :icon="mdiCheck" size="16" class="ms-1" />
          </template>
        </v-chip>
        <div
          v-if="effective !== 'everyone' && effective.length === 0"
          class="px-1 pt-1 text-body-small text-medium-emphasis"
          data-testid="feed-audience-nobody-text"
        >
          Nobody sees the activity.
        </div>
      </div>
    </template>
    <!-- readers: who, and where it comes from -->
    <div v-else class="px-4 text-body-medium" data-testid="feed-audience-readonly">
      {{ audiences.describe(effective) }}
      <span v-if="own === undefined && inherited.from" class="text-medium-emphasis">
        · from {{ pathOf(inherited.from) }}
      </span>
    </div>

    <div class="px-4 pt-2 pb-4 text-body-small text-medium-emphasis">
      Pages stay readable and searchable for all.
    </div>
  </div>
</template>

<style scoped>
.feed-audience-editor__choice {
  display: flex;
  width: 100%;
}

.feed-audience-editor__choice :deep(.v-btn) {
  flex: 1 1 0;
  min-width: 0;
  text-transform: none;
}

.feed-audience-editor__avatar {
  margin-inline: calc(-1 * var(--app-space-1)) var(--app-space-2);
}
</style>
