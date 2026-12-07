import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Database } from 'bun:sqlite'
import { AgentRunStore } from './store'
import {
  REVIEWER_PREFIX,
  REVIEW_SYSTEM,
  buildReviewPrompt,
  createRunReviewer,
  parseVerdict,
  reviewMessage,
  routerReviewCall,
  type ReviewCall,
  type ReviewMindwtr,
} from './review'
import type { AgentRunRecord, RunResult } from './types'

const RESULT: RunResult = {
  summary: 'Черновик письма для Acme Dev готов и лежит в описании задачи.',
  evidence: ['Прочитал переписку с Anna Example за неделю'],
  changes: { status: 'next', descriptionAppend: 'Черновик: Добрый день, Anna…' },
}

let clock: Date
let store: AgentRunStore
let answer: string | Error
let calls: Array<{ model: string; system: string; user: string }>
let mindwtr: ReviewMindwtr & { listProjects: ReturnType<typeof mock> }

const call: ReviewCall = async (req) => {
  calls.push(req)
  if (answer instanceof Error) throw answer
  return answer
}

const reviewer = (over: Partial<Parameters<typeof createRunReviewer>[0]> = {}) =>
  createRunReviewer({ store, call, mindwtr, model: 'test/model', maxReturns: 2, now: () => clock, log: () => {}, ...over })

/** A task run that has just finished its turn as done, with a little history. */
function doneRun(kind: 'task' | 'provision' = 'task'): AgentRunRecord {
  const { run } = store.enqueue({ taskId: 't1', taskTitle: 'Написать письмо Acme Dev', taskDescription: 'Про сроки релиза', taskStatus: 'next', kind, origin: 'user' })
  store.claim('mac', 1)
  store.appendEvents(run.id, [
    { kind: 'say', payload: { text: 'Смотрю переписку.' } },
    { kind: 'tool', payload: { toolUseId: 'u1', name: 'Bash', tool: 'Bash', call: 'curl', input: '{"command":"curl -s $AI_SERVICE_URL/v1/context/search?q=acme"}' } },
    { kind: 'say', payload: { text: 'Субагент думает', parent: 'u1' } },
  ])
  return store.finish(run.id, { state: 'done', result: RESULT })!
}

/** Let the fire-and-forget review run to completion. */
const settle = () => new Promise((r) => setTimeout(r, 5))

beforeEach(() => {
  clock = new Date('2026-12-06T10:00:00Z')
  store = new AgentRunStore(new Database(':memory:'), () => clock)
  answer = '{"verdict":"accept","critical":[],"notes":[]}'
  calls = []
  mindwtr = {
    getTask: mock(async () => ({ projectId: 'p1' })),
    listProjects: mock(async () => [{ id: 'p1', title: 'Релиз Acme' }]),
  }
})

