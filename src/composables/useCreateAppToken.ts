import { ref } from 'vue'

import { useAuthApi } from '@/api'
import type { AppTokenScope, CreatedAppToken } from '@/api'
import { tokenNameRule } from '@/services/appTokens'
import { useNotifyStore } from '@/stores/notify'
import { ReauthCancelled, useReauthStore } from '@/stores/reauth'

/**
 * The fields of a new app token, and `create()`, which asks for the password again if needed.
 * `onCreated` is part of it: `busy` lasts until it is done, and its errors are shown too.
 */
export function useCreateAppToken(onCreated: () => void | Promise<void>, initialName = '') {
  const api = useAuthApi()
  const notify = useNotifyStore()
  const reauth = useReauthStore()

  const name = ref(initialName)
  const scope = ref<AppTokenScope>('write')
  const expiresInDays = ref<number | null>(90)
  const busy = ref(false)
  const created = ref<CreatedAppToken | null>(null)

  async function create(): Promise<void> {
    const trimmed = name.value.trim()
    if (tokenNameRule(trimmed) !== true) return
    busy.value = true
    try {
      created.value = await reauth.run(() =>
        api.createAppToken({
          name: trimmed,
          scope: scope.value,
          ...(expiresInDays.value ? { expiresInDays: expiresInDays.value } : {}),
        }),
      )
      await onCreated()
    } catch (e) {
      if (!(e instanceof ReauthCancelled)) notify.error(e)
    } finally {
      busy.value = false
    }
  }

  return { name, scope, expiresInDays, busy, created, create }
}
