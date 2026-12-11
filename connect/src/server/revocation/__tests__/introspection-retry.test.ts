import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { introspectConnectToken, refreshConnectTokens, ConnectTransportError, type ConnectClientConfig } from '../introspection.js'

const cfg = (fetchImpl: typeof fetch): ConnectClientConfig => ({ issuer: 'https://issuer.example', clientId: 'fixture', clientSecret: 'fixture-secret', fetchImpl })
const active = () => Response.json({ active: true, sub: '1', cv: 2, aeid: 'epoch' })

describe('bounded introspection retry', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })
  it.each([502, 503, 504])('retries %s once and disposes its response before retry', async status => {
    const cancel = vi.fn()
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status })).mockImplementationOnce(async () => {
      expect(cancel).toHaveBeenCalledOnce(); return active()
    })
    expect(await introspectConnectToken('token', cfg(fetcher))).toMatchObject({ active: true, cv: 2 })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[0][1].signal).toBe(fetcher.mock.calls[1][1].signal)
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true)
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(console.warn).toHaveBeenCalledWith('[connect-introspection] retrying read-only issuer check', { attempt: 2, maxAttempts: 2, status })
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('fixture-secret')
  })

  it.each([400, 401, 403, 429, 500, 501])('does not retry HTTP %s', async status => {
    const fetcher = vi.fn(async () => new Response(null, { status }))
    await expect(introspectConnectToken('token', cfg(fetcher))).rejects.toBeInstanceOf(ConnectTransportError)
    expect(fetcher).toHaveBeenCalledOnce()
    expect(console.warn).not.toHaveBeenCalled()
  })

  it('fails closed after two eligible failures and does not cache the failure', async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 502 }))
    const config = cfg(fetcher)
    await expect(introspectConnectToken('token', config)).rejects.toThrow('HTTP 502')
    expect(fetcher).toHaveBeenCalledTimes(2)
    await expect(introspectConnectToken('token', config)).rejects.toThrow('HTTP 502')
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it.each([401, 'inactive', 'malformed'])('stops on a retry yielding %s', async result => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(
      result === 401 ? new Response(null, { status: 401 }) : result === 'inactive' ? Response.json({ active: false }) : Response.json({ active: 'yes' }),
    )
    const answer = introspectConnectToken('token', cfg(fetcher))
    if (result === 'inactive') expect(await answer).toEqual({ active: false })
    else await expect(answer).rejects.toBeInstanceOf(ConnectTransportError)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('shares one pair and the first caller deadline across concurrent sign-in/freshness readers', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fetcher = vi.fn().mockImplementationOnce(async () => { await gate; return new Response(null, { status: 502 }) }).mockImplementationOnce(async () => active())
    const config = cfg(fetcher)
    const first = introspectConnectToken('token', { ...config, timeoutMs: 500 })
    const second = introspectConnectToken('token', { ...config, timeoutMs: 1000 })
    release()
    const result = await Promise.all([first, second])
    expect(result[0]).toEqual(result[1]); expect(fetcher).toHaveBeenCalledTimes(2)
    expect(console.warn).toHaveBeenCalledOnce()
  })

  it('bounds body reading, aborts transport and clears the in-flight entry', async () => {
    let signal!: AbortSignal
    const fetcher = vi.fn(async (_url, init) => {
      signal = init!.signal!
      return new Response(new ReadableStream({ start() {} }))
    })
    await expect(introspectConnectToken('token', { ...cfg(fetcher), timeoutMs: 20 })).rejects.toBeInstanceOf(ConnectTransportError)
    expect(signal.aborted).toBe(true)
    expect(fetcher).toHaveBeenCalledOnce()
    fetcher.mockImplementationOnce(async () => active())
    expect(await introspectConnectToken('token', cfg(fetcher))).toMatchObject({ active: true })
  })

  it('caller abort cancels the shared operation for every waiter without retrying', async () => {
    const controller = new AbortController()
    const fetcher = vi.fn(() => new Promise<Response>(() => {}))
    const first = introspectConnectToken('token', { ...cfg(fetcher), signal: controller.signal })
    const second = introspectConnectToken('token', cfg(fetcher))
    const results = Promise.allSettled([first, second]); controller.abort()
    expect((await results).map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('does not retry a network error or alter refresh behavior', async () => {
    const fetcher = vi.fn(async () => { throw new Error('network failure') })
    await expect(introspectConnectToken('token', cfg(fetcher))).rejects.toBeInstanceOf(ConnectTransportError)
    expect(fetcher).toHaveBeenCalledOnce()
    const refresh = vi.fn(async () => new Response('{}', { status: 503 }))
    await expect(refreshConnectTokens('refresh', cfg(refresh))).rejects.toThrow('HTTP 503')
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('aborts a real fetch transport while its response body is stalled', async () => {
    let closed = false
    const server = createServer((_req, res) => {
      res.on('close', () => { closed = true })
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.write('{"active":')
    })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const address = server.address() as { port: number }
    try {
      await expect(introspectConnectToken('native-token', { issuer: `http://127.0.0.1:${address.port}`, clientId: 'fixture', clientSecret: 'fixture', timeoutMs: 100 })).rejects.toBeInstanceOf(ConnectTransportError)
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 1000 })
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
})
