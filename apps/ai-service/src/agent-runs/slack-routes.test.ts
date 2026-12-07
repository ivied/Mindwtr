import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Hono } from 'hono'
import {
  SlackSendDisabledError,
  SlackSessionError,
  SlackTargetNotFoundError,
  parseSlackRef,
  type SlackConversationInfo,
  type SlackMessageInfo,
} from '../channels/slack'
import type { Task } from '../api/mindwtr-client'
import { mountAgentRunsRoutes, type AgentRunsMindwtr } from './routes'
import { AgentRunStore } from './store'
import { SLACK_ACCESS, confirmationTarget, slackSendRefusal, targetNamesConversation, type SlackAgentApi } from './slack-routes'
import type { AccessRecord, ClaimedRun } from './types'

const task = (id: string): Task => ({
  id,
  title: 'Ответить Анне про оценку',
  status: 'inbox',
  contexts: [],
  tags: [],
  createdAt: '2026-11-01T00:00:00Z',
  updatedAt: '2026-11-01T00:00:00Z',
})

const ACME = { teamId: 'T0ACME0001', teamName: 'Acme Dev' }
const OTHER = { teamId: 'T0OTHER001', teamName: 'Other Org' }
const DEV: SlackConversationInfo = { ...ACME, id: 'C0DEV00001', kind: 'channel', name: 'dev', peerId: null }
const DEVOPS: SlackConversationInfo = { ...ACME, id: 'C0DEVOPS01', kind: 'channel', name: 'dev-ops', peerId: null }
const ANNA: SlackConversationInfo = { ...ACME, id: 'D0ANNA0001', kind: 'dm', name: 'Anna Example', peerId: 'U0ANNA0001' }
const OTHER_DEV: SlackConversationInfo = { ...OTHER, id: 'C0OTHDEV01', kind: 'channel', name: 'dev', peerId: null }
const ALL = [DEV, DEVOPS, ANNA, OTHER_DEV]

const message = (over: Partial<SlackMessageInfo> = {}): SlackMessageInfo => ({
  ts: '1781131391.484159',
  date: '2026-11-10T08:00:00.000Z',
  from: 'Anna Example',
  fromId: 'U0ANNA0001',
  outgoing: false,
  text: 'Сколько часов уйдёт на экспорт?',
  threadTs: null,
  ...over,
})

let store: AgentRunStore
let app: Hono
let sent: Array<{ team: string; channel: string; text: string; threadTs?: string }>
let live: string[]
let slack: SlackAgentApi & { fail: Error | null }

const RUNNER = { 'x-runner-token': 'runner-secret' }
const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const get = (path: string) => app.request(path)
const json = async <T>(res: Response | Promise<Response>) => (await (await res).json()) as T
const claim = async () => (await json<{ items: ClaimedRun[]; accesses: AccessRecord[] }>(post('/v1/agent-runs/claim', { runner: 'mac', capacity: 4 }, RUNNER))).items
const finish = (id: string, body: unknown) => post(`/v1/agent-runs/${id}/finish`, body, RUNNER)
const send = (body: Record<string, unknown>) => post('/v1/slack/send', body)

const find = (team: string, ref: string): SlackConversationInfo => {
  if (!live.includes(team)) throw new SlackTargetNotFoundError(`Организация Slack «${team}» не подключена или её сессия истекла`)
  const hit = ALL.find((c) => c.teamId === team && (c.id === ref || c.peerId === ref))
  if (!hit) throw new SlackTargetNotFoundError('Slack: channel_not_found')
  return hit
}

beforeEach(() => {
  store = new AgentRunStore(new Database(':memory:'), () => new Date('2026-11-10T09:00:00Z'))
  sent = []
  live = [ACME.teamId, OTHER.teamId]
  slack = {
    fail: null,
    // Posting is on in Acme only.
    agentWorkspaces: mock(() => [ACME, OTHER].filter((w) => live.includes(w.teamId)).map((w) => ({ ...w, send: w.teamId === ACME.teamId }))),
    conversationInfo: mock(async (team: string, ref: string) => find(team, ref)),
    findConversations: mock(async (team: string, { query }: { query?: string }) =>
      ALL.filter((c) => c.teamId === team && (!query || c.name.toLowerCase().includes(query.toLowerCase())))
    ),
    history: mock(async () => [message()]),
    send: mock(async (team: string, channel: string, text: string, threadTs?: string) => {
      if (slack.fail) throw slack.fail
      if (team !== ACME.teamId) throw new SlackSendDisabledError('В организации «Other Org» отправка от имени пользователя не включена')
      sent.push({ team, channel, text, ...(threadTs ? { threadTs } : {}) })
      return message({ ts: '1781131500.000100', outgoing: true, text, threadTs: threadTs ?? null })
    }),
  }
  const mindwtr: AgentRunsMindwtr = {
    getTask: mock(async (id: string) => task(id)),
    listTasks: mock(async () => []),
    updateTask: mock(async (id: string) => task(id)),
    completeTask: mock(async (id: string) => task(id)),
    search: mock(async () => ({ tasks: [], projects: [] })),
  }
  app = new Hono()
  mountAgentRunsRoutes(app, { store, mindwtr, dailyBudgetUsd: 0, runnerToken: 'runner-secret', slack, log: () => {} })
  store.seedAccess(SLACK_ACCESS)
})