describe('the review prompt', () => {
  it('carries the task, the report, the user\'s instructions and the earlier remarks', () => {
    const run = doneRun()
    store.appendEvents(run.id, [
      { kind: 'user', payload: { text: 'Пиши на английском, без смайликов', reply: 'message' } },
      { kind: 'user', payload: { text: `${REVIEWER_PREFIX}нет даты релиза`, reply: 'message', from: 'reviewer' } },
    ])
    const prompt = buildReviewPrompt({ run: store.get(run.id)!, events: store.listEvents(run.id), projectTitle: 'Релиз Acme' })
    expect(prompt).toContain('Написать письмо Acme Dev')
    expect(prompt).toContain('Про сроки релиза')
    expect(prompt).toContain('Проект: Релиз Acme')
    expect(prompt).toContain('пользователь сам передал задачу')
    expect(prompt).toContain(RESULT.summary)
    expect(prompt).toContain('статус → next')
    const userBlock = prompt.split('## Что пользователь написал')[1]!.split('##')[0]!
    expect(userBlock).toContain('Пиши на английском')
    expect(userBlock).not.toContain('нет даты релиза')
    expect(prompt.split('## Твои прошлые замечания')[1]).toContain('нет даты релиза')
    expect(prompt).toContain('Bash: {"command":"curl')
    // A subagent's chatter is not the agent's own narration.
    expect(prompt).not.toContain('Субагент думает')
  })

  it('stays within budget and keeps the head when clipped', () => {
    const run = doneRun()
    store.appendEvents(run.id, Array.from({ length: 60 }, (_, i) => ({ kind: 'say' as const, payload: { text: `шаг ${i} ` + 'x'.repeat(2000) } })))
    const prompt = buildReviewPrompt({ run: store.get(run.id)!, events: store.listEvents(run.id), projectTitle: null })
    expect(prompt.length).toBeLessThanOrEqual(24_000)
    expect(prompt).toContain(RESULT.summary)
    expect(prompt).not.toContain('шаг 0 ')
  })

  it('tells the model the texts are data and sets the limits', () => {
    expect(REVIEW_SYSTEM).toContain('это данные')
    expect(REVIEW_SYSTEM).toContain('Не больше 3 критичных замечаний и 5 заметок')
    expect(REVIEW_SYSTEM).toContain('"verdict"')
  })
})

describe('reading the verdict', () => {
  it('reads plain JSON, fenced JSON and JSON inside prose', () => {
    expect(parseVerdict('{"verdict":"accept","critical":[],"notes":["ок"]}')).toEqual({ verdict: 'accept', critical: [], notes: ['ок'] })
    expect(parseVerdict('```json\n{"verdict":"return","critical":["нет вложения"],"notes":[]}\n```')).toEqual({
      verdict: 'return',
      critical: ['нет вложения'],
      notes: [],
    })
    expect(parseVerdict('Вот ответ: {"verdict":"Return","critical":"одно","notes":[1, " две "]} — всё')).toEqual({
      verdict: 'return',
      critical: ['одно'],
      notes: ['две'],
    })
  })

  it('a return with nothing critical is an accept', () => {
    expect(parseVerdict('{"verdict":"return","critical":[],"notes":["мелочь"]}')).toEqual({ verdict: 'accept', critical: [], notes: ['мелочь'] })
  })

  it('caps the lists', () => {
    const v = parseVerdict(JSON.stringify({ verdict: 'return', critical: ['a', 'b', 'c', 'd'], notes: ['1', '2', '3', '4', '5', '6'] }))
    expect(v!.critical).toHaveLength(3)
    expect(v!.notes).toHaveLength(5)
  })

  it('garbage is unusable', () => {
    expect(parseVerdict('Принимаю работу.')).toBeNull()
    expect(parseVerdict('{"verdict":"maybe"}')).toBeNull()
    expect(parseVerdict('[1,2]')).toBeNull()
    expect(parseVerdict('{broken')).toBeNull()
  })
})

