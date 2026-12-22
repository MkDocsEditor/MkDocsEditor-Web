/**
 * Runtime configuration of the web client.
 *
 * The values come from `config.json`, which is served next to `index.html`. The container
 * generates it from environment variables at start, so one image works for every deployment.
 */
export interface AppConfig {
  /**
   * Absolute base URL of the MkDocsEditor backend, for example `https://wiki.example.com/api`.
   * Without a value, the backend is at `/api` of the app's own origin.
   */
  backendUrl: string
}

/** Where the backend is when nothing else is configured: `/api` on the app's own origin. */
export const SAME_ORIGIN_BACKEND = '/api'

const DEFAULT_CONFIG: AppConfig = {
  backendUrl: import.meta.env.VITE_BACKEND_URL || SAME_ORIGIN_BACKEND,
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** A backend URL, also a path like `/api`, as an absolute URL against the app's origin. */
function absoluteBackendUrl(url: string): string {
  return stripTrailingSlash(new URL(url, window.location.origin).href)
}

/** Merges a parsed `config.json` with the defaults and normalizes the URLs. */
export function parseConfig(raw: unknown, defaults: AppConfig = DEFAULT_CONFIG): AppConfig {
  const source = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
  const pick = (key: keyof AppConfig): string => {
    const value = source[key]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : defaults[key]
  }
  return {
    backendUrl: absoluteBackendUrl(pick('backendUrl')),
  }
}

let current: AppConfig = parseConfig({})

/** The last `config.json` this browser got here, for a start that does not get it. */
const LAST_CONFIG_KEY = `mkdocseditor.config:${import.meta.env.BASE_URL}`

/** The start of the app waits for `config.json`, which can hang while the server is replaced. */
const CONFIG_TIMEOUT_MS = 3_000

/**
 * Loads `config.json`. When it does not come in time, or is missing or broken, the last one this
 * browser got is used: the defaults (or the `VITE_*` variables of a dev build), which come after
 * it, are wrong for a deployment whose backend is on another host. That is also why the start waits
 * without a limit while there is no last one.
 */
export async function loadConfig(fetchFn: typeof fetch = fetch): Promise<AppConfig> {
  const last = lastConfig()
  try {
    const response = await fetchFn(`${import.meta.env.BASE_URL}config.json`, {
      cache: 'no-store',
      ...(last ? { signal: AbortSignal.timeout(CONFIG_TIMEOUT_MS) } : {}),
    })
    if (!response.ok) throw new Error(`the server answered with ${response.status}`)
    current = parseConfig(await response.json())
    keepConfig(current)
  } catch (error) {
    console.warn('mkdocseditor: could not load config.json', error)
    current = last ?? parseConfig({})
  }
  return current
}

function keepConfig(config: AppConfig): void {
  try {
    localStorage.setItem(LAST_CONFIG_KEY, JSON.stringify(config))
  } catch (error) {
    console.warn('mkdocseditor: could not keep the configuration', error)
  }
}

function lastConfig(): AppConfig | null {
  try {
    const kept = localStorage.getItem(LAST_CONFIG_KEY)
    return kept === null ? null : parseConfig(JSON.parse(kept))
  } catch (error) {
    console.warn('mkdocseditor: could not read the last configuration', error)
    return null
  }
}

export function getConfig(): AppConfig {
  return current
}
