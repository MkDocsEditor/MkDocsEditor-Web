<script setup lang="ts">
import { ref } from 'vue'

import { useAuthApi } from '@/api'
import type { AccountInfo } from '@/api'
import AppDialog from '@/components/common/AppDialog.vue'
import PatternPad from '@/components/kiosk/PatternPad.vue'
import { authErrorText } from '@/services/authErrors'
import { PATTERN_MIN_DOTS, samePattern } from '@/services/kiosk'
import { useNotifyStore } from '@/stores/notify'
import { ReauthCancelled, useReauthStore } from '@/stores/reauth'

/** The pattern that switches a shared kiosk screen to this account. */
const props = defineProps<{ account: AccountInfo }>()
const emit = defineEmits<{ changed: [] }>()

const api = useAuthApi()
const reauth = useReauthStore()
const notify = useNotifyStore()

const dialog = ref(false)
/** The first drawing, to compare the second one with. */
const first = ref<number[] | null>(null)
const message = ref('')
const wrong = ref(false)
const busy = ref(false)
const pad = ref<InstanceType<typeof PatternPad> | null>(null)

function start(): void {
  first.value = null
  message.value = ''
  wrong.value = false
  dialog.value = true
}

async function drawn(pattern: number[]): Promise<void> {
  wrong.value = false
  if (!first.value) {
    if (pattern.length < PATTERN_MIN_DOTS) {
      message.value = `Connect at least ${PATTERN_MIN_DOTS} dots.`
      wrong.value = true
      return
    }
    first.value = pattern
    message.value = ''
    pad.value?.reset()
    return
  }
  if (!samePattern(first.value, pattern)) {
    first.value = null
    message.value = 'The patterns differ. Please start again.'
    wrong.value = true
    return
  }
  busy.value = true
  try {
    await reauth.run(() => api.setKioskPattern(pattern))
    dialog.value = false
    notify.success('Kiosk pattern saved')
    emit('changed')
  } catch (e) {
    if (e instanceof ReauthCancelled) return
    first.value = null
    message.value = authErrorText(e)
    wrong.value = true
  } finally {
    busy.value = false
  }
}

async function removePattern(): Promise<void> {
  busy.value = true
  try {
    await reauth.run(() => api.deleteKioskPattern())
    notify.success('Kiosk pattern removed')
    emit('changed')
  } catch (e) {
    if (!(e instanceof ReauthCancelled)) notify.error(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <v-card title="Kiosk pattern" data-testid="kiosk-pattern-card">
    <v-card-text>
      <p>
        On a shared screen (a kiosk), you switch to your account by drawing this pattern. After
        about two minutes without use, the screen goes back to the kiosk.
      </p>
      <p class="mt-2 text-medium-emphasis" data-testid="kiosk-pattern-state">
        {{ props.account.kioskPattern ? 'A pattern is set.' : 'No pattern yet.' }}
      </p>
    </v-card-text>
    <v-card-actions>
      <v-btn
        :text="props.account.kioskPattern ? 'Change pattern' : 'Set pattern'"
        :disabled="busy"
        data-testid="kiosk-pattern-set"
        @click="start"
      />
      <v-btn
        v-if="props.account.kioskPattern"
        text="Remove"
        color="error"
        :disabled="busy"
        data-testid="kiosk-pattern-remove"
        @click="removePattern"
      />
    </v-card-actions>

    <AppDialog v-model="dialog" size="small" data-testid="kiosk-pattern-dialog">
      <v-card :title="first ? 'Draw it again' : 'Draw a pattern'">
        <v-card-text class="d-flex flex-column align-center ga-4">
          <p>
            {{
              first
                ? 'Draw the same pattern once more.'
                : `Connect at least ${PATTERN_MIN_DOTS} dots. Avoid simple shapes like a line or an L.`
            }}
          </p>
          <PatternPad ref="pad" :disabled="busy" :error="wrong" @complete="drawn" />
          <p
            class="pattern-message"
            :class="{ 'text-error': wrong }"
            role="status"
            data-testid="kiosk-pattern-message"
          >
            {{ message }}
          </p>
        </v-card-text>
        <v-card-actions>
          <v-spacer />
          <v-btn text="Cancel" @click="dialog = false" />
        </v-card-actions>
      </v-card>
    </AppDialog>
  </v-card>
</template>

<style scoped>
.pattern-message {
  min-height: 1.5em;
  text-align: center;
}
</style>
