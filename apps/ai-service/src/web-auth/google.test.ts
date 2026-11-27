import { beforeAll, describe, expect, it } from 'bun:test'
import { createGoogleVerifier, GoogleSignInError, type GoogleKey } from './google'

const CLIENT_ID = 'web-client.apps.example'
const NOW = Date.parse('2026-01-01T00:00:00Z')

let googleKey: CryptoKeyPair
let strangerKey: CryptoKeyPair
let published: GoogleKey[]

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

async function sign(claims: Record<string, unknown>, options: { key?: CryptoKeyPair; kid?: string; alg?: string } = {}): Promise<string> {
  const head = b64({ alg: options.alg ?? 'RS256', kid: options.kid ?? 'key-1', typ: 'JWT' })
  const body = b64(claims)
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', (options.key ?? googleKey).privateKey, new TextEncoder().encode(`${head}.${body}`))
  return `${head}.${body}.${Buffer.from(signature).toString('base64url')}`
}

const claims = (over: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  sub: '1234567890',
  email: 'Person@Example.com',
  email_verified: true,
  name: 'A Person',
  exp: NOW / 1000 + 3600,
  ...over,
})

function verifier(over: { keys?: () => Promise<GoogleKey[]>; now?: () => number } = {}) {
  return createGoogleVerifier({ clientId: CLIENT_ID, fetchKeys: over.keys ?? (async () => published), now: over.now ?? (() => NOW) })
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (err) {
    if (err instanceof GoogleSignInError) return err.reason
    throw err
  }
  return 'accepted'
}

beforeAll(async () => {
  const generate = () =>
    crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, [
      'sign',
      'verify',
    ]) as Promise<CryptoKeyPair>
  googleKey = await generate()
  strangerKey = await generate()
  published = [{ ...(await crypto.subtle.exportKey('jwk', googleKey.publicKey)), kid: 'key-1' }]
})

describe('Google credential check', () => {
  it('accepts a token Google signed for this client', async () => {
    const identity = await verifier()(await sign(claims()))
    expect(identity).toEqual({ sub: '1234567890', email: 'person@example.com', name: 'A Person' })
  })

  it('refuses a token signed by someone else', async () => {
    expect(await reasonOf(verifier()(await sign(claims(), { key: strangerKey })))).toBe('signature')
  })

  it('refuses a token whose content was changed after signing', async () => {
    const [head, , signature] = (await sign(claims())).split('.')
    const forged = `${head}.${b64(claims({ email: 'intruder@example.com' }))}.${signature}`
    expect(await reasonOf(verifier()(forged))).toBe('signature')
  })

  it('refuses a token issued for another application', async () => {
    expect(await reasonOf(verifier()(await sign(claims({ aud: 'another-client' }))))).toBe('audience')
  })

  it('refuses a token from another issuer', async () => {
    expect(await reasonOf(verifier()(await sign(claims({ iss: 'https://accounts.example.com' }))))).toBe('issuer')
  })

  it('refuses an expired token', async () => {
    expect(await reasonOf(verifier()(await sign(claims({ exp: NOW / 1000 - 3600 }))))).toBe('expired')
  })

  it('refuses an unverified address', async () => {
    expect(await reasonOf(verifier()(await sign(claims({ email_verified: false }))))).toBe('unverified')
  })

  it('refuses unsigned and malformed credentials', async () => {
    const unsigned = `${b64({ alg: 'none', kid: 'key-1' })}.${b64(claims())}.`
    expect(await reasonOf(verifier()(unsigned))).toBe('malformed')
    expect(await reasonOf(verifier()(await sign(claims(), { alg: 'HS256' })))).toBe('malformed')
    expect(await reasonOf(verifier()('not a token'))).toBe('malformed')
  })

  it('refuses a key id Google does not publish', async () => {
    expect(await reasonOf(verifier()(await sign(claims(), { kid: 'key-9' })))).toBe('unknown-key')
  })

  it('fetches the keys once and again only when a new key id shows up', async () => {
    let fetches = 0
    let now = NOW
    const verify = verifier({
      keys: async () => {
        fetches++
        return published
      },
      now: () => now,
    })
    await verify(await sign(claims()))
    await verify(await sign(claims()))
    expect(fetches).toBe(1)
    // An unknown key id right after a fetch does not cause another one…
    expect(await reasonOf(verify(await sign(claims(), { kid: 'key-9' })))).toBe('unknown-key')
    expect(fetches).toBe(1)
    // …but it does once a minute has passed (Google rotates its keys).
    now += 61_000
    expect(await reasonOf(verify(await sign(claims(), { kid: 'key-9' })))).toBe('unknown-key')
    expect(fetches).toBe(2)
  })
})
