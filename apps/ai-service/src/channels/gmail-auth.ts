/**
 * Google sign-in for the Gmail channel: its settings file and the tokens.
 *
 * Access is read-only (`gmail.readonly`). A one-time login
 * (scripts/gmail-login.ts) writes DATA_DIR/gmail.json — the OAuth client and a
 * refresh token per mailbox; the channel only ever reuses it and never
 * prompts. Everything the channel needs is in that file, so connecting a
 * mailbox takes a restart, not a change of the container's environment.
 */

import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly'
export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export interface GmailOAuthClient {
  clientId: string
  clientSecret: string
}

export interface GmailAccount {
  email: string
  refreshToken: string
}

/** DATA_DIR/gmail.json. The optional fields tune the channel; see GmailChannel for the defaults. */
export interface GmailSettings {
  client: GmailOAuthClient | null
  accounts: GmailAccount[]
  /** Extra Gmail search terms added to every poll, e.g. `-label:newsletters`. */
  query?: string
  pollIntervalMs?: number
  /** How many days back the first poll of a new mailbox looks. */
  backfillDays?: number
  maxBodyChars?: number
}

export function gmailSettingsFile(dataDir: string): string {
  return join(dataDir, 'gmail.json')
}

const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)

export async function loadGmailSettings(path: string): Promise<GmailSettings> {
  const empty: GmailSettings = { client: null, accounts: [] }
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return empty
  }
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw) as Record<string, unknown>
  } catch {
    console.error(`[gmail] ${path} is not valid JSON — no mailbox is connected`)
    return empty
  }
  const c = data.client as Partial<GmailOAuthClient> | null | undefined
  const client = c && typeof c.clientId === 'string' && typeof c.clientSecret === 'string' && c.clientId && c.clientSecret
    ? { clientId: c.clientId, clientSecret: c.clientSecret }
    : null
  const accounts = (Array.isArray(data.accounts) ? data.accounts : []).flatMap((a) => {
    const acc = a as Partial<GmailAccount> | null
    return acc && typeof acc.email === 'string' && typeof acc.refreshToken === 'string' && acc.email && acc.refreshToken
      ? [{ email: acc.email.toLowerCase(), refreshToken: acc.refreshToken }]
      : []
  })
  return {
    client,
    accounts,
    ...(typeof data.query === 'string' && data.query.trim() ? { query: data.query.trim() } : {}),
    ...(positive(data.pollIntervalMs) ? { pollIntervalMs: positive(data.pollIntervalMs) } : {}),
    ...(positive(data.backfillDays) ? { backfillDays: positive(data.backfillDays) } : {}),
    ...(positive(data.maxBodyChars) ? { maxBodyChars: positive(data.maxBodyChars) } : {}),
  }
}

/**
 * Add a mailbox or replace its token, and record the client it was signed in
 * with. Tuning fields already in the file are kept. The file is readable by
 * the owner only.
 */
export async function saveGmailAccount(path: string, client: GmailOAuthClient, account: GmailAccount): Promise<void> {
  const current = await loadGmailSettings(path)
  const email = account.email.toLowerCase()
  const next: GmailSettings = {
    ...current,
    client,
    accounts: [...current.accounts.filter((a) => a.email !== email), { email, refreshToken: account.refreshToken }],
  }
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  await chmod(path, 0o600)
}

/** Google's client file ("Desktop app" or "Web" client), as downloaded from the console. */
export function parseClientSecretFile(raw: string): GmailOAuthClient | null {
  try {
    const data = JSON.parse(raw) as Record<string, { client_id?: unknown; client_secret?: unknown } | undefined>
    const entry = data.installed ?? data.web
    const clientId = typeof entry?.client_id === 'string' ? entry.client_id : ''
    const clientSecret = typeof entry?.client_secret === 'string' ? entry.client_secret : ''
    return clientId && clientSecret ? { clientId, clientSecret } : null
  } catch {
    return null
  }
}

export function buildAuthUrl(opts: {
  clientId: string
  redirectUri: string
  state: string
  codeChallenge: string
  loginHint?: string
}): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT)
  url.searchParams.set('client_id', opts.clientId)
  url.searchParams.set('redirect_uri', opts.redirectUri)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('scope', GMAIL_SCOPE)
  // offline + consent: Google returns a refresh token only on a fresh consent.
  url.searchParams.set('access_type', 'offline')
  url.searchParams.set('prompt', 'consent')
  url.searchParams.set('state', opts.state)
  url.searchParams.set('code_challenge', opts.codeChallenge)
  url.searchParams.set('code_challenge_method', 'S256')
  if (opts.loginHint) url.searchParams.set('login_hint', opts.loginHint)
  return url.toString()
}

/** The sign-in was revoked or expired: only a new login fixes it. */
export class GmailAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GmailAuthError'
  }
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}

async function tokenRequest(fetchFn: Fetch, params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => ({}))) as TokenResponse
  if (!res.ok || body.error) {
    const reason = [body.error, body.error_description].filter(Boolean).join(': ') || `HTTP ${res.status}`
    if (body.error === 'invalid_grant' || body.error === 'invalid_client' || body.error === 'unauthorized_client') {
      throw new GmailAuthError(reason)
    }
    throw new Error(`Google token endpoint: ${reason}`)
  }
  return body
}

/** Redeem the code from the sign-in redirect. Throws when Google gave no refresh token. */
export async function exchangeCode(
  client: GmailOAuthClient,
  opts: { code: string; codeVerifier: string; redirectUri: string },
  fetchFn: Fetch = fetch
): Promise<{ accessToken: string; refreshToken: string }> {
  const body = await tokenRequest(fetchFn, {
    grant_type: 'authorization_code',
    code: opts.code,
    code_verifier: opts.codeVerifier,
    redirect_uri: opts.redirectUri,
    client_id: client.clientId,
    client_secret: client.clientSecret,
  })
  if (!body.access_token || !body.refresh_token) {
    throw new Error('Google returned no refresh token — remove the app at myaccount.google.com/permissions and sign in again')
  }
  return { accessToken: body.access_token, refreshToken: body.refresh_token }
}

/** Access tokens for one mailbox, refreshed a minute before they run out. */
export class GmailTokenSource {
  private accessToken = ''
  private expiresAt = 0
  private inflight: Promise<string> | null = null

  constructor(
    private client: GmailOAuthClient,
    private refreshToken: string,
    private fetchFn: Fetch = fetch,
    private now: () => number = Date.now
  ) {}

  /** `force` drops the cached token — use it after the API answered 401. */
  token(force = false): Promise<string> {
    if (!force && this.accessToken && this.now() < this.expiresAt - 60_000) return Promise.resolve(this.accessToken)
    this.inflight ??= this.refresh().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  private async refresh(): Promise<string> {
    const body = await tokenRequest(this.fetchFn, {
      grant_type: 'refresh_token',
      refresh_token: this.refreshToken,
      client_id: this.client.clientId,
      client_secret: this.client.clientSecret,
    })
    if (!body.access_token) throw new Error('Google token endpoint returned no access token')
    this.accessToken = body.access_token
    this.expiresAt = this.now() + (body.expires_in ?? 3600) * 1000
    return this.accessToken
  }
}
