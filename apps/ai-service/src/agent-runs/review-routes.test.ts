import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import type { Task } from '../api/mindwtr-client'
import { mountAgentRunsRoutes, type AgentRunsMindwtr } from './routes'
import { createRunReviewer, type ReviewCall } from './review'
import { AgentRunStore } from './store'
import type { AgentRunRecord, ClaimedRun } from './types'

const task = (id: string): Task => ({
  id,
  title: 'Собрать отчёт для Acme Dev',
  status: 'next',
  contexts: [],
  tags: [],
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
})

let store: AgentRunStore
let app: Hono
let answer: string
let calls: number

const RUNNER = { 'x-runner-token': 'runner-secret' }
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T
const settle = () => new Promise((r) => setTimeout(r, 5))

const RESULT = { summary: 'Отчёт собран и приложен к задаче.', evidence: ['Выгрузка за ноябрь'], changes: { status: 'done' } }

function mount(withReviewer: boolean) {
  store = new AgentRunStore(new Database(':memory:'), () => new Date('2026-12-06T10:00:00Z'))
  const mindwtr: AgentRunsMindwtr = {
    getTask: mock(async (id: string) => task(id)),
    listTasks: mock(async () => []),
    updateTask: mock(async (id: string) => task(id)),
    completeTask: mock(async (id: string) => task(id)),
    search: mock(async () => ({ tasks: [], projects: [] })),
  }
  const call: ReviewCall = async () => {
    calls++
    return answer
  }
  app = new Hono()
  mountAgentRunsRoutes(app, {
    store,
    mindwtr,
    dailyBudgetUsd: 0,
    runnerToken: 'runner-secret',
    log: () => {},
    ...(withReviewer ? { reviewer: createRunReviewer({ store, call, model: 'test/model', maxReturns: 2, log: () => {} }) } : {}),
  })
}

/** Queue a task, let the runner claim it and finish the turn as done. */
async function finishDone(): Promise<AgentRunRecord> {
  await post('/v1/agent-runs', { taskId: 't1' })
  const [claimed] = (await json<{ items: ClaimedRun[] }>(post('/v1/agent-runs/claim', { runner: 'mac', capacity: 1 }, RUNNER))).items
  const res = await json<{ run: AgentRunRecord }>(post(`/v1/agent-runs/${claimed!.run.id}/finish`, { state: 'done', result: RESULT }, RUNNER))
  return res.run
}

beforeEach(() => {
  answer = '{"verdict":"accept","critical":[],"notes":["Проверь цифры за последнюю неделю"]}'
  calls = 0
})

describe('finishing as done goes past the reviewer', () => {
  it('the finish answer already carries the pending review; it ends accepted', async () => {
    mount(true)
    const run = await finishDone()
    expect(run.state).toBe('done')
    expect(run.review).toMatchObject({ status: 'pending', rounds: 0 })
    await settle()
    const { run: after } = await json<{ run: AgentRunRecord }>(app.request(`/v1/agent-runs/${run.id}`))
    expect(after.review).toMatchObject({ status: 'accepted', notes: ['Проверь цифры за последнюю неделю'] })
    const list = await json<{ items: AgentRunRecord[]; reviewsToday: { accepted: number; returned: number } }>(app.request('/v1/agent-runs'))
    expect(list.items[0]!.review?.status).toBe('accepted')
    expect(list.reviewsToday).toEqual({ accepted: 1, returned: 0 })
  })

  it('critical findings re-queue the run for the same agent', async () => {
    answer = '{"verdict":"return","critical":["Отчёт не приложен: в шагах нет записи файла"],"notes":[]}'
    mount(true)
    const run = await finishDone()
    await settle()
    expect(store.get(run.id)).toMatchObject({ state: 'queued', review: { status: 'returned', rounds: 1 } })
    const [claimed] = (await json<{ items: ClaimedRun[] }>(post('/v1/agent-runs/claim', { runner: 'mac', capacity: 1 }, RUNNER))).items
    expect(claimed!.run.id).toBe(run.id)
    expect(claimed!.reply).toMatchObject({ kind: 'message', from: 'reviewer' })
  })

  it('a question or an error is not reviewed', async () => {
    mount(true)
    await post('/v1/agent-runs', { taskId: 't1' })
    const [claimed] = (await json<{ items: ClaimedRun[] }>(post('/v1/agent-runs/claim', { runner: 'mac', capacity: 1 }, RUNNER))).items
    const res = await json<{ run: AgentRunRecord }>(
      post(`/v1/agent-runs/${claimed!.run.id}/finish`, { state: 'question', pending: { kind: 'question', question: 'Какой месяц?', options: [] } }, RUNNER)
    )
    await settle()
    expect(res.run.review).toBeNull()
    expect(calls).toBe(0)
  })

  it('without a reviewer the run reaches the user as before', async () => {
    mount(false)
    const run = await finishDone()
    await settle()
    expect(run.review).toBeNull()
    expect(store.get(run.id)!.review).toBeNull()
    expect(calls).toBe(0)
  })
})