const DRAFT = 'Экспорт — около 12 часов, начну в четверг.'

/** A task run parked on a confirmation to post; returns its id. */
async function runAwaitingConfirmation(target = confirmationTarget(ANNA), draft = DRAFT): Promise<string> {
  await post('/v1/agent-runs', { taskId: `t-${Math.random()}` })
  const id = (await claim()).at(-1)!.run.id
  await finish(id, { state: 'confirm', pending: { kind: 'confirm', action: 'Отправить сообщение в Slack', target, draft }, sessionId: 's1' })
  return id
}

/** …and the user approved it, and the runner picked the run up again. */
async function approvedRun(target?: string, draft?: string): Promise<string> {
  const id = await runAwaitingConfirmation(target, draft)
  await post(`/v1/agent-runs/${id}/reply`, { kind: 'approve' })
  await claim()
  return id
}

const toAnna = (runId: string, over: Record<string, unknown> = {}) => ({ runId, team: ACME.teamId, channel: ANNA.id, text: DRAFT, ...over })

describe('reading', () => {
  it('lists workspaces and conversations, each with the line a confirmation needs', async () => {
    const workspaces = await json<{ items: Array<{ teamName: string; send: boolean }> }>(get('/v1/slack/workspaces'))
    expect(workspaces.items).toEqual([{ ...ACME, send: true }, { ...OTHER, send: false }])

    const found = await json<{ items: Array<{ id: string; target: string }> }>(get(`/v1/slack/conversations?team=${ACME.teamId}&q=anna`))
    expect(found.items).toEqual([{ ...ANNA, target: 'Slack · Acme Dev · Anna Example (D0ANNA0001)' }])
    expect((await get('/v1/slack/conversations')).status).toBe(400)

    const one = await json<{ conversation: { target: string } }>(get(`/v1/slack/conversations/${ACME.teamId}/${DEV.id}`))
    expect(one.conversation.target).toBe('Slack · Acme Dev · #dev (C0DEV00001)')
  })

  it('reads the latest messages of a conversation or of a thread', async () => {
    const res = await json<{ conversation: { id: string }; items: SlackMessageInfo[] }>(
      get(`/v1/slack/conversations/${ACME.teamId}/${DEV.id}/messages?limit=500&thread=1781131391.484159`)
    )
    expect(res.conversation.id).toBe(DEV.id)
    expect(slack.history).toHaveBeenCalledWith(ACME.teamId, DEV.id, { limit: 50, thread: '1781131391.484159' })
    expect((await get(`/v1/slack/conversations/${ACME.teamId}/${DEV.id}/messages?thread=yesterday`)).status).toBe(400)
  })

  it('a user id stands for the DM with that person', async () => {
    const res = await json<{ conversation: { id: string } }>(get(`/v1/slack/conversations/${ACME.teamId}/${ANNA.peerId}`))
    expect(res.conversation.id).toBe(ANNA.id)
  })

  it('explains an unknown workspace or conversation, and a malformed id', async () => {
    expect((await get(`/v1/slack/conversations/T0NOPE0001/${DEV.id}`)).status).toBe(404)
    expect((await get(`/v1/slack/conversations/${ACME.teamId}/C0MISSING1`)).status).toBe(404)
    expect((await get(`/v1/slack/conversations/${ACME.teamId}/general`)).status).toBe(400)
  })

  it('answers 503 while no workspace has a working session', async () => {
    live = []
    expect((await get('/v1/slack/workspaces')).status).toBe(503)
  })
})

