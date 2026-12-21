/**
 * `navigator.locks` for tests (jsdom has none): exclusive locks by name, `ifAvailable`, and
 * `query()` with the held ones. `hold` takes a lock for another tab until its release is called.
 */
export class FakeLocks {
  readonly held = new Set<string>()
  private readonly waiting = new Map<string, (() => void)[]>()

  async request(
    name: string,
    optionsOrCallback: LockOptions | ((lock: { name: string } | null) => unknown),
    callback?: (lock: { name: string } | null) => unknown,
  ): Promise<unknown> {
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
    const work = (typeof optionsOrCallback === 'function' ? optionsOrCallback : callback)!
    if (this.held.has(name)) {
      if (options.ifAvailable) return work(null)
      await new Promise<void>((resolve) =>
        this.waiting.set(name, [...(this.waiting.get(name) ?? []), resolve]),
      )
    }
    this.held.add(name)
    try {
      return await work({ name })
    } finally {
      this.release(name)
    }
  }

  async query(): Promise<{ held: { name: string }[] }> {
    return { held: [...this.held].map((name) => ({ name })) }
  }

  /** Takes the lock `name` as another tab would; resolves with its release. */
  hold(name: string): () => void {
    this.held.add(name)
    return () => this.release(name)
  }

  private release(name: string): void {
    const next = this.waiting.get(name)?.shift()
    if (next) next()
    else this.held.delete(name)
  }
}

/** Puts `locks` on `navigator` until the returned function is called. */
export function installLocks(locks: FakeLocks = new FakeLocks()): {
  locks: FakeLocks
  uninstall: () => void
} {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: locks })
  return {
    locks,
    uninstall: () => {
      delete (navigator as { locks?: unknown }).locks
    },
  }
}
