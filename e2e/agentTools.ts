import { expect } from '@playwright/test'

import { backendRequest } from './helpers'
import type { User } from './helpers'
import { BACKEND_URL } from './ports'

/** An app token of `user` for an agent called `name`. */
export async function agentToken(
  name: string,
  user: User,
  scope: 'read' | 'write' = 'write',
): Promise<string> {
  const body = { name, scope, expiresInDays: 1 }
  const created = await backendRequest('POST', '/account/tokens/', body, user)
  expect(created.ok, await created.clone().text()).toBe(true)
  return ((await created.json()) as { token: string }).token
}

/** Calls a tool of the wiki MCP with an app token; the text of its answer. */
export async function callTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const answer = await fetch(`${BACKEND_URL}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const body = await answer.text()
  expect(answer.ok, body).toBe(true)
  expect(body).not.toContain('"isError":true')
  return body
}
