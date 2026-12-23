<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { EXPIRY_FIELD_CHOICES, expiryTime, localDay } from '@/services/appTokens'
import type { ExpiryChoice } from '@/services/appTokens'

/**
 * When a token ends: no fixed end, in some days, or on a date. The model is the end as RFC 3339,
 * null without one, and undefined while a chosen date is missing or past.
 */
const props = withDefaults(
  defineProps<{ initial?: ExpiryChoice; initialDate?: string; max?: string; testid?: string }>(),
  { initial: 'none', initialDate: '', max: '', testid: 'expiry' },
)
const model = defineModel<string | null | undefined>()

/* eslint-disable vue/no-setup-props-reactivity-loss -- only what the field starts with */
const choice = ref<ExpiryChoice>(props.initial)
const date = ref(props.initialDate)
/* eslint-enable vue/no-setup-props-reactivity-loss */
const today = localDay(Date.now())
/** The latest day the server allows, if it says. */
const lastDay = computed(() => (props.max ? localDay(Date.parse(props.max)) : undefined))

const tooLate = computed(
  // eslint-disable-next-line sonarjs/strings-comparison -- both are days like 2026-12-22
  () => choice.value === 'date' && !!lastDay.value && date.value > lastDay.value,
)
const dateError = computed(() => {
  if (choice.value !== 'date') return ''
  if (expiryTime('date', date.value) === undefined) return 'Choose a day after today'
  return tooLate.value ? `At the latest ${lastDay.value}` : ''
})

watch(
  [choice, date],
  () => {
    model.value = tooLate.value ? undefined : expiryTime(choice.value, date.value)
  },
  { immediate: true },
)
</script>

<template>
  <div class="d-flex flex-column ga-2">
    <v-select
      v-model="choice"
      :items="EXPIRY_FIELD_CHOICES"
      label="Expires"
      hide-details
      :data-testid="testid"
    />
    <v-text-field
      v-if="choice === 'date'"
      v-model="date"
      type="date"
      label="Last day"
      :min="today"
      :max="lastDay"
      :error-messages="dateError"
      :data-testid="`${testid}-date`"
    />
  </div>
</template>
