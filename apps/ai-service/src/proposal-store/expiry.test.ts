import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, type DB } from '../context-store/db'
import { ProposalStore } from './store'
import { ProposalExpiryJob } from './expiry'

const DAY = 24 * 60 * 60 * 1000

let dir: string
let db: DB
let store: ProposalStore

/** Backdate a proposal's created_at and (optionally) inject a message at messageDaysAgo. */
function backdate(
  proposalId: string,
  createdAt: Date,
  messageAt: Date | null = null
): void {
  db.run(`UPDATE proposals SET created_at = ? WHERE id = ?`, [createdAt.toISOString(), proposalId])
  // Backdate the row in proposal_versions as well since it was created at "now" originally.
  db.run(
    `UPDATE proposal_versions SET created_at = ? WHERE proposal_id = ? AND version = 1`,
    [createdAt.toISOString(), proposalId]
  )
  if (messageAt !== null) {
    // Insert a synthetic user message with the given timestamp.
    db.run(
      `INSERT INTO proposal_messages (id, proposal_id, role, text, ref_version, created_at)
       VALUES (?, ?, 'user', '...', 1, ?)`,
      [`msg-${proposalId}`, proposalId, messageAt.toISOString()]
    )
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gtd-exp-'))
  db = openDb(join(dir, 'test.db')).db
  store = new ProposalStore(db)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('ProposalExpiryJob', () => {
  it('expires pending proposals older than 7 days with no messages', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const stale = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'a',
      payload: {},
    })
    backdate(stale.id, new Date(now.getTime() - 10 * DAY))

    const fresh = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'a',
      payload: {},
    })
    backdate(fresh.id, new Date(now.getTime() - 2 * DAY))

    const job = new ProposalExpiryJob(db, store)
    const result = job.run(now)
    expect(result.expired.map((p) => p.id)).toEqual([stale.id])
    expect(store.get(stale.id)!.status).toBe('expired')
    expect(store.get(fresh.id)!.status).toBe('pending')
  })

  it('does not expire proposal with recent comment activity', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const p = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'a',
      payload: {},
    })
    backdate(p.id, new Date(now.getTime() - 10 * DAY), new Date(now.getTime() - 1 * DAY))

    const job = new ProposalExpiryJob(db, store)
    const result = job.run(now)
    expect(result.expired).toHaveLength(0)
    expect(store.get(p.id)!.status).toBe('pending')
  })

  it('expires proposal whose last message is also older than the window', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const p = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'a',
      payload: {},
    })
    backdate(p.id, new Date(now.getTime() - 30 * DAY), new Date(now.getTime() - 14 * DAY))

    const job = new ProposalExpiryJob(db, store)
    const result = job.run(now)
    expect(result.expired.map((p) => p.id)).toEqual([p.id])
    expect(store.get(p.id)!.status).toBe('expired')
    const audit = store.auditLog(p.id)
    const expiredRow = audit.find((a) => a.event === 'expired')!
    expect(expiredRow.actor).toBe('system')
    expect(expiredRow.eventMeta).toEqual({ maxIdleDays: 7 })
  })

  it('skips already-resolved proposals', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const p = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'a',
      payload: {},
    })
    backdate(p.id, new Date(now.getTime() - 30 * DAY))
    store.transition(p.id, 'rejected', 'user')

    const job = new ProposalExpiryJob(db, store)
    const result = job.run(now)
    expect(result.expired).toHaveLength(0)
    expect(store.get(p.id)!.status).toBe('rejected')
  })

  it('respects per-source-agent override', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const tightAgent = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'fast-decay',
      payload: {},
    })
    backdate(tightAgent.id, new Date(now.getTime() - 3 * DAY))

    const looseAgent = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'commitment-detector',
      payload: {},
    })
    backdate(looseAgent.id, new Date(now.getTime() - 3 * DAY))

    const job = new ProposalExpiryJob(db, store, {
      defaultMaxIdleDays: 7,
      perSourceAgentDays: { 'fast-decay': 1 },
    })
    job.run(now)
    expect(store.get(tightAgent.id)!.status).toBe('expired')
    expect(store.get(looseAgent.id)!.status).toBe('pending')
  })
  it('expires reply and wait suggestions after 2 idle days, other suggestions after 7', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const card = (category: string) => {
      const p = store.create({
        type: 'create',
        targetTaskIds: [],
        sourceAgent: 'commitment-detector',
        payload: { kind: 'create', task: { title: 't', metadata: { ai_suggested_category: category } } },
      })
      backdate(p.id, new Date(now.getTime() - 3 * DAY))
      return p
    }
    const reply = card('two_minute')
    const wait = card('waiting')
    const next = card('next')
    const fresh = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'commitment-detector',
      payload: { kind: 'create', task: { title: 't', metadata: { ai_suggested_category: 'two_minute' } } },
    })
    backdate(fresh.id, new Date(now.getTime() - 1 * DAY))

    const result = new ProposalExpiryJob(db, store).run(now)

    expect(result.expired.map((p) => p.id).sort()).toEqual([reply.id, wait.id].sort())
    expect(store.get(next.id)!.status).toBe('pending')
    expect(store.get(fresh.id)!.status).toBe('pending')
    const expiredRow = store.auditLog(reply.id).find((a) => a.event === 'expired')!
    expect(expiredRow.eventMeta).toEqual({ maxIdleDays: 2 })
  })

  it('keeps a reply suggestion alive while it is being discussed', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const p = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'commitment-detector',
      payload: { kind: 'create', task: { title: 't', metadata: { ai_suggested_category: 'two_minute' } } },
    })
    backdate(p.id, new Date(now.getTime() - 5 * DAY), new Date(now.getTime() - 1 * DAY))

    expect(new ProposalExpiryJob(db, store).run(now).expired).toHaveLength(0)
  })

  it('the category window does not apply to proposals about existing tasks', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const p = store.create({
      type: 'modify',
      targetTaskIds: ['task-1'],
      sourceAgent: 'enricher',
      payload: { kind: 'modify', taskId: 'task-1', diff: [], task: { metadata: { ai_suggested_category: 'two_minute' } } },
    })
    backdate(p.id, new Date(now.getTime() - 3 * DAY))

    expect(new ProposalExpiryJob(db, store).run(now).expired).toHaveLength(0)
  })

  it('the category window never lengthens a shorter source-agent window', () => {
    const now = new Date('2026-05-15T00:00:00Z')
    const p = store.create({
      type: 'create',
      targetTaskIds: [],
      sourceAgent: 'fast-decay',
      payload: { kind: 'create', task: { title: 't', metadata: { ai_suggested_category: 'waiting' } } },
    })
    backdate(p.id, new Date(now.getTime() - 36 * 60 * 60 * 1000))

    const job = new ProposalExpiryJob(db, store, {
      defaultMaxIdleDays: 7,
      perSourceAgentDays: { 'fast-decay': 1 },
      perSuggestedCategoryDays: { waiting: 2 },
    })
    const result = job.run(now)
    expect(result.expired.map((x) => x.id)).toEqual([p.id])
    expect(store.auditLog(p.id).find((a) => a.event === 'expired')!.eventMeta).toEqual({ maxIdleDays: 1 })
  })

})
