import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { gzipSync } from 'node:zlib'
import { createHttpServer } from '../http/server'
import { GoogleSignInError } from './google'
import { WebSessionStore } from './sessions'

const SERVICE_TOKEN = 'service-token'
const CLOUD_TOKEN = 'cloud-token'
const ORIGIN = 'https://app.example'

type Seen = { method: string; path: string; auth: string | null; encoding: string | null; body: Buffer }
let worker: ReturnType<typeof Bun.serve>
let cloud: ReturnType<typeof Bun.serve>
const workerSeen: Seen[] = []
const cloudSeen: Seen[] = []

// Other test files replace global.fetch with mocks and leave them in place.
const fetchBefore = globalThis.fetch

function recorder(seen: Seen[], name: string) {
  return async (req: Request) => {
    const url = new URL(req.url)
    seen.push({
      method: req.method,
      path: url.pathname + url.search,
      auth: req.headers.get('authorization'),
      encoding: req.headers.get('content-encoding'),
      body: Buffer.from(await req.arrayBuffer()),
    })
    return Response.json({ from: name }, { headers: { etag: '"rev-7"', 'access-control-allow-origin': '*' } })
  }
}

beforeAll(() => {
  globalThis.fetch = Bun.fetch as typeof fetch
  worker = Bun.serve({ port: 0, fetch: recorder(workerSeen, 'worker') })
  cloud = Bun.serve({ port: 0, fetch: recorder(cloudSeen, 'cloud') })
})
afterAll(() => {
  globalThis.fetch = fetchBefore
  worker.stop(true)
  cloud.stop(true)
})

function gateway(options: { google?: boolean; cloud?: boolean } = {}) {
  const sessions = new WebSessionStore(new Database(':memory:'))
  const server = createHttpServer({
    port: 0,
    authToken: SERVICE_TOKEN,
    corsOrigins: [ORIGIN],
    capture: async () => {
      throw new Error('not here')
    },
    contextStore: null,
    proposals: null,
    persons: null,
    proxyTo: `http://127.0.0.1:${worker.port}`,
    webAuth: {
      sessions,
      google:
        options.google === false
          ? null
          : {
              clientId: 'web-client',
              allowedEmails: ['owner@example.com'],
              verify: async (credential) => {
                if (credential === 'owner') return { sub: '1', email: 'owner@example.com' }
                if (credential === 'stranger') return { sub: '2', email: 'stranger@example.com' }
                if (credential === 'outage') throw new Error('keys unavailable')
                throw new GoogleSignInError('signature', 'bad signature')
              },
            },
      cloud: options.cloud === false ? null : { url: `http://127.0.0.1:${cloud.port}`, token: CLOUD_TOKEN },
    },
  })
  const call = (path: string, init: RequestInit & { token?: string } = {}) => {
    const headers = new Headers(init.headers)
    if (init.token) headers.set('authorization', `Bearer ${init.token}`)
    return server.handler(new Request(`http://gateway${path}`, { ...init, headers }))
  }
  const signIn = async (credential = 'owner') =>
    call('/auth/google', { method: 'POST', body: JSON.stringify({ credential }), headers: { 'content-type': 'application/json', 'user-agent': 'TestBrowser' } })
  const session = async () => ((await (await signIn()).json()) as { token: string }).token
  return { call, signIn, session, sessions }
}

