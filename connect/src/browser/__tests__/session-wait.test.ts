/** p213 CON-01 — the page waits and sends the same request again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installSessionWait, isSessionWaiting, onSessionWaitChange, waitForSession } from '../session-wait.js'

type Call = { url: string; body: unknown }
let calls: Call[]
/** The number of answers during which nobody can check the session. */
let away: number
let over: boolean

const unchecked = () => new Response('{}', { status: 503, headers: { 'x-session-unchecked': '1', 'retry-after': '1' } })

beforeEach(() => {
  vi.useFakeTimers()
  calls = []
  away = 0
  over = false
  vi.stubGlobal('window', {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : null
      calls.push({ url: request ? request.url : String(input), body: request ? await request.text() : init?.body })
      if (away > 0) {
        away -= 1
        return unchecked()
      }
      return new Response(over ? 'signed out' : 'ok', { status: over ? 401 : 200 })
    },
  })
  installSessionWait()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('installSessionWait', () => {
  it('holds a save, asks the session route until it answers, then sends the same save', async () => {
    away = 3
    const seen: boolean[] = []
    const off = onSessionWaitChange(() => seen.push(isSessionWaiting()))
    const save = window.fetch('/api/trpc/save', { method: 'POST', body: 'typed text' })
    await vi.advanceTimersByTimeAsync(0)
    expect(isSessionWaiting()).toBe(true)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(await (await save).text()).toBe('ok')
    expect(calls).toEqual([
      { url: '/api/trpc/save', body: 'typed text' },
      { url: '/api/auth/session', body: undefined },
      { url: '/api/auth/session', body: undefined },
      { url: '/api/auth/session', body: undefined },
      { url: '/api/trpc/save', body: 'typed text' },
    ])
    expect(seen).toEqual([true, false])
    off()
  })

  it('a reset in that time: the held request is sent and its refusal comes back', async () => {
    away = 1
    over = true
    const save = window.fetch('/api/trpc/save', { method: 'POST', body: 'x' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await save).status).toBe(401)
  })

  it('one loop asks for many requests, and a Request object is sent again with its body', async () => {
    away = 3
    const a = window.fetch('/a')
    const b = window.fetch(new Request('https://app.example/b', { method: 'POST', body: 'again' }))
    const c = window.fetch('/c')
    await vi.advanceTimersByTimeAsync(1_000)
    expect((await Promise.all([a, b, c])).map((r) => r.status)).toEqual([200, 200, 200])
    expect(calls.filter((x) => x.url === '/api/auth/session')).toHaveLength(1)
    expect(calls.filter((x) => x.url.endsWith('/b')).map((x) => x.body)).toEqual(['again', 'again'])
  })

  it('a page the server could not build waits for the answer, and pauses even when there is one at once', async () => {
    away = 1
    const done = vi.fn()
    void waitForSession().then(done)
    expect(isSessionWaiting()).toBe(true)
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(done).toHaveBeenCalled()
    expect(calls.map((x) => x.url)).toEqual(['/api/auth/session', '/api/auth/session'])
  })

  it('a caller that gives up is let go; a body that can be read once is not held; any other 503 is passed on', async () => {
    away = 1
    const stop = new AbortController()
    const held = window.fetch('/a', { signal: stop.signal })
    const refused = expect(held).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(0)
    stop.abort()
    await refused
    await vi.advanceTimersByTimeAsync(1_000)
    expect(isSessionWaiting()).toBe(false)
    away = 1
    expect((await window.fetch('/up', { method: 'POST', body: new ReadableStream() })).status).toBe(503)
  })
})
