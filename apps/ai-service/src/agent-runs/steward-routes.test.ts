import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import type { Task } from '../api/mindwtr-client'
import { mountAgentRunsRoutes, type AgentRunsMindwtr } from './routes'
import { STEWARD_REPORT_KEY, type StewardTask } from './steward-routes'
import { AgentRunStore } from './store'

const task = (id: string, status: string, over: Partial<Task> = {}): Task => ({
  id,
  title: `Задача ${id}`,
  status,
  contexts: [],
  tags: [],
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
  ...over,
})

const TASKS: Record<string, Task[]> = {
  next: [task('n1', 'next', { description: 'x'.repeat(900), projectId: 'p1' }), task('n2', 'next')],
  inbox: [task('i1', 'inbox')],
}

let store: AgentRunStore
let app: Hono

const RUNNER = { 'x-runner-token': 'runner-secret' }
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers })

const REPORT = {
  at: '2026-11-10T09:00:00.000Z',
  nextAt: '2026-11-10T09:30:00.000Z',
  issues: [{ key: 'health:slack', title: 'Не работает: slack', detail: '', needsUser: true, since: '2026-11-10T08:00:00.000Z' }],
  today: { started: [], resumed: [], skipped: 0 },
  lastActions: [],
  note: '',
}

beforeEach(() => {
  store = new AgentRunStore(new Database(':memory:'), () => new Date('2026-11-10T09:00:00Z'))
  const mindwtr: AgentRunsMindwtr = {
    getTask: mock(async (id: string) => task(id, 'next')),
    listTasks: mock(async ({ status }: { status?: string }) => TASKS[status ?? ''] ?? []),
    updateTask: mock(async (id: string) => task(id, 'next')),
    completeTask: mock(async (id: string) => task(id, 'done')),
    search: mock(async () => ({ tasks: [], projects: [] })),
    listProjects: mock(async () => [{ id: 'p1', title: 'Acme Dev' }]),
  }
  app = new Hono()
  mountAgentRunsRoutes(app, { store, mindwtr, dailyBudgetUsd: 0, runnerToken: 'runner-secret', log: () => {} })
})

describe('steward report', () => {
  it('takes a report only with the runner token', async () => {
    expect((await post('/v1/steward/report', { report: REPORT })).status).toBe(403)
    expect((await post('/v1/steward/report', { report: REPORT }, { 'x-runner-token': 'wrong' })).status).toBe(403)
    expect(store.getMeta(STEWARD_REPORT_KEY)).toBeNull()
    expect((await post('/v1/steward/report', { report: REPORT }, RUNNER)).status).toBe(200)
  })

  it('refuses something that is not a report', async () => {
    expect((await post('/v1/steward/report', { report: [1, 2] }, RUNNER)).status).toBe(400)
    expect((await post('/v1/steward/report', { report: { note: 'no time' } }, RUNNER)).status).toBe(400)
    expect((await post('/v1/steward/report', { report: { at: 'x', note: 'y'.repeat(200_000) } }, RUNNER)).status).toBe(400)
    expect((await post('/v1/steward/report', { report: { at: REPORT.at, note: 'y'.repeat(200_000) } }, RUNNER)).status).toBe(413)
  })

  it('returns null before the first pass and the latest report after it', async () => {
    expect(await (await get('/v1/steward/report')).json()).toEqual({ report: null })
    await post('/v1/steward/report', { report: REPORT }, RUNNER)
    await post('/v1/steward/report', { report: { ...REPORT, note: 'второй обход' } }, RUNNER)
    const body = (await (await get('/v1/steward/report')).json()) as { report: typeof REPORT }
    expect(body.report.note).toBe('второй обход')
    expect(body.report.issues[0]!.key).toBe('health:slack')
  })
})

describe('steward tasks', () => {
  it('is for the runner only', async () => {
    expect((await get('/v1/steward/tasks')).status).toBe(403)
  })

  it('lists next and inbox tasks with whether each has had a run', async () => {
    store.enqueue({ taskId: 'n2', taskTitle: 'Задача n2' })
    const closed = store.enqueue({ taskId: 'i1', taskTitle: 'Задача i1' }).run
    store.close(closed.id)
    const { tasks } = (await (await get('/v1/steward/tasks', RUNNER)).json()) as { tasks: StewardTask[] }
    expect(tasks.map((t) => [t.id, t.hasRun])).toEqual([
      ['n1', false],
      ['n2', true],
      ['i1', true],
    ])
    expect(tasks[0]!.description.length).toBe(601)
    expect(tasks[0]!.project).toBe('Acme Dev')
  })
})
