import type {
  AccessRequest,
  AccessRequestStatus,
  AccountInfo,
  AccountPatch,
  AdminUser,
  AdminUserPatch,
  AppToken,
  AppTokenScope,
  AuditPage,
  AuditQuery,
  AuthStatus,
  CreatedAccessRequest,
  CreatedAppToken,
  CreatedDeviceLink,
  CreatedLink,
  DeviceLink,
  GitRemoteStatus,
  InstanceSettings,
  KioskSwitched,
  KioskUser,
  LinkInfo,
  LinkInspection,
  LoginResponse,
  OAuthRequest,
  Passkey,
  PasskeyCeremony,
  Role,
  SessionInfo,
  ServerInfo,
  SessionResponse,
  TotpEnrollment,
} from './authTypes'
import { urlPath } from './client'
import type { ApiClient } from './client'

/** The web client always uses cookie sessions; the token never reaches JavaScript. */
const COOKIE = { sessionType: 'cookie' } as const

/** Login, links, account and admin endpoints of `docs/auth.md`. */
export class AuthApi {
  constructor(readonly client: ApiClient) {}

  private get api(): ApiClient {
    return this.client
  }

  private get<T>(path: string, quiet401 = false): Promise<T> {
    return this.api.json<T>('GET', path, { quiet401 })
  }

  private send<T>(method: string, path: string, json: unknown = {}, quiet401 = false): Promise<T> {
    return this.api.json<T>(method, path, { json, quiet401 })
  }

  private del(path: string): Promise<void> {
    return this.api.json('DELETE', path)
  }

  // public

  status(): Promise<AuthStatus> {
    return this.get('/auth/status', true)
  }

  serverInfo(): Promise<ServerInfo> {
    return this.get('/server-info', true)
  }

  login(username: string, password: string): Promise<LoginResponse> {
    return this.send('POST', '/auth/login', { username, password, ...COOKIE }, true)
  }

  secondFactor(
    challenge: string,
    factor: { code: string } | { recoveryCode: string },
  ): Promise<SessionResponse> {
    return this.send('POST', '/auth/login/second-factor', { challenge, ...factor, ...COOKIE }, true)
  }

  /** Without a challenge: discoverable passkey login. With one: passkey as second factor. */
  passkeyLoginBegin(challenge?: string): Promise<PasskeyCeremony> {
    return this.send('POST', '/auth/passkey/login/begin', challenge ? { challenge } : {}, true)
  }

  passkeyLoginFinish(ceremonyId: string, credential: unknown): Promise<SessionResponse> {
    return this.send(
      'POST',
      '/auth/passkey/login/finish',
      { ceremonyId, credential, ...COOKIE },
      true,
    )
  }

  inspectLink(token: string): Promise<LinkInspection> {
    return this.send('POST', '/auth/link/inspect', { token }, true)
  }

  /** Setup and invite: `username` (+ `displayName`); reset: only the password. */
  redeemLink(
    token: string,
    fields: { username?: string; displayName?: string; password: string },
  ): Promise<SessionResponse> {
    return this.send('POST', '/auth/link/redeem', { token, ...fields, ...COOKIE }, true)
  }

  linkPasskeyBegin(
    token: string,
    fields: { username?: string; displayName?: string } = {},
  ): Promise<PasskeyCeremony> {
    return this.send('POST', '/auth/link/passkey/begin', { token, ...fields }, true)
  }

  linkPasskeyFinish(
    ceremonyId: string,
    credential: unknown,
    passkeyName?: string,
  ): Promise<SessionResponse> {
    return this.send(
      'POST',
      '/auth/link/passkey/finish',
      { ceremonyId, credential, passkeyName, ...COOKIE },
      true,
    )
  }

  createAccessRequest(request: {
    name: string
    message?: string
    documentId?: string
    invitedBy?: string
  }): Promise<CreatedAccessRequest> {
    return this.send('POST', '/auth/access-requests', request, true)
  }

  accessRequestStatus(
    token: string,
  ): Promise<{ status: AccessRequestStatus; inviteToken?: string }> {
    return this.send('POST', '/auth/access-requests/status', { token }, true)
  }

  // session

  logout(): Promise<void> {
    return this.api.json('POST', '/auth/logout', { quiet401: true })
  }

  reauth(fields: { password?: string; code?: string }): Promise<{ reauthenticatedUntil: string }> {
    return this.send('POST', '/auth/reauth', fields)
  }

