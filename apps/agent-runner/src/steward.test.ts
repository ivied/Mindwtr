import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOST_GRACE_MS,
  MAX_RESUMES_PER_DAY,
  REFRESH_MS,
  candidatesOf,
  chooseModel,
  detectIssues,
  emptyState,
  fingerprint,
  journalTail,
  loadState,
  mechanicalCause,
  parseChoice,
  planRepairs,
  recordResume,
  recordSkip,
  recordStart,
  shouldAskModel,
  stewardPass,
  stewardPrompt,
  trackIssues,
  type Brief,
  type StewardApi,
  type StewardReport,
  type StewardRun,
  type StewardSettings,
  type StewardTask,
} from './steward'

// Midday local time, so "today" does not depend on the machine's time zone.
const NOW = new Date(2026, 11, 6, 12, 0, 0)
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString()

const run = (id: string, state: string, error: string | null = null, over: Partial<StewardRun> = {}): StewardRun => ({
  id,
  taskId: `t-${id}`,
  taskTitle: `Задача ${id}`,
  state,
  error,
  updatedAt: minutesAgo(60),
  ...over,
})

const task = (id: string, over: Partial<StewardTask> = {}): StewardTask => ({
  id,
  title: `Задача ${id}`,
  status: 'next',
  description: '',
  project: null,
  createdAt: minutesAgo(60 * 24 * 3),
  hasRun: false,
  ...over,
})

const brief = (over: Partial<Brief> = {}): Brief => ({
  health: { ok: true, components: {} },
  runs: { items: [], quotaTodayPct: 0, dailyQuotaPct: 10, hold: null, accesses: [] },
  slack: null,
  queue: 0,
  dashboard: null,
  quota: null,
  tasks: [],
  failed: [],
  ...over,
})

describe('repairs', () => {
  it('knows the mechanical causes and nothing else', () => {
    expect(mechanicalCause({ state: 'error', error: 'Budget limit reached ($3.02)' })).toBe('budget')
    expect(mechanicalCause({ state: 'error', error: 'Достигнут лимит расходов на один ход.' })).toBe('budget')
    expect(mechanicalCause({ state: 'stopped', error: 'turn timeout' })).toBe('timeout')
    expect(mechanicalCause({ state: 'stopped', error: 'Ход прерван: дольше 30 мин. Прогон можно продолжить.' })).toBe('timeout')
    expect(mechanicalCause({ state: 'stopped', error: 'runner lost' })).toBe('lost')
    expect(mechanicalCause({ state: 'stopped', error: null })).toBeNull()
    expect(mechanicalCause({ state: 'error', error: 'Агент завершился с ошибкой.' })).toBeNull()
    expect(mechanicalCause({ state: 'question', error: 'turn timeout' })).toBeNull()
  })

  it('resumes the mechanical failures, reports the rest and never touches a waiting run', () => {
    const plan = planRepairs(
      [
        run('budget', 'error', 'Budget limit reached'),
        run('timeout', 'stopped', 'turn timeout'),
        run('lost', 'stopped', 'runner lost'),
        run('lost-fresh', 'stopped', 'runner lost', { updatedAt: minutesAgo(LOST_GRACE_MS / 60_000 - 1) }),
        run('by-user', 'stopped', null),
        run('crash', 'error', 'Сбой раннера: ENOENT'),
        run('asks', 'question', 'Budget limit reached'),
        run('confirm', 'confirm'),
        run('done', 'done'),
        run('working', 'running'),
      ],
      emptyState(),
      NOW
    )
    expect(plan.resume.map((r) => [r.id, r.cause])).toEqual([
      ['budget', 'budget'],
      ['timeout', 'timeout'],
      ['lost', 'lost'],
    ])
    expect(plan.broken.map((r) => r.id)).toEqual(['crash'])
    expect(plan.exhausted).toEqual([])
  })

  it('stops after three resumes a day and starts counting again tomorrow', () => {
    const state = emptyState()
    const r = run('budget', 'error', 'Budget limit reached')
    for (let i = 0; i < MAX_RESUMES_PER_DAY; i++) {
      expect(planRepairs([r], state, NOW).resume).toHaveLength(1)
      recordResume(state, r, 'budget', NOW)
    }
    expect(state.resumes.budget!.count).toBe(3)
    const plan = planRepairs([r], state, NOW)
    expect(plan.resume).toEqual([])
    expect(plan.exhausted.map((x) => x.id)).toEqual(['budget'])
    const tomorrow = new Date(NOW.getTime() + 86_400_000)
    expect(planRepairs([r], state, tomorrow).resume).toHaveLength(1)
  })
})

