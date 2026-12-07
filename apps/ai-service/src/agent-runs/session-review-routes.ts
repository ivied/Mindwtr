/**
 * Morning reviews of the user's own Claude Code conversations: for each session
 * they worked in, what came out of it, what is left, and which task it belongs
 * to — so that a finished-looking session with a loose end is not lost.
 *
 * The runner writes the reviews (apps/agent-runner/src/session-review.ts): it
 * has the conversations, reads them and judges them there. This server keeps
 * the result, ties a session to its task and shows the rest to the user:
 *
 *   GET  /v1/session-reviews/tasks            runner: the open tasks a session may belong to
 *   POST /v1/session-reviews  { reviews }     runner: reviews in; a confident match is written into the task
 *
 *   GET  /v1/session-reviews?all=1            sessions with a loose end and no task (all=1: every review)
 *   POST /v1/session-reviews/:id/dismiss      the user dealt with it
 *   POST /v1/session-reviews/:id/task         make an inbox task out of it
 *
 * A session tied to a task is a line in that task's description, replaced when
 * the session is reviewed again.
 */

import type { Hono } from 'hono'
import type { CreateTaskParams, Task } from '../api/mindwtr-client'
import type { DB } from '../context-store/db'

export const SESSION_REVIEWS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS session_reviews (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  cwd TEXT,
  last_active_at TEXT,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  open_items TEXT NOT NULL,
  next_step TEXT NOT NULL,
  task_id TEXT,
  task_title TEXT,
  linked TEXT,
  dismissed_at TEXT,
  reviewed_at TEXT NOT NULL
);
`

/** What the runner sends about one session. Texts arrive with secrets masked. */
export interface ReviewInput {
  sessionId: string
  title: string
  cwd: string | null
  lastActiveAt: string | null
  /** `open`: something is left for the user or the agent; `done`: nothing is. */
  state: 'open' | 'done'
  summary: string
  openItems: string[]
  nextStep: string
  /** The task the session works on, when the reviewer found one. */
  taskId: string | null
  /** The match is beyond doubt: only then is the task written to. */
  confident: boolean
}

export interface ReviewRecord extends Omit<ReviewInput, 'confident'> {
  taskTitle: string | null
  /** `auto`: tied to the task by the review; `created`: the user made the task from it. */
  linked: 'auto' | 'created' | null
  dismissedAt: string | null
  reviewedAt: string
}

/** The slice of MindwtrClient used here. */
export interface SessionReviewMindwtr {
  listTasks(params: { status?: string; limit?: number }): Promise<Task[]>
  getTask(id: string): Promise<Task>
  updateTask(id: string, updates: Partial<CreateTaskParams>): Promise<Task>
  createTask(params: CreateTaskParams): Promise<Task>
}

interface Row {
  session_id: string
  title: string
  cwd: string | null
  last_active_at: string | null
  state: string
  summary: string
  open_items: string
  next_step: string
  task_id: string | null
  task_title: string | null
  linked: string | null
  dismissed_at: string | null
  reviewed_at: string
}

const fromRow = (r: Row): ReviewRecord => ({
  sessionId: r.session_id,
  title: r.title,
  cwd: r.cwd,
  lastActiveAt: r.last_active_at,
  state: r.state === 'done' ? 'done' : 'open',
  summary: r.summary,
  openItems: JSON.parse(r.open_items) as string[],
  nextStep: r.next_step,
  taskId: r.task_id,
  taskTitle: r.task_title,
  linked: r.linked === 'auto' || r.linked === 'created' ? r.linked : null,
  dismissedAt: r.dismissed_at,
  reviewedAt: r.reviewed_at,
})

export class SessionReviewStore {
  constructor(
    private readonly db: DB,
    private readonly now: () => Date = () => new Date()
  ) {
    db.exec(SESSION_REVIEWS_SCHEMA_SQL)
  }

  get(sessionId: string): ReviewRecord | null {
    const row = this.db.query<Row, [string]>('SELECT * FROM session_reviews WHERE session_id = ?').get(sessionId)
    return row ? fromRow(row) : null
  }

  /** A new review of a session. A dismissal holds only until the session is worked in again; a task link stays. */
  save(input: ReviewInput): ReviewRecord {
    const before = this.get(input.sessionId)
    const dismissedAt = before?.dismissedAt && before.lastActiveAt === input.lastActiveAt ? before.dismissedAt : null
    this.db.run(
      `INSERT INTO session_reviews (session_id, title, cwd, last_active_at, state, summary, open_items, next_step, task_id, task_title, linked, dismissed_at, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET title = excluded.title, cwd = excluded.cwd, last_active_at = excluded.last_active_at,
         state = excluded.state, summary = excluded.summary, open_items = excluded.open_items, next_step = excluded.next_step,
         dismissed_at = excluded.dismissed_at, reviewed_at = excluded.reviewed_at`,
      [
        input.sessionId,
        input.title,
        input.cwd,
        input.lastActiveAt,
        input.state,
        input.summary,
        JSON.stringify(input.openItems),
        input.nextStep,
        before?.taskId ?? null,
        before?.taskTitle ?? null,
        before?.linked ?? null,
        dismissedAt,
        this.now().toISOString(),
      ]
    )
    return this.get(input.sessionId)!
  }

  link(sessionId: string, task: { id: string; title: string }, how: 'auto' | 'created'): void {
    this.db.run('UPDATE session_reviews SET task_id = ?, task_title = ?, linked = ? WHERE session_id = ?', [task.id, task.title, how, sessionId])
  }

  dismiss(sessionId: string): void {
    this.db.run('UPDATE session_reviews SET dismissed_at = ? WHERE session_id = ?', [this.now().toISOString(), sessionId])
  }

  /** Newest first. Without `all`: a loose end, no task, not dismissed. */
  list(all: boolean, limit = 200): ReviewRecord[] {
    const where = all ? '' : "WHERE state = 'open' AND linked IS NULL AND dismissed_at IS NULL"
    return this.db
      .query<Row, [number]>(`SELECT * FROM session_reviews ${where} ORDER BY last_active_at DESC LIMIT ?`)
      .all(limit)
      .map(fromRow)
  }
}

const clip = (text: unknown, max: number): string => {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function sanitizeReview(raw: unknown): ReviewInput | null {
  const r = raw as Record<string, unknown> | null
  if (!r || typeof r.sessionId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(r.sessionId)) return null
  const summary = clip(r.summary, 600)
  if (!summary) return null
  return {
    sessionId: r.sessionId,
    title: clip(r.title, 120) || summary.slice(0, 80),
    cwd: typeof r.cwd === 'string' ? r.cwd.slice(0, 300) : null,
    lastActiveAt: typeof r.lastActiveAt === 'string' ? r.lastActiveAt.slice(0, 40) : null,
    state: r.state === 'done' ? 'done' : 'open',
    summary,
    openItems: (Array.isArray(r.openItems) ? r.openItems : []).map((item) => clip(item, 300)).filter(Boolean).slice(0, 6),
    nextStep: clip(r.nextStep, 300),
    taskId: typeof r.taskId === 'string' && r.taskId ? r.taskId.slice(0, 80) : null,
    confident: r.confident === true,
  }
}

const day = (iso: string | null): string => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}` : '')