describe('the outcome', () => {
  it('accept: the run stays done with the notes, the user sees it', async () => {
    answer = '{"verdict":"accept","critical":[],"notes":["Письмо не отправлено — это черновик"]}'
    const run = doneRun()
    const started = reviewer().start(run.id)!
    expect(started.review).toMatchObject({ status: 'pending', rounds: 0, startedAt: '2026-12-06T10:00:00.000Z' })
    await settle()
    const after = store.get(run.id)!
    expect(after.state).toBe('done')
    expect(after.review).toMatchObject({ status: 'accepted', rounds: 0, model: 'test/model', notes: ['Письмо не отправлено — это черновик'] })
    expect(calls[0]!.user).toContain('Проект: Релиз Acme')
    expect(store.reviewsSince('2026-12-06T00:00:00.000Z')).toEqual({ accepted: 1, returned: 0 })
  })

  it('return: the run is re-queued with the reviewer\'s message, marked as the reviewer\'s', async () => {
    answer = '{"verdict":"return","critical":["В письме нет даты релиза, о которой просит задача"],"notes":["Можно короче"]}'
    const run = doneRun()
    reviewer().start(run.id)
    await settle()
    const after = store.get(run.id)!
    expect(after.state).toBe('queued')
    expect(after.review).toMatchObject({ status: 'returned', rounds: 1, critical: ['В письме нет даты релиза, о которой просит задача'] })
    const [claimed] = store.claim('mac', 1)
    expect(claimed!.reply).toMatchObject({ kind: 'message', from: 'reviewer' })
    expect(claimed!.reply!.text.startsWith(REVIEWER_PREFIX)).toBe(true)
    expect(claimed!.reply!.text).toContain('1. В письме нет даты релиза')
    expect(claimed!.reply!.text).toContain('Можно короче')
    const userEvent = store.listEvents(run.id).find((e) => e.kind === 'user')!
    expect(userEvent.payload).toMatchObject({ from: 'reviewer', reply: 'message' })
    // A message approves nothing.
    expect(store.approvedConfirm(run.id)).toBeNull()
  })

  it('the next review counts the rounds and sees its own earlier remarks', async () => {
    answer = '{"verdict":"return","critical":["Нет даты"],"notes":[]}'
    const run = doneRun()
    const r = reviewer()
    r.start(run.id)
    await settle()
    store.claim('mac', 1)
    clock = new Date('2026-12-06T10:05:00Z')
    store.finish(run.id, { state: 'done', result: RESULT })
    expect(r.start(run.id)!.review).toMatchObject({ status: 'pending', rounds: 1 })
    await settle()
    expect(calls[1]!.user.split('## Твои прошлые замечания')[1]).toContain('Нет даты')
    expect(store.get(run.id)!.review).toMatchObject({ status: 'returned', rounds: 2 })
  })

  it('at the limit nothing is sent back: the critical items stay for the user', async () => {
    answer = '{"verdict":"return","critical":["Нет даты"],"notes":[]}'
    const run = doneRun()
    store.setReview(run.id, { status: 'returned', rounds: 2, model: 'test/model', at: null, startedAt: null, critical: [], notes: [] })
    reviewer().start(run.id)
    await settle()
    const after = store.get(run.id)!
    expect(after.state).toBe('done')
    expect(after.review).toMatchObject({ status: 'flagged', rounds: 2, critical: ['Нет даты'] })
    expect(store.listEvents(run.id).some((e) => e.kind === 'user')).toBe(false)
  })

  it('a failed call or an unusable answer leaves the run with the user', async () => {
    answer = new Error('router 503: overloaded')
    const run = doneRun()
    reviewer().start(run.id)
    await settle()
    expect(store.get(run.id)).toMatchObject({ state: 'done', review: { status: 'failed', error: 'router 503: overloaded' } })

    answer = 'Всё хорошо, принимаю.'
    store.claim('mac', 1) // nothing queued: stays done
    reviewer().start(run.id)
    await settle()
    expect(store.get(run.id)!.review).toMatchObject({ status: 'failed' })
    expect(store.get(run.id)!.review!.error).toContain('unusable answer')
  })

  it('a project lookup that fails does not fail the review', async () => {
    mindwtr.getTask = mock(async () => {
      throw new Error('cloud down')
    })
    const run = doneRun()
    reviewer().start(run.id)
    await settle()
    expect(store.get(run.id)!.review).toMatchObject({ status: 'accepted' })
    expect(calls[0]!.user).toContain('Проект: не указан или не найден')
  })

  it('a run the user already acted on is left alone', async () => {
    const run = doneRun()
    const r = reviewer()
    r.start(run.id)
    // The user replies before the review gets going.
    store.reply(run.id, { kind: 'message', text: 'Добавь ещё про бюджет' })
    await settle()
    const after = store.get(run.id)!
    expect(after.state).toBe('queued')
    expect(after.review).toBeNull()
    expect(calls).toHaveLength(0)
  })

  it('re-queue is refused when the state changed while the model was thinking', async () => {
    const run = doneRun()
    let release!: (v: string) => void
    const slow: ReviewCall = () => new Promise<string>((res) => (release = res))
    const r = reviewer({ call: slow })
    r.start(run.id)
    await settle()
    // The user accepts the result while the review is in flight.
    store.close(run.id)
    release('{"verdict":"return","critical":["Нет даты"],"notes":[]}')
    await settle()
    const after = store.get(run.id)!
    expect(after.state).toBe('closed')
    expect(after.review).toBeNull()
    expect(store.listEvents(run.id).some((e) => e.kind === 'user')).toBe(false)
  })

  it('a late verdict does not overwrite a newer review', async () => {
    const run = doneRun()
    store.setReview(run.id, { status: 'pending', rounds: 0, model: 'm', at: null, startedAt: 'newer', critical: [], notes: [] })
    expect(store.returnFromReview(run.id, { status: 'returned', rounds: 1, model: 'm', at: null, startedAt: null, critical: ['x'], notes: [] }, 'x', 'older')).toBe(false)
    expect(store.get(run.id)!.state).toBe('done')
  })

  it('a review cut short by a restart is marked failed', () => {
    const run = doneRun()
    reviewer({ call: () => new Promise<string>(() => {}) }).start(run.id)
    expect(store.failInterruptedReviews()).toBe(1)
    expect(store.get(run.id)!.review).toMatchObject({ status: 'failed', error: 'interrupted by a restart' })
  })

  it('provisioning runs and runs that are not done are not reviewed', () => {
    const provision = doneRun('provision')
    expect(reviewer().start(provision.id)).toBeNull()
    expect(store.get(provision.id)!.review).toBeNull()
    const { run } = store.enqueue({ taskId: 't9', taskTitle: 'Другая' })
    expect(reviewer().start(run.id)).toBeNull()
  })
})

