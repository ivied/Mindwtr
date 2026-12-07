import { expect, test } from 'bun:test'
import { openChatIndex } from './chat-index'
import { dueSessions, parseReview, reviewDue, reviewSessions, type Review } from './session-review'

const NOW = new Date('2026-01-10T09:00:00Z')

function seeded() {
  const db = openChatIndex(':memory:')
  const add = db.query('INSERT INTO messages (uuid, session_id, role, ts, cwd, text) VALUES (?, ?, ?, ?, ?, ?)')
  add.run('1', 'yesterday', 'user', '2026-01-09T10:00:00Z', '/work', 'collect the numbers, token sk-abcdefghijklmnopqrstuvwx')
  add.run('2', 'yesterday', 'assistant', '2026-01-09T10:05:00Z', '/work', 'Collected. Which chart do you want?')
  add.run('3', 'just-now', 'user', '2026-01-10T08:50:00Z', '/work', 'still typing')
  add.run('4', 'old', 'user', '2026-01-01T10:00:00Z', '/work', 'long ago')
  return db
}

const tasks = [{ id: 't1', title: 'Ship the report', status: 'next' }]

test('reviews the conversations that went quiet, once per change', async () => {
  const db = seeded()
  expect(dueSessions(db, NOW).map((d) => d.session_id)).toEqual(['yesterday'])

  const sent: Review[] = []
  const prompts: string[] = []
  const api = { tasks: async () => tasks, send: async (reviews: Review[]) => void sent.push(...reviews) }
  const ask = async (prompt: string) => {
    prompts.push(prompt)
    return '```json\n{"title":"Report numbers","state":"open","summary":"Numbers collected.","openItems":["pick the chart"],"nextStep":"Pick the chart","taskId":"t1","confident":true}\n```'
  }
  expect(await reviewSessions(db, api, { now: () => NOW, ask })).toEqual({ reviewed: 1, failed: 0 })
  expect(sent[0]).toMatchObject({ sessionId: 'yesterday', cwd: '/work', lastActiveAt: '2026-01-09T10:05:00Z', state: 'open', taskId: 't1', confident: true })
  expect(prompts[0]).toContain('t1 | next | Ship the report')
  expect(prompts[0]).toContain('Which chart do you want?')
  expect(prompts[0]).not.toContain('sk-abcdefghijklmnopqrstuvwx')

  expect(await reviewSessions(db, api, { now: () => NOW, ask })).toEqual({ reviewed: 0, failed: 0 })
  db.run("INSERT INTO messages (uuid, session_id, role, ts, cwd, text) VALUES ('5', 'yesterday', 'user', '2026-01-10T07:00:00Z', '/work', 'bars')")
  expect(dueSessions(db, NOW).map((d) => d.session_id)).toEqual(['yesterday'])
})

test('a conversation the judge failed on is taken again', async () => {
  const db = seeded()
  const api = { tasks: async () => tasks, send: async () => {} }
  expect(await reviewSessions(db, api, { now: () => NOW, ask: async () => 'sorry, no' })).toEqual({ reviewed: 0, failed: 1 })
  expect(dueSessions(db, NOW)).toHaveLength(1)
})

test('parseReview trusts only tasks from the list', () => {
  const due = { session_id: 's', last_ts: 't', cwd: null }
  const review = parseReview('{"summary":"Done.","state":"done","nextStep":"x","openItems":["y"],"taskId":"invented","confident":true}', due, tasks)
  expect(review).toMatchObject({ state: 'done', openItems: [], nextStep: '', taskId: null, confident: false, title: 'Done.' })
  expect(parseReview('{"state":"open"}', due, tasks)).toBeNull()
})

test('reviewDue fires once a day, after the hour', () => {
  const db = openChatIndex(':memory:')
  const at = (h: number, d = 10) => new Date(2026, 0, d, h, 0, 0)
  expect(reviewDue(db, at(6), 7)).toBe(false)
  expect(reviewDue(db, at(7), 7)).toBe(true)
  expect(reviewDue(db, at(12), 7)).toBe(false)
  expect(reviewDue(db, at(8, 11), 7)).toBe(true)
})
