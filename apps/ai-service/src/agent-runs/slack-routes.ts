/**
 * Slack for the inbox agents — the user's own account in each workspace,
 * through the browser sessions ai-service already reads Slack with
 * (../channels/slack.ts).
 *
 *   GET  /v1/slack/workspaces                                   workspaces, and where posting is on
 *   GET  /v1/slack/conversations?team=&q=&limit=                the user's conversations by name
 *   GET  /v1/slack/conversations/:team/:channel                 one conversation, resolved
 *   GET  /v1/slack/conversations/:team/:channel/messages?limit=&thread=
 *   POST /v1/slack/send { runId, team, channel, text, threadTs } post a message
 *
 * All of it is switched by the `slack` row of the access registry: revoked
 * means every route answers 403, read scope means no posting at all.
 *
 * Posting follows the Telegram route: the request has to name a run whose
 * current turn was started by the user approving a confirmation, the text has
 * to be the draft they approved, and the confirmation has to name the
 * workspace and the conversation the way Slack itself names them. One approval
 * posts one message. On top of that a workspace takes posts only when it is
 * listed in SLACK_SEND_TEAMS.
 */

import type { Context, Hono } from 'hono'
import {
  SlackSendDisabledError,
  SlackSessionError,
  SlackTargetNotFoundError,
  isSlackTs,
  parseSlackRef,
  type SlackConversationInfo,
  type SlackMessageInfo,
  type SlackWorkspaceInfo,
} from '../channels/slack'
import type { AgentRunStore } from './store'
import type { AccessSpec, PendingConfirm } from './types'

/** The slice of SlackChannel the routes need (kept narrow for tests). */
export interface SlackAgentApi {
  agentWorkspaces(): SlackWorkspaceInfo[]
  conversationInfo(team: string, ref: string): Promise<SlackConversationInfo>
  findConversations(team: string, opts: { query?: string; limit?: number }): Promise<SlackConversationInfo[]>
  history(team: string, channel: string, opts: { limit?: number; thread?: string }): Promise<SlackMessageInfo[]>
  send(team: string, channel: string, text: string, threadTs?: string): Promise<SlackMessageInfo>
}

export interface SlackRoutesDeps {
  store: AgentRunStore
  slack: SlackAgentApi
  log?: (msg: string) => void
}

export const SLACK_ACCESS_NAME = 'slack'

/** `hosts` stays empty: write scope must not make the runner's guard wave slack.com through. */
export const SLACK_ACCESS: AccessSpec = {
  name: SLACK_ACCESS_NAME,
  kind: 'http',
  scope: 'write',
  hosts: [],
  envVars: [],
  mcpServer: '',
  skill: 'slack',
  notes:
    'Slack пользователя через ai-service: организации, чаты и свежие сообщения — GET $AI_SERVICE_URL/v1/slack/… ' +
    'Отправка сообщения от его имени — только после mcp__gtd__request_confirmation, одно подтверждение на одно сообщение, ' +
    'и только в организациях, где она включена. Как именно — в скилле slack.',
}

/** What agents ask for when they mean this access. */
export const SLACK_ACCESS_PATTERN = /^(slack|слак|слэк)$/i

/** Slack shows a message whole up to here; longer ones get split. */
const MAX_TEXT = 4000

const intParam = (raw: string | undefined, fallback: number, min: number, max: number): number => {
  const n = Number(raw)
  return Number.isFinite(n) && raw !== undefined && raw !== '' ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
}

const normalizeText = (t: string): string => t.replace(/\r\n?/g, '\n').trim()

/** `#general`, a person's name, or Slack's own name of a group DM. */
export const conversationLabel = (conv: SlackConversationInfo): string =>
  conv.kind === 'channel' || conv.kind === 'private' ? `#${conv.name}` : conv.name

/** The line a confirmation has to carry for this conversation; the routes hand it out ready to copy. */
export const confirmationTarget = (conv: SlackConversationInfo): string =>
  `Slack · ${conv.teamName} · ${conversationLabel(conv)} (${conv.id})`

/**
 * Whether the confirmation the user saw names this conversation. All three
 * parts are required: the workspace (two of them may each have a #general),
 * the conversation id (exact), and its real name — the id means nothing to
 * the person approving, so the readable part has to be true as well.
 * Pure — tested directly.
 */
