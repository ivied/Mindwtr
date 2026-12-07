/**
 * Sign-ins of the web app.
 *
 * A person signs in once per browser and gets a session token; the web app
 * sends it as a bearer token where it used to send the service token that was
 * baked into the bundle. Only a hash of the token is stored, so a copy of the
 * database does not let anyone in.
 *
 * A session lives for `ttlDays` after it was last used: an active browser
 * never has to sign in again, an abandoned one stops working by itself.
 */
import type { Database } from 'bun:sqlite'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS web_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS web_sessions_email ON web_sessions (email);
`

export const SESSION_TOKEN_PREFIX = 'gtdw_'
const DAY_MS = 86_400_000
/** How stale `last_seen_at` may get before a request writes it again. */
const TOUCH_INTERVAL_MS = 3_600_000
const MAX_LABEL = 200

export interface WebSession {
  id: string
  email: string
  /** What signed in — the browser's User-Agent, for the list of sign-ins. */
  label: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
}

interface Row {
  id: string
  email: string
  label: string
  created_at: string
  last_seen_at: string
  expires_at: string
}

const toSession = (row: Row): WebSession => ({
  id: row.id,
  email: row.email,
  label: row.label,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  expiresAt: row.expires_at,
})

const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export interface WebSessionStoreOptions {
  ttlDays?: number
  now?: () => number
}

export class WebSessionStore {
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(
    private readonly db: Database,
    options: WebSessionStoreOptions = {}
  ) {
    const days = options.ttlDays ?? 90
    this.ttlMs = (Number.isFinite(days) && days > 0 ? days : 90) * DAY_MS
    this.now = options.now ?? Date.now
    db.exec(SCHEMA)
  }

  /** Start a session. The token is returned once and cannot be read back. */
  create(email: string, label = ''): { token: string; session: WebSession } {
    const token = SESSION_TOKEN_PREFIX + randomBytes(32).toString('base64url')
    const nowMs = this.now()
    const row: Row = {
      id: randomUUID(),
      email: email.trim().toLowerCase(),
      label: label.slice(0, MAX_LABEL),
      created_at: new Date(nowMs).toISOString(),
      last_seen_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + this.ttlMs).toISOString(),
    }
    this.db
      .query(
        'INSERT INTO web_sessions (id, token_hash, email, label, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(row.id, hashToken(token), row.email, row.label, row.created_at, row.last_seen_at, row.expires_at)
    return { token, session: toSession(row) }
  }

  /** The live session behind a token, or null. Using a session keeps it alive. */
  verify(token: string): WebSession | null {
    if (!token.startsWith(SESSION_TOKEN_PREFIX)) return null
    const row = this.db
      .query(
        'SELECT id, email, label, created_at, last_seen_at, expires_at FROM web_sessions WHERE token_hash = ? AND revoked_at IS NULL'
      )
      .get(hashToken(token)) as Row | null
    if (!row) return null
    const nowMs = this.now()
    if (Date.parse(row.expires_at) <= nowMs) return null
    if (nowMs - Date.parse(row.last_seen_at) >= TOUCH_INTERVAL_MS) {
      row.last_seen_at = new Date(nowMs).toISOString()
      row.expires_at = new Date(nowMs + this.ttlMs).toISOString()
      this.db.query('UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(row.last_seen_at, row.expires_at, row.id)
    }
    return toSession(row)
  }

  /** End one session. Returns false when there was nothing to end. */
  revoke(id: string): boolean {
    const res = this.db
      .query('UPDATE web_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(new Date(this.now()).toISOString(), id)
    return res.changes > 0
  }

  /** End every session, or every session of one address. Returns how many. */
  revokeAll(email?: string): number {
    const at = new Date(this.now()).toISOString()
    const res = email
      ? this.db.query('UPDATE web_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND email = ?').run(at, email.trim().toLowerCase())
      : this.db.query('UPDATE web_sessions SET revoked_at = ? WHERE revoked_at IS NULL').run(at)
    return res.changes
  }

  /** Sessions that still let someone in, most recently used first. */
  listActive(): WebSession[] {
    const rows = this.db
      .query(
        'SELECT id, email, label, created_at, last_seen_at, expires_at FROM web_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC'
      )
      .all(new Date(this.now()).toISOString()) as Row[]
    return rows.map(toSession)
  }
}