describe('issues', () => {
  it('lists what is broken, with stable keys', () => {
    const state = emptyState()
    state.resumes.loop = { day: '2026-12-06', count: MAX_RESUMES_PER_DAY, title: 'Задача loop', at: NOW.toISOString() }
    const plan = planRepairs([run('crash', 'error', 'boom'), run('loop', 'error', 'Budget limit reached')], state, NOW)
    const issues = detectIssues(
      brief({
        health: { ok: false, components: { slack: { ok: false, detail: '429' }, db: { ok: true } } },
        runs: { items: [], quotaTodayPct: 9.5, dailyQuotaPct: 10, hold: null },
        slack: [
          { teamId: 'T1', teamName: 'Acme Dev', send: false, sendBlocked: 'no chat:write' },
          { teamId: 'T2', teamName: 'Example Co', send: true },
        ],
        queue: 301,
        dashboard: { sources: { screen: { lastAt: minutesAgo(60 * 20) }, chat: { lastAt: minutesAgo(60) }, telegram: { lastAt: null } } },
        failed: ['задачи'],
      }),
      plan,
      { silenceHours: { screen: 18, chat: 48, telegram: 48 } },
      NOW
    )
    expect(issues.map((i) => i.key)).toEqual([
      'brief:задачи',
      'health:slack',
      'source:screen',
      'slack:T1',
      'quota:day',
      'queue:detector',
      'run:crash:error',
      'run:loop:resumes',
    ])
    expect(issues.find((i) => i.key === 'health:slack')!.needsUser).toBe(true)
    expect(issues.find((i) => i.key === 'queue:detector')!.needsUser).toBe(false)
  })

  it('says hold instead of "nearly used", and ignores a paused capture', () => {
    const keys = detectIssues(
      brief({
        runs: { items: [], quotaTodayPct: 12, dailyQuotaPct: 10, hold: 'quota' },
        dashboard: { capturePaused: true, sources: { screen: { lastAt: minutesAgo(60 * 48) } } },
      }),
      { resume: [], exhausted: [], broken: [] },
      { silenceHours: { screen: 18 } },
      NOW
    ).map((i) => i.key)
    expect(keys).toEqual(['hold'])
  })

  it('keeps the first-seen time while an issue lasts and forgets it after', () => {
    const state = emptyState()
    const issue = { key: 'hold', title: 'x', detail: '', needsUser: false }
    expect(trackIssues(state, [issue], NOW)[0]!.since).toBe(NOW.toISOString())
    const later = new Date(NOW.getTime() + 30 * 60_000)
    expect(trackIssues(state, [issue], later)[0]!.since).toBe(NOW.toISOString())
    expect(trackIssues(state, [], later)).toEqual([])
    expect(trackIssues(state, [issue], later)[0]!.since).toBe(later.toISOString())
  })
})

