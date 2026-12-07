<script setup lang="ts">
import { mdiCheck, mdiFileDocumentOutline, mdiFolderOutline } from '@mdi/js'
import { computed, ref, watch } from 'vue'

import UserAvatar from '@/components/common/UserAvatar.vue'
import { ancestorsOf } from '@/services/treeIndex'
import { useAuthStore } from '@/stores/auth'
import type { Audience, AudienceItem } from '@/stores/feedAudiences'
import { lowerCased, useFeedAudiencesStore } from '@/stores/feedAudiences'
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

/**
 * People was tapped, but there is no one to start with (this account is unknown, or it inherits
 * nobody): nothing is sent until the first chip, so People never saves nobody by accident.
 */
const picking = ref(false)

const canChange = computed(() => audiences.canChangeItem(props.item))
/** The own setting as chosen last: still being sent, or what the server has. */
const own = computed(() => audiences.chosenSetting(props.item.id))
const inherited = computed(() => audiences.inherited(props.item))
const choice = computed<Choice>(() =>
  picking.value || (own.value !== undefined && own.value !== 'everyone')
    ? 'people'
    : own.value === 'everyone'
      ? 'everyone'
      : 'inherit',
)
/** What applies now: the own setting, or what the folder gives; none while picking. */
const effective = computed<Audience>(() =>
  picking.value ? [] : (own.value ?? inherited.value.audience),
)
// another device or tab changed it meanwhile: show that
watch(own, () => (picking.value = false))

/** The path of an item without the root, as the tree shows it: `MIC Orga/Markus`. */
const pathOf = (item: AudienceItem) =>
  [...ancestorsOf(tree.index, item.id).slice(1), item].map((s) => s.name).join('/')
const path = computed(() => pathOf(props.item).split('/').join(' / '))

/** What Inherit gives, and from where: `From MIC Orga/Markus: Markus, Anna`. */
const inheritedText = computed(() => {
  const { audience, from } = inherited.value
  const what = lowerCased(audiences.describe(audience))
  return from && tree.index.parents.has(from.id)
    ? `From ${pathOf(from)}: ${what}`
    : `From the wiki: ${what}`
})

const people = computed(() => audiences.accounts)
const isShown = (accountId: string) =>
  effective.value === 'everyone' || effective.value.includes(accountId)

function save(next: Audience | null): void {
  if (canChange.value) audiences.choose(props.item, next)
}

function choose(next: Choice | null): void {
  if (next === null || next === choice.value) return
  picking.value = false
  if (next === 'inherit') save(null)
  else if (next === 'everyone') save('everyone')
  else {
    // starts with what it got so far; from everyone, with this account
    const start = inherited.value.audience
    const me = people.value.find((p) => p.accountId === auth.user?.id)?.accountId
    const ids = start !== 'everyone' ? [...start] : me ? [me] : []
    if (ids.length > 0) save(ids)
    else picking.value = true
  }
}

/** Shows the changes to one person more or less; without anyone, to nobody. */
function toggle(accountId: string): void {
  if (choice.value !== 'people' || effective.value === 'everyone') return
  const ids = effective.value
  picking.value = false
  save(ids.includes(accountId) ? ids.filter((id) => id !== accountId) : [...ids, accountId])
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
          :disabled="choice !== 'people'"
          role="button"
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
          v-if="picking"
          class="px-1 pt-1 text-body-small text-medium-emphasis"
          data-testid="feed-audience-pick-text"
        >
          Choose the people.
        </div>
        <div
          v-else-if="effective !== 'everyone' && effective.length === 0"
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