/** The line a session leaves in its task. It starts with the session's short id, by which it is found again. */
export function taskLine(review: Omit<ReviewInput, 'confident' | 'taskId'>): string {
  return [
    `[Сессия Claude ${review.sessionId.slice(0, 8)} · ${day(review.lastActiveAt)}]`,
    review.summary,
    review.state === 'done' ? 'Хвостов нет.' : review.openItems.length ? `Осталось: ${review.openItems.join('; ')}.` : '',
    review.state === 'open' && review.nextStep ? `Дальше: ${review.nextStep}.` : '',
    `Продолжить: claude --resume ${review.sessionId}${review.cwd ? ` (папка ${review.cwd})` : ''}`,
  ]
    .filter(Boolean)
    .join(' ')
}

/** The description with the session's line added, or replaced when it is there already. */
export function withTaskLine(description: string | undefined, review: Omit<ReviewInput, 'confident' | 'taskId'>): string {
  const line = taskLine(review)
  const mine = `[Сессия Claude ${review.sessionId.slice(0, 8)} `
  const lines = (description ?? '').split('\n')
  const at = lines.findIndex((l) => l.startsWith(mine))
  if (at >= 0) lines[at] = line
  else {
    if (lines.at(-1)?.trim()) lines.push('')
    lines.push(line)
  }
  return lines.join('\n').replace(/^\n+/, '')
}