export function targetNamesConversation(target: string, conv: SlackConversationInfo): boolean {
  const t = target.toLowerCase()
  const team = conv.teamName.trim().toLowerCase()
  const name = conv.name.trim().toLowerCase()
  if (!new RegExp(`(^|[^a-z0-9])${conv.id.toLowerCase()}([^a-z0-9]|$)`).test(t)) return false
  if (!(team.length >= 2 && t.includes(team)) && !t.includes(conv.teamId.toLowerCase())) return false
  if (!name) return false
  if (conv.kind === 'dm' || conv.kind === 'group_dm') return t.includes(name)
  // `#dev` must not pass on the strength of "#dev-ops" or of the workspace being called "Acme Dev".
  const at = t.indexOf(`#${name}`)
  return at >= 0 && !/[a-z0-9_.\-]/.test(t[at + name.length + 1] ?? ' ')
}

/** Why this message may not be posted under this approval, or null when it may. Pure. */
export function slackSendRefusal(approved: PendingConfirm | null, conv: SlackConversationInfo, text: string): string | null {
  const wanted = confirmationTarget(conv)
  if (!approved) {
    return (
      'Отправка в Slack возможна только в ходе, который начался с подтверждения пользователя. ' +
      `Вызови mcp__gtd__request_confirmation: в target — «${wanted}», в draft — точный текст сообщения, и заверши ход.`
    )
  }
  if (normalizeText(approved.draft) !== normalizeText(text)) {
    return (
      'Текст отличается от того, что подтвердил пользователь. Отправь ровно подтверждённый текст ' +
      'или запроси новое подтверждение с новым текстом через mcp__gtd__request_confirmation.'
    )
  }
  if (!targetNamesConversation(approved.target, conv)) {
    return (
      `Пользователь подтвердил отправку в «${approved.target}», а запрос идёт в «${wanted}». ` +
      'Запроси новое подтверждение и укажи в target именно эту строку.'
    )
  }
  return null
}

