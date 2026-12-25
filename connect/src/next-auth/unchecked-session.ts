/**
 * p213 CON-01 — a session nobody could check.
 *
 * Connect gives no answer for some seconds (it is being released, the network
 * failed). The rule "no answer, no entry" stays: such a session opens nothing
 * and saves nothing. It is also not over, because nobody said so. So:
 *
 *   the token   `uncheckedToken` has the refusal shape (`userId: 0`, no `sub`),
 *               which every app reads as "no session", and carries what is
 *               needed to put it back (`restoreUncheckedToken`, the first line
 *               of a `jwt` callback). An app that does not know the mark stays
 *               closed.
 *   the request `observeSessionCheck` tells one request apart from a signed-out
 *               one, without a mark on the session object that an app could
 *               take for a person by mistake.
 *   the answer  `sessionUncheckedResponse` is a 503 with one header and NO
 *               cookie, so the sign-in cookie in the browser stays as it was.
 *   the page    `installSessionWait` (@jetdevs/connect/browser) reads that
 *               header, asks again, and sends the same request once Connect has
 *               answered.
 */

import { SESSION_UNCHECKED_ERROR, SESSION_UNCHECKED_HEADER, SESSION_UNCHECKED_RETRY_AFTER_SECONDS } from '../internal/session-unchecked.js'

export { SESSION_UNCHECKED_ERROR, SESSION_UNCHECKED_HEADER, SESSION_UNCHECKED_RETRY_AFTER_SECONDS }

interface UncheckedMark {
  userId?: unknown
  sub?: unknown
}

type Token = Record<string, unknown>

/** "No session" for every reader, and it can be put back. */
export function uncheckedToken<T extends object>(token: T): T & { userId: 0; sub: undefined; connectUnchecked: UncheckedMark } {
  const { userId, sub } = token as Token
  return { ...token, userId: 0, sub: undefined, connectUnchecked: { userId, sub } }
}

export function isUncheckedToken(token: object | null | undefined): boolean {
  const mark = (token as Token | null | undefined)?.connectUnchecked
  return !!mark && typeof mark === 'object'
}

/** The token as it was before nobody answered. Every other token comes back unchanged. */
export function restoreUncheckedToken<T extends object>(token: T): T {
  if (!isUncheckedToken(token)) return token
  const { connectUnchecked, ...rest } = token as Token
  const { userId, sub } = connectUnchecked as UncheckedMark
  return { ...rest, userId, sub } as T
}

interface OptionsWithJwt {
  callbacks?: { jwt?: (params: any) => any }
}

/**
 * NextAuth options for ONE request, and whether its session could not be
 * checked. Pass `options` to `getServerSession` or `NextAuth(req, ctx, options)`
 * and ask `wasUnchecked()` afterwards.
 */
export function observeSessionCheck<O extends OptionsWithJwt>(options: O): { options: O; wasUnchecked: () => boolean } {
  let unchecked = false
  const jwt = options.callbacks?.jwt
  if (!jwt) return { options, wasUnchecked: () => false }
  const observed = async (params: unknown) => {
    const token = await jwt(params)
    unchecked = isUncheckedToken(token)
    return token
  }
  return { options: { ...options, callbacks: { ...options.callbacks, jwt: observed } }, wasUnchecked: () => unchecked }
}

/** `getServerSession` that keeps "signed out" and "nobody could check" apart. */
export async function readCheckedSession<O extends OptionsWithJwt, S>(
  options: O,
  getServerSession: (options: O) => Promise<S | null>,
): Promise<{ session: S | null; unchecked: boolean }> {
  const observed = observeSessionCheck(options)
  const session = await getServerSession(observed.options)
  return observed.wasUnchecked() ? { session: null, unchecked: true } : { session, unchecked: false }
}

/** "One moment, try again": 503, the header the browser waits on, and no cookie. */
export function sessionUncheckedResponse(init: { body?: Record<string, unknown>; headers?: Record<string, string> } = {}): Response {
  const headers = new Headers(init.headers)
  headers.delete('set-cookie')
  headers.set('content-type', 'application/json')
  headers.set('cache-control', 'no-store')
  headers.set('retry-after', String(SESSION_UNCHECKED_RETRY_AFTER_SECONDS))
  headers.set(SESSION_UNCHECKED_HEADER, '1')
  return new Response(JSON.stringify({ error: SESSION_UNCHECKED_ERROR, ...init.body }), { status: 503, headers })
}

/**
 * The NextAuth route handler of an app. When nobody could check the session,
 * NextAuth's own answer (an empty session and a rewritten cookie) is dropped
 * and the browser gets {@link sessionUncheckedResponse}.
 */
export async function answerCheckedSession<O extends OptionsWithJwt>(
  options: O,
  handle: (options: O) => Promise<Response> | Response,
  init?: Parameters<typeof sessionUncheckedResponse>[0],
): Promise<Response> {
  const observed = observeSessionCheck(options)
  const response = await handle(observed.options)
  return observed.wasUnchecked() ? sessionUncheckedResponse(init) : response
}