describe('when the model is asked', () => {
  const input = (over: Partial<Parameters<typeof shouldAskModel>[0]> = {}) => ({
    concurrency: 2,
    busy: 0,
    maxRunsPerDay: 5,
    hold: null,
    candidates: [task('a'), task('b')],
    ...over,
  })

  it('asks when there is room, budget for the day and something new', () => {
    expect(shouldAskModel(input(), emptyState(), NOW)).toEqual({ call: true, slots: 2 })
    expect(shouldAskModel(input({ busy: 1 }), emptyState(), NOW)).toEqual({ call: true, slots: 1 })
  })

  it('does not ask without capacity, over the daily cap, on hold or with no candidates', () => {
    expect(shouldAskModel(input({ busy: 2 }), emptyState(), NOW).call).toBe(false)
    expect(shouldAskModel(input({ hold: 'quota' }), emptyState(), NOW).call).toBe(false)
    expect(shouldAskModel(input({ candidates: [] }), emptyState(), NOW).call).toBe(false)
    const state = emptyState()
    for (const id of ['1', '2', '3', '4', '5']) recordStart(state, task(id), 'why', null, NOW)
    expect(shouldAskModel(input(), state, NOW)).toEqual({ call: false, why: 'дневной лимит запусков исчерпан' })
    // Yesterday's starts do not count.
    expect(shouldAskModel(input(), state, new Date(NOW.getTime() + 86_400_000)).call).toBe(true)
  })

  it('caps the slots by what is left of the day', () => {
    const state = emptyState()
    for (const id of ['1', '2', '3', '4']) recordStart(state, task(id), 'why', null, NOW)
    expect(shouldAskModel(input(), state, NOW)).toEqual({ call: true, slots: 1 })
  })

  it('asks again only when the candidates change or six hours pass', () => {
    const state = emptyState()
    state.model = { at: NOW.toISOString(), fingerprint: fingerprint(['b', 'a']) }
    const soon = new Date(NOW.getTime() + 60 * 60_000)
    expect(shouldAskModel(input(), state, soon).call).toBe(false)
    expect(shouldAskModel(input({ candidates: [task('a'), task('b'), task('c')] }), state, soon).call).toBe(true)
    expect(shouldAskModel(input(), state, new Date(NOW.getTime() + REFRESH_MS)).call).toBe(true)
  })

  it('offers only tasks that never had a run and were not skipped lately, next first', () => {
    const state = emptyState()
    recordSkip(state, task('skipped'), 'нужен звонок', NOW)
    recordStart(state, task('mine'), 'why', null, NOW)
    const tasks = [
      task('inbox-new', { status: 'inbox', createdAt: minutesAgo(5) }),
      task('old', { createdAt: minutesAgo(60 * 24 * 30) }),
      task('new', { createdAt: minutesAgo(10) }),
      task('had-run', { hasRun: true }),
      task('skipped'),
      task('mine'),
    ]
    expect(candidatesOf(tasks, state, NOW, 10).map((t) => t.id)).toEqual(['new', 'old', 'inbox-new'])
    expect(candidatesOf(tasks, state, NOW, 1).map((t) => t.id)).toEqual(['new'])
    const later = new Date(NOW.getTime() + 3 * 86_400_000)
    expect(candidatesOf(tasks, state, later, 10).map((t) => t.id)).toContain('skipped')
  })
})

describe('model choice', () => {
  it('uses the configured model while its window has room', () => {
    expect(chooseModel({ seven_day: 40, 'limit:Fable': 60 }, 'fable', 'opus')).toEqual({ model: 'fable', fallback: false })
    expect(chooseModel(null, '', 'opus')).toEqual({ model: '', fallback: false })
  })

  it('falls back when the model window is spent, matching names case-insensitively', () => {
    expect(chooseModel({ seven_day: 40, 'limit:Fable': 95 }, 'claude-fable-1', 'opus')).toEqual({ model: 'opus', fallback: true })
    expect(chooseModel({ 'limit:weekly_all': 50, seven_day_opus: 99 }, 'Opus', 'sonnet')).toEqual({ model: 'sonnet', fallback: true })
  })

  it('makes no call when the whole week is spent, or the fallback is spent too', () => {
    const week = chooseModel({ seven_day: 96, 'limit:Fable': 10 }, 'fable', 'opus')
    expect(week.model).toBeNull()
    expect('issue' in week && week.issue.key).toBe('quota:week')
    const both = chooseModel({ seven_day: 50, 'limit:Fable': 97, 'limit:Opus': 99 }, 'fable', 'opus')
    expect('issue' in both && both.issue.key).toBe('quota:model')
  })
})

