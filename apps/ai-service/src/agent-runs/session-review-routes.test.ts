import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { CreateTaskParams, Task } from '../api/mindwtr-client'
import { mountSessionReviewRoutes, SessionReviewStore, withTaskLine } from './session-review-routes'

const task = (id: string, title: string, description = ''): Task => ({ id, title, status: 'next', contexts: [], tags: [], description, createdAt: '', updatedAt: '' })

function setup() {
  const tasks = new Map<string, Task>([['t1', task('t1', 'Ship the report', 'old notes')]])
  const app = new Hono()
  mountSessionReviewRoutes(app, {
    reviews: new SessionReviewStore(new Database(':memory:')),
    runnerToken: 'r',
    log: () => {},
    mindwtr: {
      listTasks: async ({ status }) => [...tasks.values()].filter((t) => t.status === status),
      getTask: async (id) => {
        const found = tasks.get(id)
        if (!found) throw new Error('no such task')
        return found
      },
      updateTask: async (id, updates: Partial<CreateTaskParams>) => {
        const next = { ...tasks.get(id)!, ...updates } as Task
        tasks.set(id, next)
        return next
      },
      createTask: async (params) => {
        const created = { ...task(`t${tasks.size + 1}`, params.title, params.description), status: params.status ?? 'inbox' }
        tasks.set(created.id, created)
        return created
      },
    },
  })
  const call = async (method: string, path: string, body?: unknown, runner = false) => {
    const res = await app.request(path, { method, body: body ? JSON.stringify(body) : undefined, headers: runner ? { 'x-runner-token': 'r' } : {} })
    return { status: res.status, body: (await res.json()) as any }
  }
  return { tasks, call }
}

const review = (sessionId: string, extra = {}) => ({
  sessionId,
  title: 'Report numbers',
  cwd: '/work',
  lastActiveAt: '2026-01-02T10:00:00Z',
  state: 'open',
  summary: 'Numbers are collected.',
  openItems: ['pick the chart'],
  nextStep: 'Pick the chart for the report',
  taskId: null,
  confident: false,
  ...extra,
})

test('a confident match is written into the task; the rest is listed until dealt with', async () => {
  const { tasks, call } = setup()
  expect((await call('POST', '/v1/session-reviews', { reviews: [] })).status).toBe(403)
  expect((await call('GET', '/v1/session-reviews/tasks', undefined, true)).body.tasks).toEqual([{ id: 't1', title: 'Ship the report', status: 'next' }])

  const sent = await call(
    'POST',
    '/v1/session-reviews',
    { reviews: [review('aaaaaaaa-1', { taskId: 't1', confident: true }), review('bbbbbbbb-1', { taskId: 't1' }), review('cccccccc-1', { state: 'done' }), { sessionId: 'x' }] },
    true
  )
  expect(sent.body).toEqual({ saved: 3, linked: 1 })
  expect(tasks.get('t1')!.description).toStartWith('old notes\n\n[Сессия Claude aaaaaaaa · 02.01] Numbers are collected. Осталось: pick the chart.')
  expect((await call('GET', '/v1/session-reviews')).body.items.map((r: any) => r.sessionId)).toEqual(['bbbbbbbb-1'])
  expect((await call('GET', '/v1/session-reviews?all=1')).body.items).toHaveLength(3)

  // Reviewed again: the line in the task is replaced, not added.
  await call('POST', '/v1/session-reviews', { reviews: [review('aaaaaaaa-1', { state: 'done', summary: 'Report sent.', lastActiveAt: '2026-01-03T10:00:00Z' })] }, true)
  expect(tasks.get('t1')!.description).toBe('old notes\n\n[Сессия Claude aaaaaaaa · 03.01] Report sent. Хвостов нет. Продолжить: claude --resume aaaaaaaa-1 (папка /work)')

  const made = await call('POST', '/v1/session-reviews/bbbbbbbb-1/task')
  expect(tasks.get(made.body.taskId)!.title).toBe('Pick the chart for the report')
  expect((await call('GET', '/v1/session-reviews')).body.items).toEqual([])
})

test('a dismissed session comes back only after it was worked in again', async () => {
  const { call } = setup()
  await call('POST', '/v1/session-reviews', { reviews: [review('dddddddd-1')] }, true)
  await call('POST', '/v1/session-reviews/dddddddd-1/dismiss')
  await call('POST', '/v1/session-reviews', { reviews: [review('dddddddd-1')] }, true)
  expect((await call('GET', '/v1/session-reviews')).body.items).toEqual([])
  await call('POST', '/v1/session-reviews', { reviews: [review('dddddddd-1', { lastActiveAt: '2026-01-05T10:00:00Z' })] }, true)
  expect((await call('GET', '/v1/session-reviews')).body.items).toHaveLength(1)
})

test('withTaskLine starts a description when there is none', () => {
  expect(withTaskLine(undefined, { ...review('eeeeeeee-1'), state: 'done', openItems: [] } as any)).toStartWith('[Сессия Claude eeeeeeee · 02.01] Numbers')
})
