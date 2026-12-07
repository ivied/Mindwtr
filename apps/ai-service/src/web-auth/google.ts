/**
 * Checks a Google Sign-In credential.
 *
 * The web app shows Google's sign-in button; Google hands the page an ID token
 * (a JWT signed by Google) and the page posts it here. A token is accepted
 * when Google signed it, it was issued for our web client, it has not expired
 * and the address in it is verified. Who is allowed in is decided by the
 * caller, from the address.
 */

const GOOGLE_KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs'
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com'])
const KEYS_TTL_MS = 3_600_000
/** An unknown key id refetches the keys, but not more often than this. */
const KEYS_REFETCH_MIN_MS = 60_000
const CLOCK_SKEW_S = 60

export interface GoogleIdentity {
  /** Google's stable id of the account. */
  sub: string
  /** Lower-cased, verified address. */
  email: string
  name?: string
}

export type GoogleSignInFailure = 'malformed' | 'unknown-key' | 'signature' | 'issuer' | 'audience' | 'expired' | 'unverified'

export class GoogleSignInError extends Error {
  constructor(
    readonly reason: GoogleSignInFailure,
    message: string
  ) {
    super(message)
    this.name = 'GoogleSignInError'
  }
}

export type GoogleKey = JsonWebKey & { kid?: string }

export interface GoogleVerifierOptions {
  clientId: string
  fetchKeys?: () => Promise<GoogleKey[]>
  now?: () => number
}

async function fetchGoogleKeys(): Promise<GoogleKey[]> {
  const res = await fetch(GOOGLE_KEYS_URL, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`Google keys: HTTP ${res.status}`)
  const body = (await res.json()) as { keys?: GoogleKey[] }
  return Array.isArray(body.keys) ? body.keys : []
}

function decodePart<T>(part: string): T {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T
  } catch {
    throw new GoogleSignInError('malformed', 'the credential is not a readable token')
  }
}

export function createGoogleVerifier(options: GoogleVerifierOptions): (credential: string) => Promise<GoogleIdentity> {
  const fetchKeys = options.fetchKeys ?? fetchGoogleKeys
  const now = options.now ?? Date.now
  let keys: GoogleKey[] = []
  let fetchedAt = 0

  async function keyFor(kid: string): Promise<GoogleKey | null> {
    const fresh = now() - fetchedAt < KEYS_TTL_MS
    let key = fresh ? keys.find((k) => k.kid === kid) : undefined
    if (!key && now() - fetchedAt >= (fresh ? KEYS_REFETCH_MIN_MS : 0)) {
      keys = await fetchKeys()
      fetchedAt = now()
      key = keys.find((k) => k.kid === kid)
    }
    return key ?? null
  }

  return async (credential: string): Promise<GoogleIdentity> => {
    const parts = typeof credential === 'string' ? credential.split('.') : []
    if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
      throw new GoogleSignInError('malformed', 'the credential is not a token')
    }
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]
    const header = decodePart<{ alg?: string; kid?: string }>(headerPart)
    if (header.alg !== 'RS256' || !header.kid) throw new GoogleSignInError('malformed', 'unexpected token header')

    const jwk = await keyFor(header.kid)
    if (!jwk) throw new GoogleSignInError('unknown-key', 'the token is signed with a key Google does not publish')
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
    const signed = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      Buffer.from(signaturePart, 'base64url'),
      new TextEncoder().encode(`${headerPart}.${payloadPart}`)
    )
    if (!signed) throw new GoogleSignInError('signature', 'the token signature does not match')

    const claims = decodePart<{
      iss?: string
      aud?: string
      exp?: number
      sub?: string
      email?: string
      email_verified?: boolean | string
      name?: string
    }>(payloadPart)
    if (!claims.iss || !GOOGLE_ISSUERS.has(claims.iss)) throw new GoogleSignInError('issuer', 'the token was not issued by Google')
    if (claims.aud !== options.clientId) throw new GoogleSignInError('audience', 'the token was issued for another application')
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < now() / 1000) {
      throw new GoogleSignInError('expired', 'the token has expired')
    }
    const verified = claims.email_verified === true || claims.email_verified === 'true'
    if (!claims.email || !claims.sub || !verified) throw new GoogleSignInError('unverified', 'the account has no verified address')
    return { sub: claims.sub, email: claims.email.trim().toLowerCase(), ...(claims.name ? { name: claims.name } : {}) }
  }
}