describe('parsing the answer', () => {
  const ids = ['a', 'b', 'c']

  it('keeps known ids, no more starts than slots, nothing twice', () => {
    const text =
      'Вот решение:\n```json\n{"start":[{"taskId":"a","why":"ответ Анне"},{"taskId":"zzz","why":"?"},{"taskId":"a","why":"again"},{"taskId":"b","why":"PR"}],' +
      '"skip":[{"taskId":"b","reason":"dup"},{"taskId":"c","reason":"нужен звонок"},{"taskId":"x","reason":"?"}],"note":"спокойно"}\n```'
    expect(parseChoice(text, ids, 1)).toEqual({
      start: [{ taskId: 'a', why: 'ответ Анне' }],
      skip: [
        { taskId: 'b', reason: 'dup' },
        { taskId: 'c', reason: 'нужен звонок' },
      ],
      note: 'спокойно',
    })
  })

  it('returns null for garbage and tolerates missing fields', () => {
    expect(parseChoice('не знаю', ids, 2)).toBeNull()
    expect(parseChoice('{"start": [', ids, 2)).toBeNull()
    expect(parseChoice('{"note":"only a note"}', ids, 2)).toBeNull()
    expect(parseChoice('{"start":[{"taskId":"a"}, 5, null]}', ids, 2)).toEqual({ start: [{ taskId: 'a', why: 'без пояснения' }], skip: [], note: '' })
  })
})

describe('prompt', () => {
  it('carries the candidates, the accesses, the Slack flags, the journal and the slots', () => {
    const prompt = stewardPrompt({
      candidates: [task('t1', { title: 'Ответить Anna Example', description: 'd'.repeat(900), project: 'Acme Dev' })],
      accesses: [
        { name: 'gmail', scope: 'write', status: 'active' },
        { name: 'calendar', scope: 'read', status: 'active' },
        { name: 'old', scope: 'write', status: 'revoked' },
      ],
      slack: [{ teamId: 'T1', teamName: 'Acme Dev', send: false, sendBlocked: 'no chat:write' }],
      journal: '- 06.12 11:00 · пропуск · «X» — нужен звонок',
      slots: 2,
      chrome: true,
      now: NOW,
    })
    expect(prompt).toContain('свободных мест: 2')
    expect(prompt).toContain('- gmail (чтение и запись)')
    expect(prompt).toContain('- calendar (только чтение)')
    expect(prompt).not.toContain('- old')
    expect(prompt).toContain('Slack «Acme Dev»: только чтение (no chat:write)')
    expect(prompt).toContain('### t1')
    expect(prompt).toContain('проект: Acme Dev · создана 3 дн. назад')
    expect(prompt).toContain('нужен звонок')
    expect(prompt).not.toContain('d'.repeat(601))
  })
})

