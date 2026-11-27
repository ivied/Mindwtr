/**
 * One-time Google sign-in for the Gmail channel. Adds one mailbox to
 * DATA_DIR/gmail.json with read-only access (`gmail.readonly`); run it once per
 * mailbox. GmailChannel reuses the stored token and never prompts.
 *
 * Needs an OAuth client of type "Desktop app" from a Google Cloud project with
 * the Gmail API enabled. Give it as GMAIL_CLIENT_SECRET_FILE (the JSON Google
 * lets you download) or as GMAIL_OAUTH_CLIENT_ID + GMAIL_OAUTH_CLIENT_SECRET.
 * When a mailbox is already connected, the client stored with it is reused.
 *
 * Designed to run non-TTY (e.g. driven by an agent): it prints a link, the
 * user opens it in a browser ON THIS MACHINE and approves, Google redirects to
 * a local port, and the script finishes by itself.
 *
 *   GMAIL_CLIENT_SECRET_FILE=~/client_secret.json DATA_DIR=<data volume path> \
 *     bun run scripts/gmail-login.ts
 *
 * Optional: GMAIL_LOGIN_HINT=<address> preselects the account in Google's
 * dialog; GMAIL_LOGIN_PORT fixes the local port (default: any free one);
 * GMAIL_LOGIN_WAIT_MIN is how long to wait for the approval (default 10).
 * Then restart the service.
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import {
  buildAuthUrl,
  exchangeCode,
  gmailSettingsFile,
  loadGmailSettings,
  parseClientSecretFile,
  saveGmailAccount,
  type GmailOAuthClient,
} from '../src/channels/gmail-auth'

const dataDir = process.env.DATA_DIR ?? './data'
const settingsPath = gmailSettingsFile(dataDir)
const WAIT_MS = Math.max(1, Number(process.env.GMAIL_LOGIN_WAIT_MIN ?? 10) || 10) * 60 * 1000

const b64url = (buf: Buffer): string => buf.toString('base64url')

async function resolveClient(): Promise<GmailOAuthClient | null> {
  const file = process.env.GMAIL_CLIENT_SECRET_FILE
  if (file) {
    const path = file.startsWith('~/') ? `${homedir()}${file.slice(1)}` : file
    const client = parseClientSecretFile(await readFile(path, 'utf8'))
    if (!client) {
      console.error(`${path} does not look like a Google OAuth client file (no installed/web client_id and client_secret)`)
      process.exit(1)
    }
    return client
  }
  const clientId = process.env.GMAIL_OAUTH_CLIENT_ID ?? ''
  const clientSecret = process.env.GMAIL_OAUTH_CLIENT_SECRET ?? ''
  if (clientId && clientSecret) return { clientId, clientSecret }
  return (await loadGmailSettings(settingsPath)).client
}

const client = await resolveClient()
if (!client) {
  console.error(
    'No OAuth client: set GMAIL_CLIENT_SECRET_FILE, or GMAIL_OAUTH_CLIENT_ID and GMAIL_OAUTH_CLIENT_SECRET (Google Cloud console → Credentials → OAuth client ID → Desktop app; enable the Gmail API in the same project)'
  )
  process.exit(1)
}

const state = b64url(randomBytes(24))
const codeVerifier = b64url(randomBytes(48))
const codeChallenge = b64url(createHash('sha256').update(codeVerifier).digest())

let finish: (result: { code: string } | { error: string }) => void = () => {}
const answered = new Promise<{ code: string } | { error: string }>((resolve) => {
  finish = resolve
})

const page = (text: string): Response =>
  new Response(`<!doctype html><meta charset="utf-8"><title>Gmail</title><p style="font:16px system-ui;margin:3em">${text}</p>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  })

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: Number(process.env.GMAIL_LOGIN_PORT ?? 0),
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname !== '/callback') return new Response('not found', { status: 404 })
    if (url.searchParams.get('state') !== state) return page('This link does not belong to the sign-in that is waiting. Start again from the terminal.')
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    if (error || !code) {
      finish({ error: error ?? 'no code in the redirect' })
      return page('The sign-in was not completed. You can close this tab.')
    }
    finish({ code })
    return page('Done — the mailbox is connected for reading. You can close this tab.')
  },
})

const redirectUri = `http://127.0.0.1:${server.port}/callback`
console.log('Open this link in a browser on this machine and approve read-only access to the mailbox:\n')
console.log(buildAuthUrl({ clientId: client.clientId, redirectUri, state, codeChallenge, loginHint: process.env.GMAIL_LOGIN_HINT }))
console.log(`\n⏳ waiting for the approval (up to ${WAIT_MS / 60000} minutes)...`)

const result = await Promise.race([
  answered,
  new Promise<{ error: string }>((resolve) => setTimeout(() => resolve({ error: 'timed out waiting for the approval' }), WAIT_MS)),
])
// Let the browser receive the page before the port closes.
await new Promise((r) => setTimeout(r, 500))
await server.stop()

if ('error' in result) {
  console.error(`✗ ${result.error}`)
  process.exit(1)
}

const { accessToken, refreshToken } = await exchangeCode(client, { code: result.code, codeVerifier, redirectUri })
const profileRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
  headers: { Authorization: `Bearer ${accessToken}` },
})
if (!profileRes.ok) {
  console.error(`✗ signed in, but the Gmail API refused the first request: HTTP ${profileRes.status} ${(await profileRes.text()).slice(0, 300)}`)
  console.error('  Is the Gmail API enabled in the Google Cloud project of this OAuth client?')
  process.exit(1)
}
const profile = (await profileRes.json()) as { emailAddress?: string; messagesTotal?: number }
if (!profile.emailAddress) {
  console.error('✗ the Gmail API did not say which mailbox this is')
  process.exit(1)
}

await saveGmailAccount(settingsPath, client, { email: profile.emailAddress, refreshToken })
const connected = (await loadGmailSettings(settingsPath)).accounts.map((a) => a.email)
console.log(`✓ ${profile.emailAddress} connected (read-only). Mailboxes in ${settingsPath}: ${connected.join(', ')}`)
console.log('  Restart the service for the channel to pick it up.')
process.exit(0)
