import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { SESSION_TOKEN_PREFIX, WebSessionStore } from './sessions'

const DAY = 86_400_000
const HOUR = 3_600_000

function setup(ttlDays = 90) {
  const clock = { now: Date.parse('2026-01-01T00:00:00Z') }
  const db = new Database(':memory:')
  const store = new WebSessionStore(db, { ttlDays, now: () => clock.now })
  return { store, clock, db }
}

describe('WebSessionStore', () => {
  it('lets a fresh token in and normalises the address', () => {
    const { store } = setup()
    const { token, session } = store.create('  Person@Example.com ', 'Browser')
    expect(token.startsWith(SESSION_TOKEN_PREFIX)).toBe(true)
    expect(session.email).toBe('person@example.com')
    expect(store.verify(token)?.id).toBe(session.id)
  })

  it('stores a hash, not the token', () => {
    const { store, db } = setup()
    const { token } = store.create('person@example.com')
    const dump = JSON.stringify(db.query('SELECT * FROM web_sessions').all())
    expect(dump.includes(token)).toBe(false)
  })

  it('refuses unknown and foreign tokens', () => {
    const { store } = setup()
    store.create('person@example.com')
    expect(store.verify(`${SESSION_TOKEN_PREFIX}nope`)).toBeNull()
    expect(store.verify('a-service-token')).toBeNull()
    expect(store.verify('')).toBeNull()
  })

  it('expires a session that is not used', () => {
    const { store, clock } = setup(90)
    const { token } = store.create('person@example.com')
    clock.now += 90 * DAY + 1
    expect(store.verify(token)).toBeNull()
  })

  it('keeps a session alive while it is used', () => {
    const { store, clock } = setup(90)
    const { token } = store.create('person@example.com')
    for (let i = 0; i < 6; i++) {
      clock.now += 60 * DAY
      expect(store.verify(token)).not.toBeNull()
    }
  })

  it('does not write on every request', () => {
    const { store, clock } = setup()
    const { token, session } = store.create('person@example.com')
    clock.now += HOUR / 2
    expect(store.verify(token)?.lastSeenAt).toBe(session.lastSeenAt)
    clock.now += HOUR
    expect(store.verify(token)?.lastSeenAt).not.toBe(session.lastSeenAt)
  })

  it('ends one session without touching the others', () => {
    const { store } = setup()
    const a = store.create('person@example.com', 'laptop')
    const b = store.create('person@example.com', 'phone')
    expect(store.revoke(a.session.id)).toBe(true)
    expect(store.revoke(a.session.id)).toBe(false)
    expect(store.verify(a.token)).toBeNull()
    expect(store.verify(b.token)).not.toBeNull()
    expect(store.listActive().map((s) => s.label)).toEqual(['phone'])
  })

  it('ends every session, or every session of one address', () => {
    const { store } = setup()
    const a = store.create('one@example.com')
    const b = store.create('two@example.com')
    expect(store.revokeAll('ONE@example.com')).toBe(1)
    expect(store.verify(a.token)).toBeNull()
    expect(store.verify(b.token)).not.toBeNull()
    expect(store.revokeAll()).toBe(1)
    expect(store.listActive()).toEqual([])
  })
})