export interface SessionReviewDeps {
  reviews: SessionReviewStore
  mindwtr: SessionReviewMindwtr
  runnerToken?: string
  log?: (msg: string) => void
}

/** Statuses of tasks a session may belong to. */
const OPEN_STATUSES = ['inbox', 'next', 'waiting']

export function mountSessionReviewRoutes(app: Hono, deps: SessionReviewDeps): void {
  const { reviews, mindwtr } = deps
  const log = deps.log ?? ((m: string) => console.log(`[session-reviews] ${m}`))
  const runnerOnly = (c: { req: { header(name: string): string | undefined } }): boolean =>
    !deps.runnerToken || c.req.header('x-runner-token') === deps.runnerToken

  app.get('/v1/session-reviews/tasks', async (c) => {
    if (!runnerOnly(c)) return c.json({ error: 'runner token required' }, 403)
    try {
      const lists = await Promise.all(OPEN_STATUSES.map((status) => mindwtr.listTasks({ status, limit: 300 })))
      const tasks = lists.flat().map((t) => ({ id: t.id, title: t.title.slice(0, 160), status: t.status }))
      return c.json({ tasks })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502)
    }
  })

  app.post('/v1/session-reviews', async (c) => {
    if (!runnerOnly(c)) return c.json({ error: 'runner token required' }, 403)
    const body = (await c.req.json().catch(() => null)) as { reviews?: unknown[] } | null
    const inputs = (Array.isArray(body?.reviews) ? body.reviews : []).map(sanitizeReview).filter((r): r is ReviewInput => r !== null)
    let linked = 0
    for (const input of inputs) {
      const saved = reviews.save(input)
      // The task a session is already tied to, or the one the review is sure about.
      const taskId = saved.taskId ?? (input.confident ? input.taskId : null)
      if (!taskId) continue
      try {
        const task = await mindwtr.getTask(taskId)
        await mindwtr.updateTask(task.id, { description: withTaskLine(task.description, input) })
        if (!saved.taskId) {
          reviews.link(input.sessionId, { id: task.id, title: task.title }, 'auto')
          linked += 1
        }
      } catch (err) {
        // The task is gone or the cloud is down: the session stays in the list.
        log(`${input.sessionId.slice(0, 8)}: task ${taskId} not updated — ${(err as Error).message}`)
      }
    }
    if (inputs.length) log(`${inputs.length} review(s) in, ${linked} tied to a task`)
    return c.json({ saved: inputs.length, linked })
  })

  app.get('/v1/session-reviews', (c) => c.json({ items: reviews.list(c.req.query('all') === '1') }))

  app.post('/v1/session-reviews/:id/dismiss', (c) => {
    const review = reviews.get(c.req.param('id'))
    if (!review) return c.json({ error: 'not found' }, 404)
    reviews.dismiss(review.sessionId)
    return c.json({ review: reviews.get(review.sessionId) })
  })

  app.post('/v1/session-reviews/:id/task', async (c) => {
    const review = reviews.get(c.req.param('id'))
    if (!review) return c.json({ error: 'not found' }, 404)
    if (review.linked) return c.json({ error: 'already tied to a task' }, 409)
    try {
      const task = await mindwtr.createTask({
        title: review.nextStep || review.title,
        status: 'inbox',
        description: withTaskLine(undefined, review),
      })
      reviews.link(review.sessionId, { id: task.id, title: task.title }, 'created')
      return c.json({ review: reviews.get(review.sessionId), taskId: task.id })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502)
    }
  })
}
