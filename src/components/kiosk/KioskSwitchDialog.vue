<script setup lang="ts">
import { mdiArrowLeft } from '@mdi/js'
import { computed, nextTick, ref, watch } from 'vue'

import { ApiError, useAuthApi } from '@/api'
import type { KioskUser } from '@/api'
import UserAvatar from '@/components/common/UserAvatar.vue'
import AppDialog from '@/components/common/AppDialog.vue'
import PatternPad from '@/components/kiosk/PatternPad.vue'
import { reloadAfterSwitch } from '@/composables/kioskSession'
import { authErrorText } from '@/services/authErrors'
import { useAuthStore } from '@/stores/auth'

/**
 * On a kiosk screen: pick a family member, then draw their pattern to use the screen as them.
 * Opens with the list of everybody who has a pattern.
 */
const open = defineModel<boolean>({ required: true })

const api = useAuthApi()
const auth = useAuthStore()

const users = ref<KioskUser[]>([])
const loading = ref(false)
const loadError = ref('')
const chosen = ref<KioskUser | null>(null)
const busy = ref(false)
const message = ref('')
const pad = ref<InstanceType<typeof PatternPad> | null>(null)

/** The family member the screen acts as now, not offered again. */
const current = computed(() => (auth.kioskAccount ? auth.user?.id : undefined))
const choices = computed(() => users.value.filter((u) => u.id !== current.value))

function lockedText(user: KioskUser): string {
  if (!user.lockedUntil) return ''
  const until = new Date(user.lockedUntil)
  if (until.getTime() <= Date.now()) return ''
  const time = until.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return `Locked until ${time}`
}

async function load(): Promise<void> {
  loading.value = true
  loadError.value = ''
  try {
    users.value = await api.kioskUsers()
  } catch (e) {
    loadError.value = authErrorText(e)
  } finally {
    loading.value = false
  }
}

watch(open, (isOpen) => {
  chosen.value = null
  message.value = ''
  if (isOpen) void load()
})

function choose(user: KioskUser): void {
  if (lockedText(user)) return
  chosen.value = user
  message.value = ''
}

async function submit(pattern: number[]): Promise<void> {
  const user = chosen.value
  if (!user || busy.value) return
  busy.value = true
  message.value = ''
  try {
    await api.kioskSwitch(user.id, pattern)
    reloadAfterSwitch()
  } catch (e) {
    busy.value = false
    pad.value?.reset(true)
    if (!(e instanceof ApiError)) {
      message.value = authErrorText(e)
      return
    }
    if (e.code === 'invalid-pattern') {
      const left = Number(e.details.triesLeft)
      message.value = Number.isFinite(left)
        ? `Wrong pattern. ${left} ${left === 1 ? 'try' : 'tries'} left.`
        : 'Wrong pattern.'
    } else if (e.code === 'pattern-locked') {
      const until = typeof e.details.lockedUntil === 'string' ? e.details.lockedUntil : null
      user.lockedUntil = until
      message.value = until
        ? `Too many wrong patterns. ${lockedText(user)}.`
        : 'Too many wrong patterns. Try again later.'
    } else if (e.code === 'second-factor-setup-required') {
      message.value = `${user.displayName} has to set up a second factor first, on their own device.`
    } else {
      message.value = authErrorText(e)
    }
  }
}

async function back(): Promise<void> {
  chosen.value = null
  message.value = ''
  await nextTick()
}
</script>

<template>
  <AppDialog v-model="open" size="medium" data-testid="kiosk-switch-dialog">
    <v-card>
      <v-card-title class="d-flex align-center ga-2">
        <v-btn
          v-if="chosen"
          :icon="mdiArrowLeft"
          variant="text"
          aria-label="Back"
          data-testid="kiosk-switch-back"
          @click="back"
        />
        {{ chosen ? chosen.displayName : 'Who are you?' }}
      </v-card-title>

      <v-card-text v-if="!chosen">
        <v-progress-linear v-if="loading" indeterminate />
        <v-alert v-else-if="loadError" type="error" variant="tonal" :text="loadError" />
        <p v-else-if="choices.length === 0" data-testid="kiosk-switch-empty">
          Nobody can switch here yet. Set a kiosk pattern under Settings › Security on your own
          device first.
        </p>
        <div v-else class="kiosk-users">
          <button
            v-for="user in choices"
            :key="user.id"
            type="button"
            class="kiosk-user"
            :disabled="!!lockedText(user)"
            :data-testid="`kiosk-user-${user.id}`"
            @click="choose(user)"
          >
            <UserAvatar
              :name="user.displayName"
              :color="user.color || undefined"
              :account-id="user.id"
              :avatar="user.avatar"
              size="72"
              class="text-headline-small"
            />
            <span class="text-title-medium">{{ user.displayName }}</span>
            <span v-if="lockedText(user)" class="text-body-small text-error">{{
              lockedText(user)
            }}</span>
          </button>
        </div>
      </v-card-text>

      <v-card-text v-else class="d-flex flex-column align-center ga-4">
        <p>Draw your pattern.</p>
        <PatternPad
          ref="pad"
          :disabled="busy || !!lockedText(chosen)"
          :label="`Pattern of ${chosen.displayName}`"
          @complete="submit"
        />
        <p
          class="kiosk-message"
          :class="{ 'text-error': message }"
          role="status"
          data-testid="kiosk-switch-message"
        >
          {{ message }}
        </p>
      </v-card-text>

      <v-card-actions>
        <v-spacer />
        <v-btn text="Cancel" data-testid="kiosk-switch-cancel" @click="open = false" />
      </v-card-actions>
    </v-card>
  </AppDialog>
</template>

<style scoped>
.kiosk-users {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: var(--app-space-4);
}
.kiosk-user {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--app-space-2);
  padding: var(--app-space-4) var(--app-space-1);
  border-radius: var(--md-sys-shape-corner-large);
}
.kiosk-user:hover:not(:disabled),
.kiosk-user:focus-visible {
  background: rgba(var(--v-theme-on-surface), 0.06);
}
.kiosk-user:disabled {
  opacity: 0.5;
}
.kiosk-message {
  min-height: 1.5em;
  text-align: center;
}
</style>
