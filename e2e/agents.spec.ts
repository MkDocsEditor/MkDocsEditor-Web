import { expect, test } from './fixtures'
import { agentToken, callTool } from './agentTools'
import { createDocument, openEditor, serverFeatures, testName, userPage } from './helpers'
import { BACKEND_URL, USERS } from './ports'

test('an agent with an app token is here while it edits, and its text says so', async ({
  browser,
}, testInfo) => {
  const user = USERS.bob
  const name = testName('Agent', testInfo)
  const token = await agentToken(name, user)

  const id = await createDocument(testName('Agent page', testInfo))
  const page = await userPage(browser, user)
  await openEditor(page, id)

  const edit = await fetch(`${BACKEND_URL}/document/${id}/edits/`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ edits: [{ old: '', new: 'Vom Agenten geschrieben.' }] }),
  })
  test.skip(edit.status === 404, 'the backend has no content edit API yet')
  expect(edit.ok, await edit.clone().text()).toBe(true)

  // listed with a robot while it works; to follow on servers that send where it is (its focus)
  await expect(page.getByTestId('online-agent')).toHaveAttribute(
    'aria-label',
    new RegExp(`^(Follow ${name} \\(agent of .+\\)|${name} \\(agent of .+\\) is here)$`),
  )
  await expect(page.getByTestId('online-user')).toHaveCount(0)
  await expect(page.locator('.cm-content')).toContainText('Vom Agenten geschrieben.')

  // the marker is in the color of the person, and its title names the agent
  const marker = page.locator('.cm-author').first()
  await expect(marker).toHaveAttribute('title', /\S+ via .+/, { timeout: 15_000 })
  expect((await marker.getAttribute('title'))?.endsWith(` via ${name}`)).toBe(true)
})

test('a live edit of an agent is typed out, and the agent can be followed', async ({
  browser,
}, testInfo) => {
  test.skip(!(await serverFeatures()).includes('agent-focus'), 'the backend has no agent focus yet')

  const user = USERS.bob
  const name = testName('Live agent', testInfo)
  const token = await agentToken(name, user)
  const id = await createDocument(testName('Live page', testInfo))
  const page = await userPage(browser, USERS.alice, testInfo.project.use)
  await openEditor(page, id)

  const text = 'Ein Agent schreibt diesen Absatz live, Zeichen für Zeichen. '.repeat(3).trim()
  const edits = [{ old: '', new: text }]
  await callTool(token, 'edit_document', { document: id, edits, live: true })

  // the text is in the editor at once, hidden, and typed out bit by bit
  await expect(page.locator('.cm-unrevealed')).toBeVisible()
  await expect(page.locator('.cm-unrevealed')).toHaveCount(0, { timeout: 10_000 })
  await expect(page.locator('.cm-content')).toContainText(text)

  // the agent says where it is: it can be followed, and its cursor is at the end of its text
  const agent = page.getByTestId('online-agent')
  await expect(agent).toHaveAttribute('aria-label', new RegExp(`^Follow ${name} `))
  await agent.click()
  await expect(page.getByTestId('following')).toContainText(`Following ${name}`)
  await expect(page.locator('.cm-remote-caret')).toBeVisible()
})
