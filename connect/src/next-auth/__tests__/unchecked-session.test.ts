/** p213 CON-01 — the token, the request and the answer of a session nobody could check. */
import { describe, expect, it } from 'vitest'

import { answerCheckedSession, isUncheckedToken, readCheckedSession, restoreUncheckedToken, uncheckedToken } from '../unchecked-session.js'

const token = { userId: 7, sub: 'u-7', email: 'a@example.test' }
const optionsFor = (out: object) => ({ callbacks: { jwt: async (_: unknown) => out } })
/** What getServerSession does with the callbacks: the jwt pass decides, the session reads its token. */
const read = async (o: { callbacks: { jwt: (p: unknown) => Promise<object> } }) => {
  const t = (await o.callbacks.jwt({ token })) as { userId?: number }
  return t.userId ? { user: { id: t.userId } } : null
}

describe('a session nobody could check', () => {
  it('reads as no session, and comes back as it was', () => {
    const held = uncheckedToken(token)
    expect(held).toMatchObject({ userId: 0, sub: undefined })
    expect(isUncheckedToken(held)).toBe(true)
    // The mark lives in a cookie: it must survive the JSON of the JWT.
    expect(restoreUncheckedToken(JSON.parse(JSON.stringify(held)))).toEqual(token)
    expect(restoreUncheckedToken(token)).toBe(token)
    expect(isUncheckedToken({ userId: 0 })).toBe(false)
  })

  it('is told apart from a signed-out one per request', async () => {
    expect(await readCheckedSession(optionsFor(uncheckedToken(token)), read)).toEqual({ session: null, unchecked: true })
    expect(await readCheckedSession(optionsFor({}), read)).toEqual({ session: null, unchecked: false })
    expect(await readCheckedSession(optionsFor(token), read)).toEqual({ session: { user: { id: 7 } }, unchecked: false })
  })

  it('answers 503 with the header and without the cookie NextAuth wrote; every other answer is NextAuth’s own', async () => {
    const nextAuth = async (o: { callbacks: { jwt: (p: unknown) => Promise<object> } }) => {
      await o.callbacks.jwt({ token })
      return new Response('{}', { headers: { 'set-cookie': 'session=rewritten' } })
    }
    const held = await answerCheckedSession(optionsFor(uncheckedToken(token)), nextAuth, { body: { catalog: 1 } })
    expect(held.status).toBe(503)
    expect(held.headers.get('set-cookie')).toBeNull()
    expect(held.headers.get('x-session-unchecked')).toBe('1')
    expect(held.headers.get('retry-after')).toBe('1')
    expect(await held.json()).toEqual({ error: 'session_unchecked', catalog: 1 })
    const over = await answerCheckedSession(optionsFor({}), nextAuth)
    expect(over.status).toBe(200)
    expect(over.headers.get('set-cookie')).toBe('session=rewritten')
  })
})
