import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { FakeSocket, FakeSyncServer } from '@/test/fakeSyncServer'

import { loadAutomerge } from './automerge'
import type { Automerge, DocContent } from './automerge'
import { createAutomergeSession } from './automergeSession'
import type { AutomergeSessionOptions } from './automergeSession'
import type { OfflineStore, StoredCopy } from './offlineStore'

/**
 * One user has a page open in up to three tabs of a browser, and opens, types in, hides and closes
 * them in random orders, with and without the server. Now and then one of them crashes. Whatever the order, the server has each text
 * once in the end, and nothing is left beside the stored copy.
 *
 * A seed gives the same steps each time, but the timers are real ones: a failure may need several
 * runs to show again.
 */

let A: typeof Automerge
beforeAll(async () => {
  A = await loadAutomerge()
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Numbers from 0 up to 1, the same ones for the same seed. */
function randomNumbers(seed: number): () => number {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

/** What the tabs of a browser share: records, written in order and not at once, claims, a channel. */
function fakeBrowser(random: () => number) {
  const disk = new Map<string, StoredCopy>()
  /** The claims by name, and whose they are. */
  const claims = new Map<string, object>()
  const listeners = new Set<(id: string) => void>()
  let last: Promise<unknown> = Promise.resolve()
  const never = new Promise<never>(() => undefined)

  /** What one tab has of it, until it crashes. */
  function tab() {
    let crashed = false
    const me = {}
    async function transaction<T>(work: () => T): Promise<T> {
      const run = last.then(async () => {
        if (random() < 0.5) await sleep(random() * 4)
        return crashed ? null : { result: work() }
      })
      last = run
      const done = await run
      return done && !crashed ? done.result : never
    }
    const store: OfflineStore = {
      persistent: true,
      get: (id) => transaction(() => disk.get(id)),
      put: (copy) => transaction(() => (disk.set(copy.documentId, copy), true)),
      delete: (id) => transaction(() => void disk.delete(id)),
      deleteVersion: (id, savedAt) =>
        transaction(() => {
          if (disk.get(id)?.savedAt === savedAt) disk.delete(id)
        }),
      keys: () => transaction(() => [...disk.keys()]),
      keptKeys: () =>
        transaction(() => [...disk.keys()].filter((key) => key.startsWith('refused:'))),
      claim: async (id) => {
        await sleep(0)
        if (crashed) return never
        if (claims.has(id)) return null
        claims.set(id, me)
        return () => claims.delete(id)
      },
      isClaimed: async (id) => claims.has(id),
    }
    const leftText: AutomergeSessionOptions['leftText'] = {
      announce: (id) => {
        for (const listener of crashed ? [] : listeners)
          setTimeout(() => listeners.has(listener) && listener(id), random() * 3)
      },
      onAnnounced: (listener) => {
        const listening = (id: string) => crashed || listener(id)
        listeners.add(listening)
        return () => listeners.delete(listening)
      },
    }
    const crash = () => {
      crashed = true
      for (const [id, owner] of claims) if (owner === me) claims.delete(id)
    }
    return { store, leftText, crash }
  }
  return { disk, tab }
}

/** Runs the steps of `seed`; resolves to them and to what is wrong at the end. */
async function run(seed: number): Promise<{ steps: string[]; wrong: string[] }> {
  const random = randomNumbers(seed)
  const steps: string[] = []
  const server = new FakeSyncServer(A, 'Start\n')
  const browser = fakeBrowser(random)
  let typed: string[] = []
  let texts = 0
  let opened = 0
  function openTab() {
    const { store, leftText, crash } = browser.tab()
    const sockets: FakeSocket[] = []
    const session = createAutomergeSession({
      documentId: server.documentId,
      leftText,
      automerge: A,
      api: server.api('anna'),
      store,
      createSocket: () => {
        const socket = server.socketFactory()
        sockets.push(socket)
        return socket
      },
      timing: {
        flushMs: 2,
        presenceMs: 1,
        persistMs: 6,
        reloadMs: 5,
        leftTextMs: 6,
        retryClaimMs: 25,
        backoffMs: [5, 10, 20],
      },
    })
    return {
      name: `tab ${++opened}`,
      session,
      crash() {
        crash()
        for (const socket of sockets) {
          socket.mute()
          server.drop(socket)
          socket.readyState = 3
        }
      },
    }
  }
  let tabs = [openTab()]
  const online = () =>
    vi.waitFor(() => expect(tabs[0]!.session.status.value.connection).toBe('online'))
  await online()

  for (let i = 15 + Math.floor(random() * 15); i > 0; i--) {
    const step = random()
    const tab = tabs[Math.floor(random() * tabs.length)]
    if (step < 0.15 && tabs.length < 3) {
      tabs.push(openTab())
      steps.push(`open ${tabs.at(-1)!.name}`)
    } else if (step < 0.55 && tab) {
      const { status, linkSource, getText } = tab.session
      if (status.value.readOnly || !linkSource()) continue
      const text = `<${texts++}>`
      typed.push(text)
      const at = random() < 0.5 ? 0 : getText().length
      tab.session.applyLocalChanges([{ from: at, to: at, insert: `${text}\n` }])
      steps.push(`type ${text} in ${tab.name}`)
    } else if (step < 0.68 && tab) {
      tabs = tabs.filter((other) => other !== tab)
      tab.session.close()
      if (random() < 0.4) await tab.session.released
      steps.push(`close ${tab.name}`)
    } else if (step < 0.73 && tab) {
      tabs = tabs.filter((other) => other !== tab)
      tab.crash()
      // what was only in the memory of the tab is gone, and nothing else
      const copies = [...browser.disk.values()].map(
        ({ bytes }) => A.load<DocContent>(bytes).content,
      )
      const left = [server.text, ...copies, ...tabs.map(({ session }) => session.getText())]
      typed = typed.filter((text) => left.some((other) => other.includes(text)))
      steps.push(`crash ${tab.name}`)
    } else if (step < 0.8) {
      server.offline = !server.offline
      if (server.offline) server.disconnectAll()
      steps.push(server.offline ? 'offline' : 'online')
    } else if (step < 0.85) {
      globalThis.dispatchEvent(new Event('beforeunload'))
      steps.push('hide')
    } else {
      await sleep(random() * 40)
      steps.push('wait')
    }
    if (random() < 0.5) await sleep(random() * 12)
  }
  if (random() < 0.5) {
    for (const { session } of tabs.splice(0)) {
      session.close()
      await session.released
    }
    steps.push('close all')
  }
  server.disconnectAll()
  server.offline = false
  tabs.unshift(openTab())
  await online()

  const wrong = () => [
    ...typed
      .map((text) => `${text}: ${server.text.split(text).length - 1} times`)
      .filter((count) => !count.endsWith(': 1 times')),
    ...[...browser.disk.keys()].filter((key) => key.startsWith('refused:')),
    ...tabs.filter(({ session }) => session.getText() !== server.text).map(({ name }) => name),
  ]
  let left = wrong()
  for (let tries = 0; left.length > 0 && tries < 200; tries++) {
    await sleep(25)
    left = wrong()
  }
  for (const { session } of tabs) session.close()
  return { steps, wrong: left }
}

describe('a page in several tabs', () => {
  beforeAll(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  it('loses and doubles nothing, whatever the order of what happens', async () => {
    for (let seed = 0; seed < 80; seed += 8) {
      const runs = await Promise.all(Array.from({ length: 8 }, (_, i) => run(seed + i)))
      runs.forEach(({ steps, wrong }, i) => {
        expect(wrong, `seed ${seed + i}: ${steps.join(', ')}`).toEqual([])
      })
    }
  }, 60_000)
})
