/**
 * p213 CON-01 — the page waits while nobody can check the sign-in.
 *
 * The server answers such a request with 503 and `x-session-unchecked`, and did
 * nothing with it. This wraps `window.fetch`: the request is held, the session
 * route is asked again until it gives an answer, and then the SAME request is
 * sent. A save goes through late instead of failing, the session poll of
 * next-auth stays pending instead of reading "signed out", and nothing the
 * person typed is lost. An answer that ends the session is not held: the
 * request is sent and the app reads its refusal as always.
 *
 * One loop asks for the whole page, however many requests wait.
 */

import { SESSION_UNCHECKED_HEADER, SESSION_UNCHECKED_RETRY_AFTER_SECONDS } from '../internal/session-unchecked.js'

type Listener = () => void

interface SessionWait {
  waiting: boolean
  listeners: Set<Listener>
  untilAnswered: (pause: number) => Promise<void>
}

// On the window, so that every bundle that holds a copy of this module shares one wait.
const KEY = Symbol.for('@jetdevs/connect:session-wait')

function state(): SessionWait | null {
  if (typeof window === 'undefined') return null
  return ((window as unknown as Record<symbol, SessionWait | undefined>)[KEY] ?? null)
}

/** Is a request of this page waiting for the sign-in to be checked? */
export function isSessionWaiting(): boolean {
  return state()?.waiting ?? false
}

/**
 * For a page the server could not build because nobody could check the
 * sign-in: resolves once there is an answer, whatever it says. Ask the server
 * for the page again then. It pauses first, so a page that keeps failing does
 * not ask without a break.
 */
export function waitForSession(): Promise<void> {
  installSessionWait()
  return state()?.untilAnswered(SESSION_UNCHECKED_RETRY_AFTER_SECONDS * 1000) ?? Promise.resolve()
}

/** Told on every change of {@link isSessionWaiting}. Returns the unsubscribe (fits `useSyncExternalStore`). */
export function onSessionWaitChange(listener: Listener): () => void {
  const s = state()
  if (!s) return () => {}
  s.listeners.add(listener)
  return () => s.listeners.delete(listener)
}

/** Did the server say that nobody could check the session of this request? */
export function isSessionUnchecked(response: Response): boolean {
  return response.status === 503 && response.headers.has(SESSION_UNCHECKED_HEADER)
}

/** The same request once more, or null when its body can be read only once. */
function resend(input: RequestInfo | URL, init: RequestInit | undefined): (() => RequestInfo | URL) | null {
  if (typeof ReadableStream !== 'undefined' && init?.body instanceof ReadableStream) return null
  if (typeof Request !== 'undefined' && input instanceof Request) return () => input.clone()
  return () => input
}

function pauseMs(response: Response): number {
  const seconds = Number(response.headers.get('retry-after'))
  return (seconds > 0 ? seconds : SESSION_UNCHECKED_RETRY_AFTER_SECONDS) * 1000
}

/** Rejects when the caller gives up; the shared loop goes on for the others. */
function unlessAborted(wait: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  if (!signal) return wait
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    void wait.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * Call once, in the browser, before the first request of the page (the module
 * scope of the app's session provider). Calling it again does nothing.
 */
export function installSessionWait(options: { /** The session route. Default `/api/auth/session`. */ sessionPath?: string } = {}): void {
  if (typeof window === 'undefined' || state()) return
  const sessionPath = options.sessionPath ?? '/api/auth/session'
  const ask = window.fetch.bind(window)

  const wait: SessionWait = { waiting: false, listeners: new Set(), untilAnswered: (pause) => untilAnswered(pause) }
  ;(window as unknown as Record<symbol, SessionWait>)[KEY] = wait

  const set = (waiting: boolean) => {
    wait.waiting = waiting
    for (const listener of [...wait.listeners]) listener()
  }

  let asking: Promise<void> | null = null
  const untilAnswered = (firstPause: number): Promise<void> => {
    asking ??= (async () => {
      set(true)
      try {
        let pause = firstPause
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, pause))
          const next = await ask(sessionPath, { cache: 'no-store' })
          if (!isSessionUnchecked(next)) return
          pause = pauseMs(next)
        }
      } catch {
        // The browser itself is offline: the held request says so in its own words.
      } finally {
        asking = null
        set(false)
      }
    })()
    return asking
  }

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const next = resend(input, init)
    if (!next) return ask(input, init)
    let response = await ask(next(), init)
    while (isSessionUnchecked(response)) {
      await unlessAborted(untilAnswered(pauseMs(response)), init?.signal ?? (input instanceof Request ? input.signal : null))
      response = await ask(next(), init)
    }
    return response
  }
}