describe('posting needs the confirmation the user approved', () => {
  it('refuses without an approval and while the confirmation is still waiting', async () => {
    await post('/v1/agent-runs', { taskId: 't1' })
    const running = (await claim())[0]!.run.id
    const refused = await send(toAnna(running))
    expect(refused.status).toBe(403)
    // The refusal hands over the exact target to ask with.
    expect((await json<{ error: string }>(refused)).error).toContain('Slack · Acme Dev · Anna Example (D0ANNA0001)')

    const waiting = await runAwaitingConfirmation()
    expect((await send(toAnna(waiting))).status).toBe(403)
    expect((await send({ team: ACME.teamId, channel: ANNA.id, text: DRAFT })).status).toBe(400)
    expect((await send(toAnna('no-such-run'))).status).toBe(403)
    expect(sent).toEqual([])
  })

  it('posts the approved text to the approved conversation, once', async () => {
    const id = await approvedRun()
    const res = await send(toAnna(id, { text: `${DRAFT}\r\n`, threadTs: '1781131391.484159' }))
    expect(res.status).toBe(200)
    expect(await json<{ ok: boolean; message: { ts: string } }>(res)).toMatchObject({ ok: true, message: { ts: '1781131500.000100' } })
    expect(sent).toEqual([{ team: ACME.teamId, channel: ANNA.id, text: `${DRAFT}\r\n`, threadTs: '1781131391.484159' }])

    // The approval is spent: the same request again is refused.
    expect((await send(toAnna(id))).status).toBe(403)
    expect(sent).toHaveLength(1)
  })

  it('refuses another text or another conversation than the user saw', async () => {
    const id = await approvedRun()
    expect((await send(toAnna(id, { text: `${DRAFT} И пришлю счёт.` }))).status).toBe(403)
    const wrong = await send(toAnna(id, { channel: DEV.id }))
    expect(wrong.status).toBe(403)
    expect((await json<{ error: string }>(wrong)).error).toContain('#dev (C0DEV00001)')
    expect(sent).toEqual([])
    // Neither attempt used the approval up; the person's user id names the same DM.
    expect((await send(toAnna(id, { channel: ANNA.peerId }))).status).toBe(200)
  })

  it('refuses a workspace where posting is not switched on, whatever was approved', async () => {
    const id = await approvedRun(confirmationTarget(OTHER_DEV))
    const res = await send({ runId: id, team: OTHER.teamId, channel: OTHER_DEV.id, text: DRAFT })
    expect(res.status).toBe(403)
    expect((await json<{ error: string }>(res)).error).toContain('Other Org')
    expect(sent).toEqual([])
  })

  it('says why when the workspace is listed but its token may not post', async () => {
    slack.agentWorkspaces = mock(() => [{ ...ACME, send: false, sendBlocked: 'у приложения Slack в этой организации нет права chat:write' }])
    const id = await approvedRun()
    const res = await send(toAnna(id))
    expect(res.status).toBe(403)
    expect((await json<{ error: string }>(res)).error).toContain('chat:write')
    // Nothing was spent: once the token can post, the same approval goes through.
    slack.agentWorkspaces = mock(() => [{ ...ACME, send: true }])
    expect((await send(toAnna(id))).status).toBe(200)
  })

  it('an answer, a rejection or a plain message approves nothing', async () => {
    for (const kind of ['reject', 'message', 'answer']) {
      const id = await runAwaitingConfirmation()
      await post(`/v1/agent-runs/${id}/reply`, { kind, text: 'не сейчас' })
      await claim()
      expect((await send(toAnna(id))).status).toBe(403)
    }
    expect(sent).toEqual([])
  })

  it('the approval lasts one turn', async () => {
    const id = await approvedRun()
    await finish(id, { state: 'question', pending: { kind: 'question', question: 'Точно?', options: [] } })
    await post(`/v1/agent-runs/${id}/reply`, { kind: 'answer', text: 'да' })
    await claim()
    expect((await send(toAnna(id))).status).toBe(403)
  })

  it('keeps the approval when Slack itself failed, and says so when the session is dead', async () => {
    const id = await approvedRun()
    slack.fail = new SlackSessionError('Сессия Slack в «Acme Dev» больше не действует (invalid_auth).')
    const dead = await send(toAnna(id))
    expect(dead.status).toBe(503)
    expect((await json<{ error: string }>(dead)).error).toContain('больше не действует')
    slack.fail = new Error('ratelimited')
    expect((await send(toAnna(id))).status).toBe(502)
    slack.fail = null
    expect((await send(toAnna(id))).status).toBe(200)
  })

  it('checks the body before anything else', async () => {
    const id = await approvedRun()
    expect((await send(toAnna(id, { text: '   ' }))).status).toBe(400)
    expect((await send(toAnna(id, { text: 'x'.repeat(4001) }))).status).toBe(400)
    expect((await send(toAnna(id, { channel: '#dev' }))).status).toBe(400)
    expect((await send(toAnna(id, { threadTs: 'latest' }))).status).toBe(400)
    expect((await send(toAnna(id, { team: '' }))).status).toBe(400)
    expect(sent).toEqual([])
  })
})

