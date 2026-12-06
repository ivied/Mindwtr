import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import type { Task } from '../api/mindwtr-client'
import { mountAgentRunsRoutes, type AgentRunsMindwtr } from './routes'
import { AgentRunStore } from './store'
import type { AgentRunRecord } from './types'

const task = (id: string, status = 'next'): Task => ({
  id,
  title: `Задача ${id}`,
  status,
  contexts: [],
  tags: [],
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
})

let store: AgentRunStore
let app: Hono

const RUNNER = { 'x-runner-token': 'runner-secret' }
const post = (body: unknown, headers: Record<string, string> = {}) =>
  app.request('/v1/agent-runs', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const started = async (res: Response | Promise<Response>) => ((await (await res).json()) as { items: AgentRunRecord[] }).items

beforeEach(() => {
  store = new AgentRunStore(new Database(':memory:'), () => new Date('2026-11-10T09:00:00Z'))
  const mindwtr: AgentRunsMindwtr = {
    getTask: mock(async (id: string) => task(id)),
    listTasks: mock(async () => [task('i1', 'inbox'), task('i2', 'inbox')]),
    updateTask: mock(async (id: string) => task(id)),
    completeTask: mock(async (id: string) => task(id)),
    search: mock(async () => ({ tasks: [], projects: [] })),
  }
  app = new Hono()
  mountAgentRunsRoutes(app, { store, mindwtr, dailyBudgetUsd: 0, runnerToken: 'runner-secret', log: () => {} })
})

describe('a run remembers who started it', () => {
  it('a task handed over is the user\'s', async () => {
    const [run] = await started(post({ taskId: 't1' }))
    expect(run).toMatchObject({ taskId: 't1', origin: 'user', originNote: null })
  })

  it('the whole inbox at once is marked as such', async () => {
    const runs = await started(post({ inbox: true }))
    expect(runs.map((r) => r.origin)).toEqual(['inbox', 'inbox'])
  })

  it('the steward says so with the runner token, and its reason is kept', async () => {
    const [run] = await started(post({ taskId: 't2', origin: 'steward', why: '  Данные уже выгружены, агент сам соберёт базу.  ' }, RUNNER))
    expect(run).toMatchObject({ origin: 'steward', originNote: 'Данные уже выгружены, агент сам соберёт базу.' })
    // …and it survives a reload from the database.
    expect(store.get(run!.id)).toMatchObject({ origin: 'steward', originNote: 'Данные уже выгружены, агент сам соберёт базу.' })
  })

  it('nobody else can pass a run off as the steward\'s', async () => {
    const [run] = await started(post({ taskId: 't3', origin: 'steward', why: 'поверь мне' }))
    expect(run).toMatchObject({ origin: 'user', originNote: null })
    const [other] = await started(post({ taskId: 't4', origin: 'steward', why: 'x' }, { 'x-runner-token': 'wrong' }))
    expect(other!.origin).toBe('user')
  })

  it('a run started outside the routes may have no origin, or an autorun one', () => {
    expect(store.enqueue({ taskId: 'a1', taskTitle: 'A' }).run.origin).toBeNull()
    expect(store.enqueue({ taskId: 'a2', taskTitle: 'B', origin: 'autorun' }).run.origin).toBe('autorun')
  })

  it('rows written before the columns existed read as unknown', () => {
    const db = new Database(':memory:')
    const old = new AgentRunStore(db, () => new Date('2026-11-10T09:00:00Z'))
    const { run } = old.enqueue({ taskId: 'o1', taskTitle: 'Old', origin: 'user' })
    db.run('UPDATE agent_runs SET origin = ? WHERE id = ?', ['something-else', run.id])
    expect(old.get(run.id)!.origin).toBeNull()
  })
})