describe('web sign-in', () => {
  it('tells the sign-in screen which Google client to use', async () => {
    expect(await (await gateway().call('/auth/config')).json()).toEqual({ google: { clientId: 'web-client' } })
    expect(await (await gateway({ google: false }).call('/auth/config')).json()).toEqual({ google: null })
  })

  it('starts a session for an allowed address', async () => {
    const { signIn, sessions } = gateway()
    const res = await signIn('owner')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { token: string; email: string; expiresAt: string }
    expect(body.email).toBe('owner@example.com')
    expect(sessions.verify(body.token)?.label).toBe('TestBrowser')
  })

  it('refuses an address that is not on the list, and starts nothing', async () => {
    const { signIn, sessions } = gateway()
    const res = await signIn('stranger')
    expect(res.status).toBe(403)
    expect(sessions.listActive()).toEqual([])
  })

  it('refuses a credential Google did not sign', async () => {
    const { signIn, sessions } = gateway()
    const res = await signIn('forged')
    expect(res.status).toBe(401)
    expect(((await res.json()) as { reason: string }).reason).toBe('signature')
    expect(sessions.listActive()).toEqual([])
  })

  it('does not call an outage a bad credential', async () => {
    expect((await gateway().signIn('outage')).status).toBe(502)
  })

  it('asks for a credential, and is off without Google', async () => {
    const { call } = gateway()
    expect((await call('/auth/google', { method: 'POST', body: '{}' })).status).toBe(400)
    expect((await gateway({ google: false }).signIn('owner')).status).toBe(404)
  })

  it('reports the session behind a token', async () => {
    const { call, session } = gateway()
    const token = await session()
    const res = await call('/auth/session', { token })
    expect(res.status).toBe(200)
    expect(((await res.json()) as { email: string }).email).toBe('owner@example.com')
    expect((await call('/auth/session')).status).toBe(401)
    expect((await call('/auth/session', { token: 'gtdw_guess' })).status).toBe(401)
    // The service token is not a web session.
    expect((await call('/auth/session', { token: SERVICE_TOKEN })).status).toBe(401)
  })

  it('logs one browser out, or all of them', async () => {
    const { call, session } = gateway()
    const [laptop, phone, tablet] = [await session(), await session(), await session()]
    const list = (await (await call('/auth/sessions', { token: laptop })).json()) as { items: Array<{ current: boolean }> }
    expect(list.items.length).toBe(3)
    expect(list.items.filter((s) => s.current).length).toBe(1)

    expect((await call('/auth/logout', { method: 'POST', token: laptop })).status).toBe(200)
    expect((await call('/auth/session', { token: laptop })).status).toBe(401)
    expect((await call('/auth/session', { token: phone })).status).toBe(200)

    const all = await call('/auth/logout-all', { method: 'POST', token: phone })
    expect(((await all.json()) as { revoked: number }).revoked).toBe(2)
    expect((await call('/auth/session', { token: tablet })).status).toBe(401)
    expect((await call('/auth/logout-all', { method: 'POST', token: phone })).status).toBe(401)
  })

  it('answers the browser preflight for its own origin only', async () => {
    const { call } = gateway()
    const preflight = (origin: string, path: string) =>
      call(path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'authorization,content-encoding' } })
    const ok = await preflight(ORIGIN, '/cloud/v1/data')
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(ok.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('content-encoding')
    expect((await preflight('https://elsewhere.example', '/auth/google')).headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('service routes with a web session', () => {
  it('still lets the service token through, unchanged', async () => {
    const { call } = gateway()
    const before = workerSeen.length
    const res = await call('/v1/proposals?limit=1', { token: SERVICE_TOKEN })
    expect(res.status).toBe(200)
    expect(workerSeen.length).toBe(before + 1)
    expect(workerSeen.at(-1)).toMatchObject({ path: '/v1/proposals?limit=1', auth: `Bearer ${SERVICE_TOKEN}` })
  })

  it('lets a session through and passes it on with the service token', async () => {
    const { call, session } = gateway()
    const token = await session()
    const res = await call('/v1/proposals', { token })
    expect(res.status).toBe(200)
    expect(workerSeen.at(-1)?.auth).toBe(`Bearer ${SERVICE_TOKEN}`)
  })

  it('lets nobody else through, and asks the full service nothing', async () => {
    const { call, session, sessions } = gateway()
    const token = await session()
    sessions.revokeAll()
    const before = workerSeen.length
    for (const init of [{}, { token: 'wrong' }, { token }, { headers: { authorization: 'Basic abc' } }]) {
      expect((await call('/v1/proposals', init)).status).toBe(401)
    }
    expect(workerSeen.length).toBe(before)
  })
})

describe('the task cloud for a signed-in browser', () => {
  it('passes requests on with the cloud token and without the prefix', async () => {
    const { call, session } = gateway()
    const token = await session()
    const res = await call('/cloud/v1/data?x=1', { token, headers: { origin: ORIGIN } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ from: 'cloud' })
    expect(cloudSeen.at(-1)).toMatchObject({ method: 'GET', path: '/v1/data?x=1', auth: `Bearer ${CLOUD_TOKEN}` })
    // The browser can read the revision, and gets one set of CORS headers.
    expect(res.headers.get('etag')).toBe('"rev-7"')
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(res.headers.get('access-control-expose-headers')?.toLowerCase()).toContain('etag')
  })

  it('reports the size of the data on HEAD, over a real connection', async () => {
    const sized = Bun.serve({ port: 0, fetch: () => new Response(null, { headers: { 'content-length': '1534335', etag: '"rev-8"' } }) })
    const sessions = new WebSessionStore(new Database(':memory:'))
    const front = Bun.serve({
      port: 0,
      fetch: createHttpServer({
        port: 0,
        authToken: SERVICE_TOKEN,
        capture: async () => {
          throw new Error('not here')
        },
        contextStore: null,
        proposals: null,
        persons: null,
        proxyTo: `http://127.0.0.1:${worker.port}`,
        webAuth: { sessions, google: null, cloud: { url: `http://127.0.0.1:${sized.port}`, token: CLOUD_TOKEN } },
      }).handler,
    })
    try {
      const { token } = sessions.create('owner@example.com')
      const res = await fetch(`http://127.0.0.1:${front.port}/cloud/v1/data`, { method: 'HEAD', headers: { authorization: `Bearer ${token}` } })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-length')).toBe('1534335')
      expect(res.headers.get('etag')).toBe('"rev-8"')
    } finally {
      front.stop(true)
      sized.stop(true)
    }
  })

  it('passes a compressed body on as it came', async () => {
    const { call, session } = gateway()
    const token = await session()
    const packed = gzipSync(JSON.stringify({ tasks: [{ id: 't1' }] }))
    const res = await call('/cloud/v1/data', { method: 'PUT', token, body: packed, headers: { 'content-encoding': 'gzip', 'content-type': 'application/json' } })
    expect(res.status).toBe(200)
    const got = cloudSeen.at(-1)!
    expect(got.method).toBe('PUT')
    expect(got.encoding).toBe('gzip')
    expect(got.body.equals(packed)).toBe(true)
  })

  it('is closed without a session — the service token does not open it', async () => {
    const { call } = gateway()
    const before = cloudSeen.length
    expect((await call('/cloud/v1/data')).status).toBe(401)
    expect((await call('/cloud/v1/data', { token: SERVICE_TOKEN })).status).toBe(401)
    expect((await call('/cloud/v1/data', { token: CLOUD_TOKEN })).status).toBe(401)
    expect(cloudSeen.length).toBe(before)
  })

  it('is off when no cloud is configured', async () => {
    const { call, session } = gateway({ cloud: false })
    expect((await call('/cloud/v1/data', { token: await session() })).status).toBe(404)
  })
})