describe('the access row is the switch', () => {
  it('read scope keeps reading and refuses posting', async () => {
    store.upsertAccess({ ...SLACK_ACCESS, scope: 'read' }, null)
    expect((await get('/v1/slack/workspaces')).status).toBe(200)
    const id = await approvedRun()
    const res = await send(toAnna(id))
    expect(res.status).toBe(403)
    expect((await json<{ error: string }>(res)).error).toContain('только на чтение')
  })

  it('a revoked access closes every route', async () => {
    store.setAccessStatus('slack', 'active', 'revoking')
    expect((await get('/v1/slack/workspaces')).status).toBe(403)
    expect((await get(`/v1/slack/conversations?team=${ACME.teamId}`)).status).toBe(403)
    expect((await send(toAnna('x'))).status).toBe(403)
  })

  it('asking for Slack switches it back on without a provisioning run', async () => {
    await post('/v1/agent-accesses/slack/revoke')
    expect((await get('/v1/slack/workspaces')).status).toBe(403)
    const direct = await json<{ enqueued: number; access: AccessRecord }>(post('/v1/agent-runs', { provision: { service: 'Slack', scope: 'read' } }))
    expect(direct).toMatchObject({ enqueued: 0, access: { name: 'slack', status: 'active', scope: 'read' } })

    // A task agent asks, the user grants: the run goes straight back to work.
    await post('/v1/agent-runs', { taskId: 't9' })
    const id = (await claim())[0]!.run.id
    await finish(id, { state: 'confirm', pending: { kind: 'access', service: 'Слак', purpose: 'ответить Анне', scope: 'write' } })
    const granted = await json<{ run: { state: string }; provision?: unknown }>(post(`/v1/agent-runs/${id}/access`, { decision: 'grant' }))
    expect(granted.provision).toBeUndefined()
    expect(granted.run.state).toBe('queued')
    expect(store.getAccess('slack')).toMatchObject({ status: 'active', scope: 'write' })
  })
})

describe('what counts as the conversation the user approved', () => {
  it('needs the workspace, the id and the real name together', () => {
    expect(targetNamesConversation('Slack · Acme Dev · #dev (C0DEV00001)', DEV)).toBe(true)
    expect(targetNamesConversation('slack, acme dev, #DEV — c0dev00001', DEV)).toBe(true)
    // The id alone says nothing to the person approving.
    expect(targetNamesConversation('Slack · Acme Dev · #random (C0DEV00001)', DEV)).toBe(false)
    // "#dev-ops" is not "#dev", and the workspace's own name does not stand in for the channel.
    expect(targetNamesConversation('Slack · Acme Dev · #dev-ops (C0DEV00001)', DEV)).toBe(false)
    expect(targetNamesConversation('Slack · Acme Dev (C0DEV00001)', DEV)).toBe(false)
    // Another channel's id, or another workspace's #dev.
    expect(targetNamesConversation('Slack · Acme Dev · #dev (C0DEVOPS01)', DEV)).toBe(false)
    expect(targetNamesConversation('Slack · Other Org · #dev (C0DEV00001)', DEV)).toBe(false)
    expect(targetNamesConversation('Slack · Acme Dev · Anna Example (D0ANNA0001)', ANNA)).toBe(true)
    expect(targetNamesConversation('Slack · Acme Dev · Boris (D0ANNA0001)', ANNA)).toBe(false)
  })

  it('names the reason for each refusal', () => {
    const approved = { kind: 'confirm' as const, action: 'Отправить', target: confirmationTarget(ANNA), draft: DRAFT }
    expect(slackSendRefusal(approved, ANNA, DRAFT)).toBeNull()
    expect(slackSendRefusal(approved, ANNA, `  ${DRAFT}\n`)).toBeNull()
    expect(slackSendRefusal(null, ANNA, DRAFT)).toContain('request_confirmation')
    expect(slackSendRefusal(approved, ANNA, 'другой текст')).toContain('Текст отличается')
    expect(slackSendRefusal(approved, DEV, DRAFT)).toContain('#dev (C0DEV00001)')
  })

  it('takes conversation and user ids, nothing else', () => {
    expect(parseSlackRef('C0DEV00001')).toBe('C0DEV00001')
    expect(parseSlackRef(' D0ANNA0001 ')).toBe('D0ANNA0001')
    expect(parseSlackRef('U0ANNA0001')).toBe('U0ANNA0001')
    expect(parseSlackRef('#general')).toBeNull()
    expect(parseSlackRef('../send')).toBeNull()
  })
})