  reauthPasskeyBegin(): Promise<PasskeyCeremony> {
    return this.send('POST', '/auth/reauth/passkey/begin')
  }

  reauthPasskeyFinish(
    ceremonyId: string,
    credential: unknown,
  ): Promise<{ reauthenticatedUntil: string }> {
    return this.send('POST', '/auth/reauth/passkey/finish', { ceremonyId, credential })
  }

  // account

  account(): Promise<AccountInfo> {
    return this.get('/account')
  }

  updateAccount(patch: AccountPatch): Promise<AccountInfo> {
    return this.send('PATCH', '/account', patch)
  }

  /** A JPEG, PNG or WebP of at most 5 MB. The server crops and scales it. */
  setAvatar(image: Blob): Promise<AccountInfo> {
    return this.api.json('PUT', '/account/avatar', { body: image })
  }

  deleteAvatar(): Promise<AccountInfo> {
    return this.api.json('DELETE', '/account/avatar')
  }

  changePassword(newPassword: string, currentPassword?: string): Promise<void> {
    return this.send('PUT', '/account/password', { newPassword, currentPassword })
  }

  totpBegin(): Promise<TotpEnrollment> {
    return this.send('POST', '/account/totp')
  }

  totpConfirm(code: string): Promise<{ recoveryCodes: string[] }> {
    return this.send('POST', '/account/totp/confirm', { code })
  }

  totpDisable(): Promise<void> {
    return this.del('/account/totp')
  }

  regenerateRecoveryCodes(): Promise<{ recoveryCodes: string[] }> {
    return this.send('POST', '/account/recovery-codes')
  }

  passkeys(): Promise<Passkey[]> {
    return this.get('/account/passkeys')
  }

  passkeyAddBegin(): Promise<PasskeyCeremony> {
    return this.send('POST', '/account/passkeys/begin')
  }

  passkeyAddFinish(ceremonyId: string, credential: unknown, name?: string): Promise<Passkey> {
    return this.send('POST', '/account/passkeys/finish', { ceremonyId, credential, name })
  }

  renamePasskey(id: string, name: string): Promise<Passkey> {
    return this.send('PATCH', urlPath`/account/passkeys/${id}`, { name })
  }

  deletePasskey(id: string): Promise<void> {
    return this.del(urlPath`/account/passkeys/${id}`)
  }

  // device pairing (the Android app)

  createDeviceLink(deviceName?: string): Promise<CreatedDeviceLink> {
    return this.send('POST', '/account/device-links', deviceName ? { deviceName } : {})
  }

  deviceLink(id: string): Promise<DeviceLink> {
    return this.get(urlPath`/account/device-links/${id}`)
  }

  revokeDeviceLink(id: string): Promise<void> {
    return this.del(urlPath`/account/device-links/${id}`)
  }

  sessions(): Promise<SessionInfo[]> {
    return this.get('/account/sessions')
  }

  revokeSession(id: string): Promise<void> {
    return this.del(urlPath`/account/sessions/${id}`)
  }

  revokeOtherSessions(): Promise<{ revoked: number }> {
    return this.send('POST', '/account/sessions/revoke-others')
  }

  // app tokens (scripts and agents)

  appTokens(): Promise<AppToken[]> {
    return this.get('/account/tokens')
  }

  /** Without `expiresInDays` the token never expires. Needs a recent authentication. */
  createAppToken(fields: {
    name: string
    scope: AppTokenScope
    expiresInDays?: number
  }): Promise<CreatedAppToken> {
    return this.send('POST', '/account/tokens', fields)
  }

  /** Only the name: like GitHub, the expiry of a token stays as it was made. */
  renameAppToken(id: string, name: string): Promise<AppToken> {
    return this.send('PATCH', urlPath`/account/tokens/${id}`, { name })
  }

  revokeAppToken(id: string): Promise<void> {
    return this.del(urlPath`/account/tokens/${id}`)
  }

  // OAuth consent for MCP clients

  oauthRequest(id: string): Promise<OAuthRequest> {
    return this.get(urlPath`/oauth/requests/${id}`)
  }

  /**
   * `scope` can only lower the requested scope. `name` names the grant (default: the client's
   * name); `expiresAt` null gives a grant that lives while it is used. Needs a recent
   * authentication.
   */
  approveOAuthRequest(
    id: string,
    choice: { scope?: AppTokenScope; name?: string; expiresAt?: string | null } = {},
  ): Promise<{ redirectUrl: string }> {
    return this.send('POST', urlPath`/oauth/requests/${id}/approve`, choice)
  }

