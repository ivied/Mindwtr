/**
 * Sign-in for the web app, next to the service tokens machines use.
 *
 *   GET  /auth/config       what the sign-in screen needs (Google client id)
 *   POST /auth/google       { credential } → { token, email, expiresAt }
 *   GET  /auth/session      the session behind the bearer token, or 401
 *   GET  /auth/sessions     every live sign-in (to see what else is signed in)
 *   POST /auth/logout       end this session
 *   POST /auth/logout-all   end every session
 *   ANY  /cloud/*           the task cloud, for a signed-in browser
 *
 * A session token is accepted on /v1/* wherever the service token is (see
 * http/server.ts). The task cloud knows nothing about sessions: the browser
 * reaches it through /cloud/*, and the request goes on with the service's own
 * cloud token — so the browser holds no long-lived secret and sees the same
 * data as every other client.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { cors } from 'hono/cors'
import { GoogleSignInError, type GoogleIdentity } from './google'
import type { WebSession, WebSessionStore } from './sessions'

export interface WebAuthDeps {
  sessions: WebSessionStore
  /** Google Sign-In; without it sessions can only be issued from the host (cli.ts). */
  google?: {
    clientId: string
    /** Lower-cased addresses that may sign in. */
    allowedEmails: readonly string[]
    verify: (credential: string) => Promise<GoogleIdentity>
  } | null
  /** The task cloud and the token this service uses for it. */
  cloud?: { url: string; token: string } | null
}

export interface ForwardOptions {
  /** Leading part of the path that the target does not know about. */
  stripPrefix?: string
  /** Replaces the caller's Authorization header. */
  authorization?: string
  /** Keep Content-Encoding on the request: the body is passed on as it came. */
  keepBodyEncoding?: boolean
}

export type Forward = (request: Request, target: string, options?: ForwardOptions) => Promise<Response>

export function bearerOf(request: Request): string | null {
  const match = (request.headers.get('authorization') ?? '').match(/^Bearer\s+(\S+)\s*$/i)
  return match ? match[1]! : null
}

/** Compare two secrets without telling, by timing, how much of one matched. */
export function sameSecret(a: string, b: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest()
  return timingSafeEqual(digest(a), digest(b))
}

const unauthorized = (c: Context) => c.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' })

export function mountWebAuthRoutes(app: Hono, deps: WebAuthDeps, http: { corsOrigins: string[]; forward: Forward }): void {
  const sessionOf = (c: Context): WebSession | null => {
    const token = bearerOf(c.req.raw)
    return token ? deps.sessions.verify(token) : null
  }

  const browserCors = cors({
    origin: (origin) => (origin && http.corsOrigins.includes(origin) ? origin : null),
    allowHeaders: ['Authorization', 'Content-Type', 'Content-Encoding'],
    allowMethods: ['GET', 'HEAD', 'PUT', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    exposeHeaders: ['ETag', 'Last-Modified', 'Content-Length'],
    maxAge: 86400,
  })
  app.use('/auth/*', browserCors)
  app.use('/cloud/*', browserCors)

  app.get('/auth/config', (c) => c.json({ google: deps.google ? { clientId: deps.google.clientId } : null }))

  app.post('/auth/google', async (c) => {
    if (!deps.google) return c.json({ error: 'not-configured' }, 404)
    let credential = ''
    try {
      const body = (await c.req.json()) as { credential?: unknown }
      if (typeof body.credential === 'string') credential = body.credential
    } catch {
      // handled below
    }
    if (!credential) return c.json({ error: 'credential is required' }, 400)

    let identity: GoogleIdentity
    try {
      identity = await deps.google.verify(credential)
    } catch (err) {
      if (err instanceof GoogleSignInError) return c.json({ error: 'invalid-credential', reason: err.reason }, 401)
      console.error('[web-auth] could not check a Google credential:', (err as Error).message)
      return c.json({ error: 'google-unreachable' }, 502)
    }
    if (!deps.google.allowedEmails.includes(identity.email)) {
      console.warn(`[web-auth] sign-in refused: ${identity.email} is not on the list`)
      return c.json({ error: 'not-allowed', email: identity.email }, 403)
    }
    const { token, session } = deps.sessions.create(identity.email, c.req.header('user-agent') ?? '')
    console.log(`[web-auth] ${identity.email} signed in (session ${session.id})`)
    return c.json({ token, email: session.email, expiresAt: session.expiresAt })
  })

  app.get('/auth/session', (c) => {
    const session = sessionOf(c)
    if (!session) return unauthorized(c)
    return c.json({ id: session.id, email: session.email, expiresAt: session.expiresAt })
  })

  app.get('/auth/sessions', (c) => {
    const session = sessionOf(c)
    if (!session) return unauthorized(c)
    return c.json({ items: deps.sessions.listActive().map((s) => ({ ...s, current: s.id === session.id })) })
  })

  app.post('/auth/logout', (c) => {
    const session = sessionOf(c)
    if (!session) return unauthorized(c)
    deps.sessions.revoke(session.id)
    return c.json({ ok: true })
  })

  app.post('/auth/logout-all', (c) => {
    const session = sessionOf(c)
    if (!session) return unauthorized(c)
    const revoked = deps.sessions.revokeAll()
    console.log(`[web-auth] ${session.email} ended every session (${revoked})`)
    return c.json({ ok: true, revoked })
  })

  app.all('/cloud/*', (c) => {
    if (!deps.cloud) return c.json({ error: 'not-configured' }, 404)
    if (!sessionOf(c)) return unauthorized(c)
    return http.forward(c.req.raw, deps.cloud.url, {
      stripPrefix: '/cloud',
      authorization: `Bearer ${deps.cloud.token}`,
      keepBodyEncoding: true,
    })
  })
}
