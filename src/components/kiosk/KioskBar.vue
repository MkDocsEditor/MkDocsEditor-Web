<script setup lang="ts">
import { mdiAccountSwitch, mdiMonitorAccount } from '@mdi/js'
import { ref } from 'vue'

import UserAvatar from '@/components/common/UserAvatar.vue'
import KioskSwitchDialog from '@/components/kiosk/KioskSwitchDialog.vue'
import { backToKiosk, useKioskSession } from '@/composables/kioskSession'
import { useAuthStore } from '@/stores/auth'

/**
 * The kiosk part of the app bar: "Switch user" on the kiosk account; while a family member uses
 * the screen, who it is, plainly, and the way back. Warns before the screen goes back on its own.
 */
const auth = useAuthStore()
const { secondsLeft } = useKioskSession()
const switching = ref(false)
const leaving = ref(false)

async function leave(): Promise<void> {
  leaving.value = true
  await backToKiosk()
}
</script>

<template>
  <template v-if="auth.isKiosk">
    <v-menu v-if="auth.kioskAccount && auth.user">
      <template #activator="{ props }">
        <v-btn
          v-bind="props"
          variant="flat"
          color="tertiary"
          rounded="pill"
          class="kiosk-acting mr-2 text-none"
          :aria-label="`Using the screen as ${auth.displayName}`"
          data-testid="kiosk-acting"
        >
          <template #prepend>
            <UserAvatar
              :name="auth.displayName || auth.username"
              :color="auth.user.color || undefined"
              :account-id="auth.user.id"
              :avatar="auth.user.avatar"
              size="32"
              class="text-label-medium"
            />
          </template>
          {{ auth.displayName || auth.username }}
        </v-btn>
      </template>
      <v-list>
        <v-list-item
          :prepend-icon="mdiMonitorAccount"
          title="Back to the kiosk"
          :disabled="leaving"
          data-testid="kiosk-return"
          @click="leave"
        />
        <v-list-item
          :prepend-icon="mdiAccountSwitch"
          title="Switch to someone else"
          data-testid="kiosk-switch-other"
          @click="switching = true"
        />
      </v-list>
    </v-menu>
    <v-btn
      v-else
      :prepend-icon="mdiAccountSwitch"
      variant="outlined"
      rounded="pill"
      class="mr-2 text-none"
      data-testid="kiosk-switch"
      @click="switching = true"
    >
      Switch user
    </v-btn>

    <KioskSwitchDialog v-model="switching" />

    <v-snackbar
      :model-value="secondsLeft !== null"
      :timeout="-1"
      location="top"
      color="tertiary"
      data-testid="kiosk-warning"
    >
      Back to the kiosk in {{ secondsLeft }} s. Tap anywhere to stay
      {{ auth.displayName || auth.username }}.
    </v-snackbar>
  </template>
</template>

<style scoped>
.kiosk-acting {
  font-weight: 600;
}
</style>