  denyOAuthRequest(id: string): Promise<{ redirectUrl: string }> {
    return this.send('POST', urlPath`/oauth/requests/${id}/deny`)
  }

  // kiosk (`docs/auth.md`, kiosk switch)

  setKioskPattern(pattern: readonly number[]): Promise<void> {
    return this.send('PUT', '/account/kiosk-pattern', { pattern })
  }

  deleteKioskPattern(): Promise<void> {
    return this.del('/account/kiosk-pattern')
  }

  kioskUsers(): Promise<KioskUser[]> {
    return this.get('/kiosk/users')
  }

  /** A wrong pattern is a 401 `invalid-pattern`, not the end of the session. */
  kioskSwitch(userId: string, pattern: readonly number[]): Promise<KioskSwitched> {
    return this.send('POST', '/kiosk/switch', { userId, pattern }, true)
  }

  kioskTouch(): Promise<{ actingUntil: string }> {
    return this.send('POST', '/kiosk/touch')
  }

  kioskReturn(): Promise<void> {
    return this.send('POST', '/kiosk/return')
  }

  // admin

  users(): Promise<AdminUser[]> {
    return this.get('/admin/users')
  }

  updateUser(id: string, patch: AdminUserPatch): Promise<AdminUser> {
    return this.send('PATCH', urlPath`/admin/users/${id}`, patch)
  }

  deleteUser(id: string): Promise<void> {
    return this.del(urlPath`/admin/users/${id}`)
  }

  revokeUserSessions(id: string): Promise<{ revoked: number }> {
    return this.send('POST', urlPath`/admin/users/${id}/sessions/revoke`)
  }

  createResetLink(
    id: string,
    options: { expiresInMinutes?: number; resetSecondFactors?: boolean },
  ): Promise<CreatedLink> {
    return this.send('POST', urlPath`/admin/users/${id}/reset-link`, options)
  }

  invites(): Promise<LinkInfo[]> {
    return this.get('/admin/invites')
  }

  async createInvite(options: {
    role: Role
    expiresInHours?: number
    note?: string
  }): Promise<CreatedLink> {
    const created = await this.send<{ invite: LinkInfo; token: string; url: string | null }>(
      'POST',
      '/admin/invites',
      options,
    )
    return { link: created.invite, token: created.token, url: created.url }
  }

  revokeInvite(id: string): Promise<void> {
    return this.del(urlPath`/admin/invites/${id}`)
  }

  accessRequests(status?: AccessRequestStatus): Promise<AccessRequest[]> {
    return this.get(`/admin/access-requests${status ? `?status=${status}` : ''}`)
  }

  async approveAccessRequest(
    id: string,
    options: { role: Role; expiresInHours?: number },
  ): Promise<CreatedLink> {
    const approved = await this.send<{ invite: LinkInfo; token: string; url: string | null }>(
      'POST',
      urlPath`/admin/access-requests/${id}/approve`,
      options,
    )
    return { link: approved.invite, token: approved.token, url: approved.url }
  }

  rejectAccessRequest(id: string): Promise<void> {
    return this.send('POST', urlPath`/admin/access-requests/${id}/reject`)
  }

  resetLinks(): Promise<LinkInfo[]> {
    return this.get('/admin/reset-links')
  }

  revokeResetLink(id: string): Promise<void> {
    return this.del(urlPath`/admin/reset-links/${id}`)
  }

  settings(): Promise<InstanceSettings> {
    return this.get('/admin/settings')
  }

  updateSettings(patch: Partial<InstanceSettings>): Promise<InstanceSettings> {
    return this.send('PATCH', '/admin/settings', patch)
  }

  gitRemote(): Promise<GitRemoteStatus> {
    return this.get('/admin/git-remote')
  }

  /** Starts the OAuth2 flow with the git host: the browser goes to `authorizeUrl` next. */
  connectGitRemote(): Promise<{ authorizeUrl: string }> {
    return this.send('POST', '/admin/git-remote/connect')
  }

  /** Returns the status afterwards, `disconnected`. */
  disconnectGitRemote(): Promise<GitRemoteStatus> {
    return this.api.json('DELETE', '/admin/git-remote')
  }

  audit(query: AuditQuery = {}): Promise<AuditPage> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value))
    }
    const search = params.toString()
    return this.get(`/admin/audit${search ? `?${search}` : ''}`)
  }
}