describe('a whole pass', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'steward-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const settings = (): StewardSettings => ({
    enabled: true,
    everyMin: 30,
    maxRunsPerDay: 5,
    concurrency: 2,
    model: 'fable',
    fallbackModel: 'opus',
    silenceHours: {},
    maxCandidates: 40,
    chrome: true,
    statePath: join(dir, 'state.json'),
    journalPath: join(dir, 'journal.md'),
    claudeBin: 'claude',
  })

  function fakeApi(runs: StewardRun[], tasks: StewardTask[]) {
    const calls = { resumed: [] as string[], started: [] as string[], reasons: [] as string[], reports: [] as StewardReport[] }
    const api: StewardApi = {
      health: async () => ({ ok: true, components: {} }),
      runs: async () => ({ items: runs, quotaTodayPct: 1, dailyQuotaPct: 10, hold: null, accesses: [{ name: 'gmail', scope: 'write', status: 'active' }] }),
      slack: async () => null,
      queue: async () => 3,
      dashboard: async () => null,
      tasks: async () => tasks,
      resume: async (id) => void calls.resumed.push(id),
      start: async (id, why) => {
        calls.started.push(id)
        calls.reasons.push(why)
        return { created: true, runId: `run-${id}` }
      },
      report: async (r) => void calls.reports.push(r),
    }
    return { api, calls }
  }

  it('resumes, asks once, starts and skips, and remembers it', async () => {
    const { api, calls } = fakeApi([run('r1', 'error', 'Budget limit reached')], [task('a'), task('b'), task('c')])
    const asked: Array<{ model: string; prompt: string }> = []
    const ask = async (model: string, prompt: string) => {
      asked.push({ model, prompt })
      return '{"start":[{"taskId":"a","why":"ответить Анне в почте"},{"taskId":"b","why":"too many"}],"skip":[{"taskId":"c","reason":"нужна подпись"}],"note":"тихо"}'
    }
    const quota = async () => ({ seven_day: 30, 'limit:Fable': 96 })
    const report = await stewardPass({ api, ask, readQuota: quota, settings: settings(), now: () => NOW })

    expect(calls.resumed).toEqual(['r1'])
    // One slot left: the resumed run took the other.
    expect(asked).toHaveLength(1)
    expect(asked[0]!.model).toBe('opus')
    expect(asked[0]!.prompt).toContain('свободных мест: 1')
    expect(calls.started).toEqual(['a'])
    // The run is told why the steward picked it.
    expect(calls.reasons).toEqual(['ответить Анне в почте'])
    expect(report.model).toEqual({ name: 'opus', fallback: true, called: true })
    expect(report.note).toContain('тихо')
    expect(report.note).toContain('opus')
    expect(report.today.started).toEqual([{ taskId: 'a', title: 'Задача a', why: 'ответить Анне в почте', at: NOW.toISOString() }])
    expect(report.today.resumed).toEqual([{ runId: 'r1', title: 'Задача r1', count: 1, at: NOW.toISOString() }])
    expect(report.today.skipped).toBe(1)
    expect(report.lastActions.map((a) => a.kind)).toEqual(['resume', 'start', 'skip'])
    expect(calls.reports).toHaveLength(1)

    const state = loadState(settings().statePath)
    expect(state.skips.c!.reason).toBe('нужна подпись')
    expect(state.started.map((s) => s.runId)).toEqual(['run-a'])
    const journal = readFileSync(settings().journalPath, 'utf8')
    expect(journal).toContain('# Журнал дежурного')
    expect(journal).toContain('продолжение · «Задача r1»')
    expect(journalTail(settings().journalPath).split('\n')).toHaveLength(3)

    // Next pass, half an hour later: only b is left, as before — no new call.
    const second = await stewardPass({ api, ask, readQuota: quota, settings: settings(), now: () => new Date(NOW.getTime() + 30 * 60_000) })
    expect(asked).toHaveLength(1)
    expect(second.model.called).toBe(false)
    expect(calls.resumed).toEqual(['r1', 'r1'])
  })

  it('makes no model call and raises an issue when the week is spent', async () => {
    const { api, calls } = fakeApi([], [task('a')])
    let asked = 0
    const report = await stewardPass({
      api,
      ask: async () => (asked++, '{}'),
      readQuota: async () => ({ seven_day: 97 }),
      settings: settings(),
      now: () => NOW,
    })
    expect(asked).toBe(0)
    expect(calls.started).toEqual([])
    expect(report.issues.map((i) => i.key)).toEqual(['quota:week'])
  })

  it('a broken answer is an issue, and is not retried until the tasks change', async () => {
    const { api } = fakeApi([], [task('a')])
    let asked = 0
    const ask = async () => (asked++, 'извините')
    const first = await stewardPass({ api, ask, readQuota: async () => null, settings: settings(), now: () => NOW })
    expect(first.issues.map((i) => i.key)).toEqual(['model:failed'])
    await stewardPass({ api, ask, readQuota: async () => null, settings: settings(), now: () => new Date(NOW.getTime() + 30 * 60_000) })
    expect(asked).toBe(1)
  })

  it('a dry pass changes nothing', async () => {
    const { api, calls } = fakeApi([run('r1', 'stopped', 'turn timeout')], [task('a')])
    await stewardPass({
      api,
      ask: async () => '{"start":[{"taskId":"a","why":"x"}],"skip":[]}',
      readQuota: async () => null,
      settings: settings(),
      now: () => NOW,
      dry: true,
    })
    expect(calls).toEqual({ resumed: [], started: [], reasons: [], reports: [] })
    expect(loadState(settings().statePath)).toEqual(emptyState())
  })
})