export function mountSlackRoutes(app: Hono, deps: SlackRoutesDeps): void {
  const { store, slack } = deps
  const log = deps.log ?? ((m: string) => console.log(`[agent-slack] ${m}`))

  /** The registry row is the switch; at least one workspace must have a working session. */
  const closed = (c: Context, needWrite = false) => {
    const access = store.getAccess(SLACK_ACCESS_NAME)
    if (!access || access.status !== 'active') {
      return c.json({ error: 'Доступ «slack» не подключён. Если он нужен для задачи, вызови mcp__gtd__request_access.' }, 403)
    }
    if (needWrite && access.scope !== 'write') {
      return c.json({ error: 'Доступ «slack» выдан только на чтение: отправлять сообщения нельзя. Сохрани черновик в итоге задачи.' }, 403)
    }
    if (slack.agentWorkspaces().length === 0) {
      return c.json({ error: 'Ни одна организация Slack сейчас не подключена (нет действующих сессий).' }, 503)
    }
    return null
  }

  const failed = (c: Context, err: unknown) => {
    const message = (err as Error).message || String(err)
    if (err instanceof SlackTargetNotFoundError) {
      return c.json({ error: `${message}. Организации — GET /v1/slack/workspaces, чаты — GET /v1/slack/conversations?team=<id>&q=<часть названия>.` }, 404)
    }
    if (err instanceof SlackSendDisabledError) return c.json({ error: `${message}. Сохрани черновик в итоге задачи.` }, 403)
    if (err instanceof SlackSessionError) return c.json({ error: message }, 503)
    log(`request failed: ${message}`)
    return c.json({ error: `Slack: ${message.slice(0, 300)}` }, 502)
  }

  const BAD_TEAM = 'team: id организации (T…) из /v1/slack/workspaces'
  const BAD_CHANNEL = 'channel: id чата (C…, G…, D…) из /v1/slack/conversations или id человека (U…) для личного чата с ним'
  const withTarget = (conv: SlackConversationInfo) => ({ ...conv, target: confirmationTarget(conv) })

  app.get('/v1/slack/workspaces', (c) => {
    const no = closed(c)
    if (no) return no
    return c.json({ items: slack.agentWorkspaces() })
  })

  app.get('/v1/slack/conversations', async (c) => {
    const no = closed(c)
    if (no) return no
    const team = (c.req.query('team') ?? '').trim()
    if (!team) return c.json({ error: BAD_TEAM }, 400)
    try {
      const items = await slack.findConversations(team, {
        query: (c.req.query('q') ?? '').slice(0, 100),
        limit: intParam(c.req.query('limit'), 30, 1, 100),
      })
      return c.json({ items: items.map(withTarget) })
    } catch (err) {
      return failed(c, err)
    }
  })

  app.get('/v1/slack/conversations/:team/:channel', async (c) => {
    const no = closed(c)
    if (no) return no
    const ref = parseSlackRef(c.req.param('channel') ?? '')
    if (ref === null) return c.json({ error: BAD_CHANNEL }, 400)
    try {
      return c.json({ conversation: withTarget(await slack.conversationInfo(c.req.param('team') ?? '', ref)) })
    } catch (err) {
      return failed(c, err)
    }
  })

  app.get('/v1/slack/conversations/:team/:channel/messages', async (c) => {
    const no = closed(c)
    if (no) return no
    const team = c.req.param('team') ?? ''
    const ref = parseSlackRef(c.req.param('channel') ?? '')
    if (ref === null) return c.json({ error: BAD_CHANNEL }, 400)
    const thread = c.req.query('thread')
    if (thread !== undefined && !isSlackTs(thread)) return c.json({ error: 'thread: ts сообщения, с которого начался тред (например 1781131391.484159)' }, 400)
    try {
      const conversation = await slack.conversationInfo(team, ref)
      const items = await slack.history(team, conversation.id, {
        limit: intParam(c.req.query('limit'), 15, 1, 50),
        ...(thread ? { thread } : {}),
      })
      return c.json({ conversation: withTarget(conversation), items })
    } catch (err) {
      return failed(c, err)
    }
  })

  app.post('/v1/slack/send', async (c) => {
    const no = closed(c, true)
    if (no) return no
    const body = (await c.req.json().catch(() => ({}))) as { runId?: unknown; team?: unknown; channel?: unknown; text?: unknown; threadTs?: unknown }
    const runId = typeof body.runId === 'string' ? body.runId : ''
    const team = typeof body.team === 'string' ? body.team.trim() : ''
    const text = typeof body.text === 'string' ? body.text : ''
    const ref = parseSlackRef(typeof body.channel === 'string' ? body.channel : '')
    if (!team) return c.json({ error: BAD_TEAM }, 400)
    if (ref === null) return c.json({ error: BAD_CHANNEL }, 400)
    if (!normalizeText(text)) return c.json({ error: 'text required' }, 400)
    if (text.length > MAX_TEXT) return c.json({ error: `text длиннее ${MAX_TEXT} символов — раздели на несколько сообщений, каждое со своим подтверждением` }, 400)
    if (body.threadTs !== undefined && body.threadTs !== null && !isSlackTs(body.threadTs)) {
      return c.json({ error: 'threadTs: ts сообщения, с которого начался тред (например 1781131391.484159)' }, 400)
    }
    const threadTs = isSlackTs(body.threadTs) ? body.threadTs : undefined
    if (!runId) return c.json({ error: 'runId required: передай "$AGENT_RUN_ID"' }, 400)

    const approved = store.approvedConfirm(runId)
    let conv: SlackConversationInfo
    try {
      // Resolve first: the refusal has to name the real conversation, not what the agent called it.
      conv = await slack.conversationInfo(team, ref)
    } catch (err) {
      return failed(c, err)
    }
    const workspace = slack.agentWorkspaces().find((w) => w.teamId === conv.teamId)
    if (!workspace?.send) {
      log(`send refused for run ${runId.slice(0, 8)}: posting is off in ${conv.teamName}`)
      const why = workspace?.sendBlocked ? `отправить нельзя: ${workspace.sendBlocked}` : 'отправка от имени пользователя не включена'
      return c.json({ error: `В организации «${conv.teamName}» ${why}. Сохрани черновик в итоге задачи: пользователь отправит сам.` }, 403)
    }
    const refusal = slackSendRefusal(approved, conv, text)
    if (refusal || !approved) {
      log(`send refused for run ${runId.slice(0, 8)} → ${confirmationTarget(conv)}`)
      return c.json({ error: refusal }, 403)
    }
    // Taken before sending, so two requests racing on one approval cannot both go out.
    if (!store.takeApproval(runId)) {
      return c.json({ error: 'Это подтверждение уже использовано: одно подтверждение — одно сообщение.' }, 409)
    }
    try {
      const message = await slack.send(conv.teamId, conv.id, text, threadTs)
      log(`sent for run ${runId.slice(0, 8)} → ${confirmationTarget(conv)}, ts ${message.ts}`)
      return c.json({ ok: true, conversation: conv, message })
    } catch (err) {
      store.restoreApproval(runId, approved)
      return failed(c, err)
    }
  })
}