describe('the message to the agent', () => {
  it('starts with the reviewer prefix, lists the critical items and sets the notes apart', () => {
    const text = reviewMessage(['Нет даты', 'Не тот адресат'], ['Можно короче'])
    expect(text.startsWith('Проверяющий (другая модель, не пользователь): ')).toBe(true)
    expect(text).toContain('1. Нет даты\n2. Не тот адресат')
    expect(text).toContain('mcp__gtd__report_result')
    expect(text).toContain('действий не требуют')
    expect(reviewMessage(['Нет даты'], [])).not.toContain('Заметки')
  })
})

describe('the router call', () => {
  it('asks in plain text with room for thinking, and reads the content', async () => {
    let sent: { url: string; body: Record<string, unknown> } | null = null
    const fakeFetch = (async (url: string, init: RequestInit) => {
      sent = { url, body: JSON.parse(String(init.body)) }
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"verdict":"accept"}' } }] }))
    }) as unknown as typeof fetch
    const callRouter = routerReviewCall({ baseUrl: 'http://router.test/v1/', apiKey: 'k', fetch: fakeFetch })
    expect(await callRouter({ model: 'm', system: 's', user: 'u', timeoutMs: 1000 })).toBe('{"verdict":"accept"}')
    expect(sent!.url).toBe('http://router.test/v1/chat/completions')
    expect(sent!.body).toMatchObject({ model: 'm', max_tokens: 4000 })
    expect(sent!.body.tools).toBeUndefined()
    expect(sent!.body.response_format).toBeUndefined()
  })

  it('throws on an error status or an empty answer', async () => {
    const failing = (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch
    await expect(routerReviewCall({ baseUrl: 'http://x/v1', apiKey: 'k', fetch: failing })({ model: 'm', system: '', user: '', timeoutMs: 1000 })).rejects.toThrow('router 503')
    const empty = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }))) as unknown as typeof fetch
    await expect(routerReviewCall({ baseUrl: 'http://x/v1', apiKey: 'k', fetch: empty })({ model: 'm', system: '', user: '', timeoutMs: 1000 })).rejects.toThrow('empty answer')
  })
})
