import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { ApiError, setSessionEndedHandler, useApi, useAuthApi } from '@/api'
import type { AuthStatus, UserInfo, WhoAmI } from '@/api'
import { clearAvatarUrls } from '@/services/avatars'
import { clearJoinTarget } from '@/services/join'
import { takeKioskSwitch } from '@/services/kiosk'
import { clearModels } from '@/services/models'
import { clearResourceUrls } from '@/services/resourceUrls'
import { clearThumbnails } from '@/services/thumbnails'
import { local, readJson, remove, session, writeJson } from '@/services/storage'

/** The last signed-in user, so the app also starts while the server is unreachable. */
const USER_KEY = 'mkdocseditor.user'
/** Where older versions kept the Basic auth password. Removed on start. */
const LEGACY_CREDENTIALS_KEY = 'mkdocseditor.credentials'

export type SignedInUser = Pick<
  UserInfo,
  'username' | 'displayName' | 'role' | 'color' | 'avatar'
> & {
  id?: string
  secondFactorSetupRequired?: boolean
  /** The session belongs to a kiosk account, also while it acts as a family member. */
  kiosk?: boolean
  /** While a kiosk acts as this user: the kiosk account, and until when (without use). */
  kioskAccount?: SignedInUser
  actingUntil?: string
}

function fromWhoAmI(who: WhoAmI | UserInfo): SignedInUser {
  const user: SignedInUser = {
    id: who.id,
    username: who.username,
    displayName: who.displayName || who.username,
    role: who.role ?? 'reader',
    color: who.color ?? '',
    avatar: who.avatar ?? null,
    secondFactorSetupRequired: who.secondFactorSetupRequired ?? false,
  }
  if (who.kiosk) user.kiosk = true
  if ('kioskAccount' in who && who.kioskAccount && who.actingUntil) {
    user.kioskAccount = fromWhoAmI(who.kioskAccount)
    user.actingUntil = who.actingUntil
  }
  return user
}

/**
 * Sign-in state. The session itself is an HttpOnly cookie of the backend, so the client only
 * keeps who is signed in. A request that finds the session ended (401) signs out locally;
 * unsaved edits stay in the offline store and sync after the next sign-in of that account.
 */
export const useAuthStore = defineStore('auth', () => {
  remove(local(), LEGACY_CREDENTIALS_KEY)
  remove(session(), LEGACY_CREDENTIALS_KEY)

  const user = ref<SignedInUser | null>(readJson<SignedInUser>(local(), USER_KEY))
  const status = ref<AuthStatus | null>(null)
  /** True when the backend runs without authentication (`server.auth.disabled`). */
  const anonymous = ref(false)
  /** The last check could not reach the server; the stored user is trusted until it can. */
  const offline = ref(false)
  /** Set when the session ended on its own (expired or revoked), for a hint on the login page. */
  const sessionEnded = ref(false)
  const checked = ref(false)

  const isLoggedIn = computed(() => anonymous.value || user.value !== null)
  const username = computed(() => user.value?.username ?? '')
  const displayName = computed(() => user.value?.displayName ?? '')
  const role = computed(() => user.value?.role ?? (anonymous.value ? 'admin' : ''))
  const isAdmin = computed(() => role.value === 'admin')
  const setupRequired = computed(() => status.value?.setupRequired === true)
  const passkeysEnabled = computed(() => status.value?.passkeys.enabled === true)
  const passwordPolicy = computed(
    () => status.value?.passwordPolicy ?? { minLength: 10, maxLength: 256 },
  )
  /** A kiosk screen: the kiosk account, or a family member it switched to. */
  const isKiosk = computed(() => user.value?.kiosk === true)
  /** The kiosk account a family member is using right now, if they are. */
  const kioskAccount = computed(() => user.value?.kioskAccount ?? null)
  /** The instance requires 2FA and this account has none yet: only the setup is reachable. */
  const secondFactorSetupRequired = computed(() => user.value?.secondFactorSetupRequired === true)

  function setUser(next: WhoAmI | UserInfo | null): void {
    user.value = next ? fromWhoAmI(next) : null
    if (user.value) writeJson(local(), USER_KEY, user.value)
    else remove(local(), USER_KEY)
  }

  /** After a login, a link redemption or a passkey login. */
  function signedIn(next: UserInfo): void {
    setUser(next)
    anonymous.value = false
    offline.value = false
    sessionEnded.value = false
    checked.value = true
    if (status.value) status.value = { ...status.value, setupRequired: false }
  }

  function clearLocal(): void {
    setUser(null)
    clearResourceUrls()
    clearModels()
    clearThumbnails()
    clearAvatarUrls()
  }

  /** The backend said the session is gone (expired, revoked, account disabled). */
  function endSession(): void {
    if (!user.value) return
    clearLocal()
    sessionEnded.value = true
  }

  setSessionEndedHandler(endSession)

  async function loadStatus(): Promise<AuthStatus | null> {
    try {
      status.value = await useAuthApi().status()
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      // An older backend without /auth/status/ or an unreachable one: keep going.
      if (error.isNetworkError) throw error
    }
    return status.value
  }

  /**
   * Called before the first protected route: reads the instance status and who is signed in.
   * While the server is unreachable, the last signed-in user is trusted, so editing offline
   * keeps working; the next request that reaches the server corrects it.
   */
  async function ensureChecked(): Promise<void> {
    if (checked.value) return
    try {
      const current = await loadStatus()
      if (current?.authDisabled) {
        anonymous.value = true
        setUser(null)
      } else {
        try {
          setUser(await useApi().whoami({ quiet401: true }))
          // a kiosk starts as itself, unless it reloads right after a switch
          if (user.value?.kioskAccount && !takeKioskSwitch()) {
            await useAuthApi().kioskReturn()
            setUser(await useApi().whoami({ quiet401: true }))
          }
        } catch (error) {
          if (!(error instanceof ApiError) || error.isNetworkError) throw error
          if (error.isUnauthorized) setUser(null)
          else throw error
        }
      }
      offline.value = false
    } catch (error) {
      if (!(error instanceof ApiError && error.isNetworkError)) throw error
      offline.value = true
    }
    checked.value = true
  }

  /** Reloads the signed-in user, for example after the profile or the second factor changed. */
  async function refresh(): Promise<void> {
    setUser(await useApi().whoami())
  }

  /** Ends the session on the server and forgets the user locally. */
  async function logout(): Promise<void> {
    try {
      await useAuthApi().logout()
    } catch {
      // offline or already signed out: forget it locally anyway
    }
    clearLocal()
    clearJoinTarget()
    anonymous.value = false
    sessionEnded.value = false
    checked.value = false
  }

  return {
    user,
    status,
    anonymous,
    offline,
    sessionEnded,
    checked,
    isLoggedIn,
    username,
    displayName,
    role,
    isAdmin,
    setupRequired,
    passkeysEnabled,
    passwordPolicy,
    secondFactorSetupRequired,
    isKiosk,
    kioskAccount,
    loadStatus,
    ensureChecked,
    signedIn,
    setUser,
    endSession,
    refresh,
    logout,
  }
})
