/**
 * Slack adapter — user-token (xoxp-) polling across one or more workspaces.
 *
 * Why user-token + poll (not bot + Socket Mode): the goal is "see what I see"
 * across workspaces the user does NOT own. A bot only sees DMs to itself and
 * @-mentions; a user token inherits the user's own visibility (DMs, group DMs,
 * channels they're a member of). Each workspace yields its own xoxp- token, so
 * config is an array of { token } — one per workspace.
 *
 * Primary path — search.messages as the "what's new" feed:
 *   conversations.history for non-Marketplace apps is Tier 1 since 2026-03-03
 *   (1 request/minute per workspace, max 15 messages), which makes
 *   per-conversation polling useless at 300+ conversations (~28h per full
 *   round). search.messages is NOT subject to that cut (Tier 2, ~20/min) and
 *   one `after:<date>` query returns every new message across the whole
 *   workspace — channels, DMs, and thread replies (which history never
 *   surfaces). Matches carry full text + author + channel, so no history
 *   calls are needed at all. One workspace-level cursor (newest seen ts)
 *   replaces per-conversation cursors.
 *
 * Fallback path — per-conversation history round-robin:
 *   Used only when the token lacks search scopes (detected at init). Walks
 *   conversations round-robin, spending the scarce 1/min history budget on
 *   one conversation per cycle. Slow but correct; acceptable for small
 *   workspaces.
 *
 * This is background collection, not realtime — lag of minutes is acceptable.
 *
 * Push/pull: both slack_dm (im/mpim) and slack_channel are pull — they land
 * in the Context Store and go through the Commitment pipeline, never straight
 * to the inbox.
 */

import { WebClient } from '@slack/web-api'
import type { Channel, CaptureSink } from './types'
import type { CapturedItem } from '../capture/normalizer'

export interface SlackWorkspaceConfig {
  /**
   * Workspace token. Either an xoxp- OAuth user token, or an xoxc- browser
   * session token (the web client's own token). xoxc requires `cookie`.
   */
  token: string
  /**
   * The `d` cookie value (xoxd-...) for xoxc session tokens. When set, every
   * request carries `Cookie: d=<cookie>` so Slack accepts the session token,
   * exactly like the browser tab it was lifted from. Omit for xoxp tokens.
   *
   * Tradeoff: no app install needed in the workspace ("see what I see" via
   * your own session), but xoxc rotates (hours→weeks) and this is against
   * Slack ToS — on rotation the workspace logs invalid_auth and goes idle
   * until the token is refreshed from DevTools.
   */
  cookie?: string
}

export interface SlackConfig {
  workspaces: SlackWorkspaceConfig[]
  /** Poll cadence per workspace. Default 5 min. */
  pollIntervalMs?: number
  /**
   * conversations.history calls allowed per workspace per rolling minute.
   * Slack's Tier-1 ceiling for non-Marketplace apps is 1. Default 1.
   */
  historyBudgetPerMin?: number
  /** Delay between paced non-history API calls within a workspace. Default 1500ms. */
  pacingMs?: number
  /**
   * When set (non-empty), only these team IDs are polled. The browser
   * extension pushes every signed-in workspace; this keeps the noise of
   * inactive ones (and their LLM cost) out without touching the extension.
   * Empty/undefined = allow all (back-compat).
   */
  teamAllowlist?: Set<string>
  /**
   * Capture the user's own outgoing messages (fromSelf=true). They are
   * completion evidence ("sent it", "оплатил" about an open item) and
   * first-person commitments. Default true.
   */
  captureOutgoing?: boolean
  /**
   * Team IDs where agents may post as the user (the agent routes check the
   * user's approval before calling send). Empty = nowhere. Reading for agents
   * works in every polled workspace.
   */
  sendTeams?: Set<string>
}

/** A workspace as the agent routes see it. */
export interface SlackWorkspaceInfo {
  teamId: string
  teamName: string
  /** Whether a message can be posted here: the workspace is listed for it and the token is allowed to. */
  send: boolean
  /** Why not, when the workspace is listed but the token cannot post. */
  sendBlocked?: string
}

/** A conversation resolved against Slack: what it really is, not what the caller called it. */
export interface SlackConversationInfo {
  teamId: string
  teamName: string
  id: string
  kind: 'channel' | 'private' | 'dm' | 'group_dm'
  /** Channel name without `#`, the other person's name for a DM, Slack's own name for a group DM. */
  name: string
  /** The other person's user id, for a DM. */
  peerId: string | null
}

export interface SlackMessageInfo {
  ts: string
  date: string
  from: string
  fromId: string | null
  /** True when the user wrote it. */
  outgoing: boolean
  text: string
  /** The thread this message belongs to, when it is in one. */
  threadTs: string | null
  permalink?: string | null
}

/** No such workspace, conversation or person. */
export class SlackTargetNotFoundError extends Error {}
/** The browser session the workspace was read through no longer works. */
export class SlackSessionError extends Error {}
/** Posting is not switched on for the workspace. */
export class SlackSendDisabledError extends Error {}

const CONVERSATION_ID = /^[CDG][A-Z0-9]{6,}$/
const USER_ID = /^[UW][A-Z0-9]{6,}$/
const DEAD_SESSION = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])
const NO_TARGET = new Set(['channel_not_found', 'user_not_found', 'users_not_found', 'thread_not_found', 'not_in_channel', 'is_archived'])

/** A conversation id (C…/G…/D…) or a user id (U…/W…, meaning the DM with them); null for anything else. */
export function parseSlackRef(raw: string): string | null {
  const ref = raw.trim().replace(/^#/, '')
  return CONVERSATION_ID.test(ref) || USER_ID.test(ref) ? ref : null
}

/** A Slack message ts ("1781131391.484159"). */
export const isSlackTs = (raw: unknown): raw is string => typeof raw === 'string' && /^\d{9,11}\.\d{6}$/.test(raw)

const slackErrorCode = (err: unknown): string => (err as { data?: { error?: string } })?.data?.error ?? ''

const NO_POST_SCOPE =
  'у приложения Slack в этой организации нет права chat:write, а живой браузерной сессии сейчас нет — ' +
  'нужна свежая сессия от расширения Slack Token Bridge или право chat:write у приложения'

interface ConversationCursorStore {
  /** Returns the last-seen Slack ts for a conversation, or null if unseen. */
  get(key: string): Promise<string | null>
  set(key: string, ts: string): Promise<void>
}

interface SlackConversation {
  id: string
  is_im?: boolean
  is_mpim?: boolean
  is_private?: boolean
  is_channel?: boolean
  is_group?: boolean
  name?: string
  user?: string
}

interface SlackMessage {
  type?: string
  subtype?: string
  text?: string
  ts: string
  user?: string
  bot_id?: string
}

interface SearchMatch {
  ts?: string
  text?: string
  user?: string
  username?: string
  channel?: {
    id?: string
    name?: string
    is_im?: boolean
    is_mpim?: boolean
    is_private?: boolean
    is_group?: boolean
  }
}

const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000
const DEFAULT_HISTORY_BUDGET_PER_MIN = 1
const DEFAULT_PACING_MS = 1500
/** Hard cap on search pagination per cycle (100 matches/page). */
const SEARCH_MAX_PAGES = 5

/**
 * Per-workspace budget for conversations.history. Refills 1/min (sliding
 * window over the last 60s). When Slack returns 429 with Retry-After, we
 * block the bucket until that deadline regardless of the window.
 */
export class HistoryBudget {
  private timestamps: number[] = []
  private blockedUntil = 0

  constructor(private perMin: number) {}

  /** True if a history call may be spent right now. */
  canSpend(now = Date.now()): boolean {
    if (now < this.blockedUntil) return false
    this.prune(now)
    return this.timestamps.length < this.perMin
  }

  spend(now = Date.now()): void {
    this.timestamps.push(now)
  }

  /** Apply a Retry-After (seconds) pause from a 429 response. */
  penalize(retryAfterSec: number, now = Date.now()): void {
    const until = now + Math.max(1, retryAfterSec) * 1000
    if (until > this.blockedUntil) this.blockedUntil = until
  }

  private prune(now: number): void {
    const cutoff = now - 60_000
    while (this.timestamps.length > 0 && this.timestamps[0]! < cutoff) {
      this.timestamps.shift()
    }
  }
}

/** Extract Retry-After seconds from a Slack WebAPI error, defaulting to 60. */
function retryAfterFromError(err: unknown): number | null {
  const e = err as { code?: string; retryAfter?: number; data?: { error?: string } }
  // @slack/web-api surfaces rate limits as code 'slack_webapi_rate_limited_error'
  // with a numeric retryAfter (seconds) on the error object.
  if (typeof e?.retryAfter === 'number') return e.retryAfter
  if (e?.code === 'slack_webapi_rate_limited_error') return 60
  return null
}

export class SlackChannel implements Channel {
  readonly name = 'slack'

  private workspaces: SlackWorkspace[]
  private pollIntervalMs: number
  private timer: NodeJS.Timeout | null = null
  private stopped = false
  private running = false
  private readonly sink: CaptureSink
  private readonly cursors: ConversationCursorStore
  private readonly historyBudget: number
  private readonly pacingMs: number
  private readonly teamAllowlist: Set<string>
  private readonly captureOutgoing: boolean
  private readonly sendTeams: Set<string>
  /**
   * The OAuth-token workspace a browser session took the place of, by team.
   * A session can die at any moment (sign-out, rotation with the browser
   * closed); the OAuth token does not, so reading goes back to it.
   */
  private readonly oauthFallback = new Map<string, SlackWorkspace>()

  constructor(
    config: SlackConfig,
    sink: CaptureSink,
    cursors: ConversationCursorStore
  ) {
    this.pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.historyBudget = config.historyBudgetPerMin ?? DEFAULT_HISTORY_BUDGET_PER_MIN
    this.pacingMs = config.pacingMs ?? DEFAULT_PACING_MS
    this.teamAllowlist = config.teamAllowlist ?? new Set()
    this.captureOutgoing = config.captureOutgoing ?? true
    this.sendTeams = config.sendTeams ?? new Set()
    this.sink = sink
    this.cursors = cursors
    this.workspaces = config.workspaces.map(
      (ws) =>
        new SlackWorkspace(
          ws.token,
          ws.cookie,
          sink,
          cursors,
          this.historyBudget,
          this.pacingMs,
          this.captureOutgoing
        )
    )
  }

  /** True when the allowlist is empty (allow all) or contains this team. */
  private isAllowed(teamId: string): boolean {
    return this.teamAllowlist.size === 0 || this.teamAllowlist.has(teamId)
  }

  /**
   * Add or refresh a session-token (xoxc+d) workspace at runtime — the browser
   * extension calls this through POST /v1/slack/session whenever it lifts a
   * fresh credential. init() resolves identity; if a workspace with the same
   * teamId already exists we swap its credential in place (token rotation)
   * rather than duplicating it. Returns the resolved team name on success.
   * Throws on auth failure so the caller can surface invalid_auth.
   */
  async upsertSessionWorkspace(token: string, cookie: string): Promise<{ teamId: string; teamName: string; allowed: boolean }> {
    const ws = new SlackWorkspace(
      token,
      cookie,
      this.sink,
      this.cursors,
      this.historyBudget,
      this.pacingMs,
      this.captureOutgoing
    )
    await ws.init() // throws on bad credential — caller maps to 401
    // Auth succeeded so the caller can persist the (valid) credential, but we
    // only register non-allowlisted teams' identity — they won't be polled.
    if (!this.isAllowed(ws.teamId)) {
      console.log(`[slack] session workspace ignored (not in allowlist): ${ws.teamName} (${ws.teamId})`)
      return { teamId: ws.teamId, teamName: ws.teamName, allowed: false }
    }
    const existingIdx = this.workspaces.findIndex((w) => w.teamId === ws.teamId)
    if (existingIdx >= 0) {
      const previous = this.workspaces[existingIdx]!
      if (!previous.isSession) this.oauthFallback.set(ws.teamId, previous)
      this.workspaces[existingIdx] = ws
      console.log(`[slack] session workspace refreshed: ${ws.teamName} (${ws.teamId})`)
    } else {
      this.workspaces.push(ws)
      console.log(`[slack] session workspace added: ${ws.teamName} (${ws.teamId})`)
    }
    return { teamId: ws.teamId, teamName: ws.teamName, allowed: true }
  }

  // ── For the inbox agents (agent-runs/slack-routes.ts) ──────────────────

  /** Workspaces with a working session, in the order they were added. */
  agentWorkspaces(): SlackWorkspaceInfo[] {
    return this.workspaces
      .filter((w) => w.teamId)
      .map((w) => {
        const listed = this.sendTeams.has(w.teamId)
        return {
          teamId: w.teamId,
          teamName: w.teamName,
          send: listed && w.canPost,
          ...(listed && !w.canPost ? { sendBlocked: NO_POST_SCOPE } : {}),
        }
      })
  }

  /** By team id, or by the workspace's exact name (case aside). */
  private workspace(team: string): SlackWorkspace {
    const key = team.trim().toLowerCase()
    const ws = this.workspaces.find((w) => w.teamId && (w.teamId.toLowerCase() === key || w.teamName.toLowerCase() === key))
    if (!ws) throw new SlackTargetNotFoundError(`Организация Slack «${team}» не подключена или её сессия истекла`)
    return ws
  }

  async conversationInfo(team: string, ref: string): Promise<SlackConversationInfo> {
    return this.workspace(team).conversationInfo(ref)
  }

  async findConversations(team: string, opts: { query?: string; limit?: number } = {}): Promise<SlackConversationInfo[]> {
    return this.workspace(team).findConversations(opts.query ?? '', opts.limit ?? 30)
  }

  async history(team: string, channel: string, opts: { limit?: number; thread?: string } = {}): Promise<SlackMessageInfo[]> {
    return this.workspace(team).history(channel, opts.limit ?? 15, opts.thread)
  }

  /** Post as the user. The caller is responsible for the user's consent. */
  async send(team: string, channel: string, text: string, threadTs?: string): Promise<SlackMessageInfo> {
    const ws = this.workspace(team)
    if (!this.sendTeams.has(ws.teamId)) {
      throw new SlackSendDisabledError(`В организации «${ws.teamName}» отправка от имени пользователя не включена`)
    }
    if (!ws.canPost) throw new SlackSendDisabledError(`Slack «${ws.teamName}»: ${NO_POST_SCOPE}`)
    return ws.send(channel, text, threadTs)
  }

  async start(): Promise<void> {
    this.stopped = false
    // Resolve identity for each workspace before first poll; drop any that fail
    // auth so one bad token doesn't kill the others.
    const ok: SlackWorkspace[] = []
    for (const ws of this.workspaces) {
      try {
        await ws.init()
        if (!this.isAllowed(ws.teamId)) {
          console.log(`[slack] workspace skipped (not in allowlist): ${ws.teamName} (${ws.teamId})`)
          continue
        }
        ok.push(ws)
      } catch (err) {
        console.error('[slack] workspace auth failed, skipping:', err)
      }
    }
    this.workspaces = ok
    // Always arm the loop, even with zero workspaces: the browser extension
    // may push session workspaces later via upsertSessionWorkspace().
    if (this.workspaces.length === 0) {
      console.warn('[slack] no usable workspaces yet — idle, waiting for session push')
    } else {
      console.log(
        `[slack] ${this.workspaces.length} workspace(s): ${this.workspaces.map((w) => w.teamName).join(', ')}`
      )
    }
    this.scheduleLoop(2000)
  }

  /**
   * A workspace whose credential stopped working: reading goes back to the
   * OAuth token it replaced, or the workspace is dropped until the extension
   * pushes a fresh session.
   */
  private retire(ws: SlackWorkspace): void {
    const idx = this.workspaces.indexOf(ws)
    if (idx < 0) return
    // An OAuth token is all there is for its workspace: keep trying it, as before.
    if (!ws.isSession) return
    const fallback = this.oauthFallback.get(ws.teamId)
    if (fallback) {
      this.workspaces[idx] = fallback
      console.warn(`[slack] session for ${ws.teamName} no longer works — reading is back on the OAuth token`)
    } else {
      this.workspaces.splice(idx, 1)
      console.warn(`[slack] session for ${ws.teamName} no longer works — workspace dropped until a fresh one is pushed`)
    }
  }

  private scheduleLoop(delayMs: number): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => void this.loop(), delayMs)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async loop(): Promise<void> {
    if (this.stopped || this.running) return
    this.running = true
    try {
      // A copy: retiring a workspace changes the list.
      for (const ws of [...this.workspaces]) {
        if (this.stopped) break
        try {
          await ws.poll()
        } catch (err) {
          ws.noteAuthFailure(err)
          console.error(`[slack] poll failed for ${ws.teamName}:`, err)
        }
        if (ws.dead) this.retire(ws)
      }
    } finally {
      this.running = false
    }
    this.timer = null
    this.scheduleLoop(this.pollIntervalMs)
  }
}

/** One workspace and its credential. Exported for tests. */
export class SlackWorkspace {
  private web: WebClient
  private selfUserId = ''
  private selfName = ''
  teamName = '<unknown>'
  teamId = ''
  /** Slack userId → display name cache (best-effort, populated lazily). */
  private nameCache = new Map<string, string>()
  private searchAvailable = false
  private historyBudget: HistoryBudget
  /** Round-robin offset into the conversation list across cycles. */
  private rrOffset = 0
  /** A browser session (xoxc + cookie) rather than an OAuth token. */
  readonly isSession: boolean
  /** Set once Slack has refused the credential itself. */
  dead = false
  private namesPrimedAt = 0
  /**
   * Whether the token may post. An OAuth token lists its scopes and needs
   * chat:write; a browser session has none to list and posts like the tab does.
   */
  canPost = false
  private conversationsCache: { at: number; items: SlackConversation[] } | null = null

  constructor(
    token: string,
    cookie: string | undefined,
    private sink: CaptureSink,
    private cursors: ConversationCursorStore,
    historyBudgetPerMin: number,
    private pacingMs: number,
    private captureOutgoing = true
  ) {
    // xoxc session tokens need the `d` cookie + browser-like headers so Slack
    // treats the traffic like the tab the token was lifted from. xoxp tokens
    // use plain bearer auth.
    this.web = cookie
      ? new WebClient(token, {
          headers: {
            Cookie: `d=${cookie}`,
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          },
        })
      : new WebClient(token)
    this.historyBudget = new HistoryBudget(historyBudgetPerMin)
    this.isSession = !!cookie
  }

  async init(): Promise<void> {
    const auth = await this.web.auth.test()
    this.selfUserId = (auth.user_id as string) ?? ''
    this.teamName = (auth.team as string) ?? '<unknown>'
    this.teamId = (auth.team_id as string) ?? ''
    const scopes = (auth.response_metadata as { scopes?: string[] } | undefined)?.scopes
    this.canPost = this.isSession || !scopes || scopes.length === 0 || scopes.includes('chat:write')
    this.selfName = await this.userName(this.selfUserId)
    this.searchAvailable = await this.probeSearch()
    console.log(
      `[slack] ${this.teamName}: mode=${this.searchAvailable ? 'search' : 'history-rr'}`
    )
  }

  /** Remember that Slack refused the credential, so the channel can stop using it. */
  noteAuthFailure(err: unknown): void {
    if (DEAD_SESSION.has(slackErrorCode(err))) this.dead = true
  }

  /** True if this token can call search.messages (has search:read.* scopes). */
  private async probeSearch(): Promise<boolean> {
    try {
      await this.web.search.messages({ query: `after:${dateNDaysAgo(1)}`, count: 1 })
      return true
    } catch (err) {
      const e = err as { data?: { error?: string } }
      if (e?.data?.error === 'missing_scope') return false
      // Transient failure — assume search works, poll() handles errors anyway.
      return true
    }
  }

  /** Resolve a Slack userId to a display name, cached. Falls back to the id. */
  private async userName(userId: string | undefined): Promise<string> {
    if (!userId) return ''
    const hit = this.nameCache.get(userId)
    if (hit !== undefined) return hit
    try {
      const info = await this.web.users.info({ user: userId })
      const u = info.user as { real_name?: string; name?: string } | undefined
      const name = u?.real_name ?? u?.name ?? userId
      this.nameCache.set(userId, name)
      await this.pace()
      return name
    } catch {
      this.nameCache.set(userId, userId)
      return userId
    }
  }

  /** Replace <@U123> mentions in text with @DisplayName, resolving via cache. */
  private async resolveMentions(text: string): Promise<string> {
    const ids = [...text.matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1]!)
    let out = text
    for (const id of [...new Set(ids)]) {
      const name = await this.userName(id)
      out = out.replaceAll(`<@${id}>`, `@${name}`)
    }
    return out
  }

  async poll(): Promise<void> {
    if (this.searchAvailable) {
      await this.pollViaSearch()
      return
    }
    await this.pollViaHistory()
  }

  /**
   * Search-based poll: one search.messages query per cycle returns every new
   * message workspace-wide. The cursor is the newest ts we've ingested
   * (workspace-level, key `slack-search:<teamId>`).
   */
  private async pollViaSearch(): Promise<void> {
    const key = `slack-search:${this.teamId}`
    const cursor = await this.cursors.get(key)

    // Bootstrap: watch from "now", don't backfill the archive.
    if (cursor === null) {
      await this.cursors.set(key, `${Math.floor(Date.now() / 1000)}.000000`)
      return
    }

    // search `after:` is date-granular, so over-fetch from the cursor's day
    // and filter client-side by exact ts. sort=timestamp asc would be ideal
    // but Slack only sorts desc reliably — fetch desc, stop paging once a
    // page's oldest match is older than the cursor.
    const afterDate = new Date(Number(cursor.split('.')[0]) * 1000 - 86_400_000)
      .toISOString()
      .slice(0, 10)

    const fresh: SearchMatch[] = []
    let page = 1
    while (page <= SEARCH_MAX_PAGES) {
      let matches: SearchMatch[]
      let pages = 1
      try {
        const res = await this.web.search.messages({
          query: `after:${afterDate}`,
          sort: 'timestamp',
          sort_dir: 'desc',
          count: 100,
          page,
        })
        const m = res.messages as
          | { matches?: SearchMatch[]; paging?: { pages?: number } }
          | undefined
        matches = m?.matches ?? []
        pages = m?.paging?.pages ?? 1
      } catch (err) {
        const retryAfter = retryAfterFromError(err)
        if (retryAfter !== null) {
          console.warn(`[slack] search rate-limited (${this.teamName}); backing off ${retryAfter}s`)
          return // cursor untouched; retry next cycle
        }
        this.noteAuthFailure(err)
        console.error(`[slack] search failed (${this.teamName}):`, err)
        return
      }

      let sawOlder = false
      for (const match of matches) {
        if (!match.ts) continue
        if (compareSlackTs(match.ts, cursor) <= 0) {
          sawOlder = true
          continue
        }
        fresh.push(match)
      }
      if (sawOlder || page >= pages) break
      page++
      await this.pace()
    }

    if (fresh.length === 0) return

    // Oldest-first so cursor advances correctly even if a capture fails midway.
    fresh.sort((a, b) => compareSlackTs(a.ts!, b.ts!))

    let newest = cursor
    for (const match of fresh) {
      const item = await this.matchToCapturedItem(match)
      if (item) {
        try {
          await this.sink(item)
        } catch (err) {
          console.error(`[slack] capture failed (${this.teamName}):`, err)
        }
      }
      if (compareSlackTs(match.ts!, newest) > 0) {
        newest = match.ts!
        await this.cursors.set(key, newest)
      }
    }
    console.log(`[slack] ${this.teamName}: ${fresh.length} new message(s) via search`)
  }

  /**
   * Fallback for tokens without search scopes: per-conversation history
   * round-robin under the 1/min Tier-1 budget. Slow (one conversation per
   * cycle) — fine only for small workspaces.
   */
  private async pollViaHistory(): Promise<void> {
    const conversations = await this.listConversations()
    if (conversations.length === 0) return

    // Round-robin: start where we left off so a busy early channel can't
    // starve the rest under a 1/min history ceiling.
    const n = conversations.length
    const start = this.rrOffset % n
    const ordered = [...conversations.slice(start), ...conversations.slice(0, start)]
    this.rrOffset = (start + 1) % n

    for (const conv of ordered) {
      const key = `slack:${this.teamId}:${conv.id}`
      const cursor = await this.cursors.get(key)

      // Bootstrap: first time we see this conversation, mark "watch from now"
      // without backfilling history into the inbox. Uses conversations.info
      // (Tier 3, not the scarce history budget) to read the latest ts.
      if (cursor === null) {
        const latest = await this.latestTsViaInfo(conv.id)
        if (latest) await this.cursors.set(key, latest)
        continue
      }

      // Spend one history call to pull anything since the cursor. If the
      // budget is exhausted (or we're in a 429 penalty window), stop the whole
      // cycle: leave cursors untouched so nothing is lost, resume next cycle.
      if (!this.historyBudget.canSpend()) break
      this.historyBudget.spend()

      let messages: SlackMessage[]
      try {
        messages = await this.fetchSince(conv.id, cursor)
      } catch (err) {
        const retryAfter = retryAfterFromError(err)
        if (retryAfter !== null) {
          this.historyBudget.penalize(retryAfter)
          console.warn(
            `[slack] history rate-limited (${this.teamName}); backing off ${retryAfter}s`
          )
          break // stop this cycle; cursor untouched
        }
        console.error(`[slack] fetchSince failed (${this.teamName} ${conv.id}):`, err)
        continue
      }

      let newestTs = cursor
      for (const msg of messages) {
        if (msg.ts > newestTs) newestTs = msg.ts
        const item = await this.toCapturedItem(conv, msg)
        if (!item) continue
        try {
          await this.sink(item)
        } catch (err) {
          console.error(`[slack] capture failed (${this.teamName} ${conv.id}):`, err)
        }
      }
      await this.cursors.set(key, newestTs)
    }
  }

  private async listConversations(): Promise<SlackConversation[]> {
    const out: SlackConversation[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const res = await this.web.users.conversations({
        types: 'public_channel,private_channel,im,mpim',
        exclude_archived: true,
        limit: 200,
        cursor,
      })
      for (const c of res.channels ?? []) out.push(c as SlackConversation)
      cursor = res.response_metadata?.next_cursor || undefined
      pages++
      if (cursor) await this.pace()
    } while (cursor && pages < 10)
    return out
  }

  /**
   * Latest message ts via conversations.info (Tier 3), used only at bootstrap
   * to set the initial cursor without spending the scarce history budget.
   * The `latest` field is present in the live response but not typed by
   * @slack/web-api, hence the cast.
   */
  private async latestTsViaInfo(channel: string): Promise<string | null> {
    try {
      const res = await this.web.conversations.info({ channel })
      const ch = res.channel as { latest?: { ts?: string } } | undefined
      await this.pace()
      return ch?.latest?.ts ?? null
    } catch (err) {
      // Bootstrap is best-effort; a failure just means we retry next cycle.
      console.warn(`[slack] info failed (${this.teamName} ${channel}):`, (err as Error).message)
      return null
    }
  }

  /** Max 15 messages/call on the Tier-1 limit; we request 15. */
  private async fetchSince(channel: string, oldest: string): Promise<SlackMessage[]> {
    const res = await this.web.conversations.history({
      channel,
      oldest,
      inclusive: false,
      limit: 15,
    })
    await this.pace()
    return ((res.messages ?? []) as SlackMessage[])
      .slice()
      .sort((a, b) => (a.ts < b.ts ? -1 : 1))
  }

  /**
   * Build a CapturedItem straight from a search match — no history call.
   * Search matches lack subtype/bot_id; bot posts are filtered by missing
   * `user` (search returns bot messages with username but no user id).
   */
  private async matchToCapturedItem(match: SearchMatch): Promise<CapturedItem | null> {
    if (!match.ts || !match.channel?.id) return null
    if (!match.user) return null
    const fromSelf = match.user === this.selfUserId
    if (fromSelf && !this.captureOutgoing) return null
    const rawText = match.text?.trim()
    if (!rawText) return null

    const ch = match.channel
    const isDm = !!ch.is_im || !!ch.is_mpim
    const mentionsSelf = !fromSelf && rawText.includes(`<@${this.selfUserId}>`)
    const authorName = match.username || (await this.userName(match.user))
    const text = await this.resolveMentions(rawText)

    return {
      text,
      sourceChannel: isDm ? 'slack_dm' : 'slack_channel',
      type: 'text',
      timestamp: slackTsToIso(match.ts),
      sourceMeta: {
        workspace: this.teamName,
        teamId: this.teamId,
        channelId: ch.id,
        channelName: ch.name,
        userId: match.user,
        authorName,
        // Identity signals for the Proposer. fromSelf=true → the USER wrote
        // this (outgoing): completion evidence for open items or a
        // first-person commitment. fromSelf=false + mentionsSelf=true → the
        // user is being addressed/asked — a request FOR the user.
        fromSelf,
        mentionsSelf,
        selfName: this.selfName,
        ts: match.ts,
        isDm,
        // For an outgoing DM, search's channel.name is the DM counterparty's
        // username — the closest thing to a recipient without an extra
        // conversations.info round-trip per message.
        ...(fromSelf && isDm && ch.name ? { recipientName: ch.name } : {}),
      },
    }
  }

  private async toCapturedItem(
    conv: SlackConversation,
    msg: SlackMessage
  ): Promise<CapturedItem | null> {
    // Skip system messages (joins, topic changes, etc.) and any bot output.
    if (msg.subtype) return null
    if (msg.bot_id) return null
    const fromSelf = !!msg.user && msg.user === this.selfUserId
    if (fromSelf && !this.captureOutgoing) return null
    const rawText = msg.text?.trim()
    if (!rawText) return null

    const isDm = !!conv.is_im || !!conv.is_mpim
    const mentionsSelf = !fromSelf && rawText.includes(`<@${this.selfUserId}>`)
    const authorName = await this.userName(msg.user)
    const text = await this.resolveMentions(rawText)

    return {
      text,
      sourceChannel: isDm ? 'slack_dm' : 'slack_channel',
      type: 'text',
      timestamp: slackTsToIso(msg.ts),
      sourceMeta: {
        workspace: this.teamName,
        teamId: this.teamId,
        channelId: conv.id,
        channelName: conv.name,
        userId: msg.user,
        authorName,
        // Identity signals for the Proposer. fromSelf=true → the USER wrote
        // this (outgoing): completion evidence for open items or a
        // first-person commitment. fromSelf=false + mentionsSelf=true → the
        // user is being addressed/asked — a request FOR the user.
        fromSelf,
        mentionsSelf,
        selfName: this.selfName,
        ts: msg.ts,
        isDm,
        // For an outgoing DM the conversation peer IS the recipient.
        ...(fromSelf && !!conv.is_im && conv.user
          ? { recipientName: await this.userName(conv.user) }
          : {}),
      },
    }
  }

  // ── For the inbox agents ───────────────────────────────────────────────

  /** Slack's answer as one of our errors, so the routes can say what to do next. */
  private agentError(err: unknown): Error {
    const code = slackErrorCode(err)
    if (DEAD_SESSION.has(code)) {
      this.dead = true
      return new SlackSessionError(
        `Сессия Slack в «${this.teamName}» больше не действует (${code}). Пользователю нужно открыть этот Slack в Chrome — расширение передаст новую сессию.`
      )
    }
    if (NO_TARGET.has(code)) return new SlackTargetNotFoundError(`Slack «${this.teamName}»: ${code}`)
    if (code === 'missing_scope') {
      const needed = (err as { data?: { needed?: string } })?.data?.needed
      return new SlackSendDisabledError(`Slack «${this.teamName}»: у приложения нет права ${needed || 'на это действие'}`)
    }
    const retryAfter = retryAfterFromError(err)
    if (retryAfter !== null) return new Error(`Slack ограничил частоту запросов, повтори через ${retryAfter} с`)
    return new Error(code || (err as Error).message || String(err))
  }

  /**
   * Fill the name cache in bulk (users.list, up to 1000 people) so a list of
   * DMs does not cost one request per person. Best-effort, at most hourly.
   */
  private async primeNames(): Promise<void> {
    if (Date.now() - this.namesPrimedAt < 60 * 60 * 1000) return
    this.namesPrimedAt = Date.now()
    try {
      let cursor: string | undefined
      let pages = 0
      do {
        const res = await this.web.users.list({ limit: 200, cursor })
        for (const m of (res.members ?? []) as Array<{ id?: string; real_name?: string; name?: string; deleted?: boolean }>) {
          if (m.id && !m.deleted) this.nameCache.set(m.id, m.real_name || m.name || m.id)
        }
        cursor = res.response_metadata?.next_cursor || undefined
        pages++
      } while (cursor && pages < 5)
    } catch (err) {
      console.warn(`[slack] users.list failed (${this.teamName}): ${slackErrorCode(err) || (err as Error).message}`)
    }
  }

  private async describe(conv: SlackConversation, resolvePeer: boolean): Promise<SlackConversationInfo> {
    const kind: SlackConversationInfo['kind'] = conv.is_im ? 'dm' : conv.is_mpim ? 'group_dm' : conv.is_private || conv.is_group ? 'private' : 'channel'
    const peerId = conv.is_im ? (conv.user ?? null) : null
    const name =
      kind === 'dm'
        ? resolvePeer
          ? await this.userName(peerId ?? undefined)
          : (this.nameCache.get(peerId ?? '') ?? peerId ?? '')
        : (conv.name ?? '')
    return { teamId: this.teamId, teamName: this.teamName, id: conv.id, kind, name: name || conv.id, peerId }
  }

  /**
   * The DM with a person. An existing one is found in the user's own list,
   * which every token can read; one that never existed has to be opened, and
   * an OAuth token needs im:write for that.
   */
  private async dmWith(userId: string): Promise<string> {
    if (!this.conversationsCache || Date.now() - this.conversationsCache.at > 10 * 60 * 1000) {
      this.conversationsCache = { at: Date.now(), items: await this.listConversations() }
    }
    const existing = this.conversationsCache.items.find((c) => c.is_im && c.user === userId)
    if (existing) return existing.id
    try {
      const opened = await this.web.conversations.open({ users: userId })
      const id = (opened.channel as { id?: string } | undefined)?.id
      if (id) return id
    } catch (err) {
      if (slackErrorCode(err) !== 'missing_scope') throw err
    }
    throw new SlackTargetNotFoundError(`Slack «${this.teamName}»: личного чата с ${userId} ещё нет, а открыть новый приложение не может`)
  }

  /** `ref` is a conversation id, or a user id for the DM with that person. */
  async conversationInfo(ref: string): Promise<SlackConversationInfo> {
    try {
      let id = ref
      if (USER_ID.test(ref)) id = await this.dmWith(ref)
      const res = await this.web.conversations.info({ channel: id })
      return await this.describe(res.channel as SlackConversation, true)
    } catch (err) {
      throw err instanceof SlackTargetNotFoundError ? err : this.agentError(err)
    }
  }

  /** The user's conversations whose name (or DM partner's name) contains `query`. */
  async findConversations(query: string, limit: number): Promise<SlackConversationInfo[]> {
    try {
      if (!this.conversationsCache || Date.now() - this.conversationsCache.at > 10 * 60 * 1000) {
        this.conversationsCache = { at: Date.now(), items: await this.listConversations() }
      }
      await this.primeNames()
    } catch (err) {
      throw this.agentError(err)
    }
    const q = query.trim().toLowerCase().replace(/^[#@]/, '')
    const out: SlackConversationInfo[] = []
    for (const conv of this.conversationsCache.items) {
      const info = await this.describe(conv, false)
      if (q && !info.name.toLowerCase().includes(q) && info.id.toLowerCase() !== q) continue
      out.push(info)
      if (out.length >= limit) break
    }
    return out
  }

  private async toMessageInfo(msg: SlackMessage & { thread_ts?: string; username?: string }): Promise<SlackMessageInfo> {
    return {
      ts: msg.ts,
      date: slackTsToIso(msg.ts),
      from: msg.user ? await this.userName(msg.user) : (msg.username ?? 'bot'),
      fromId: msg.user ?? null,
      outgoing: !!msg.user && msg.user === this.selfUserId,
      text: await this.resolveMentions(msg.text ?? ''),
      threadTs: msg.thread_ts ?? null,
    }
  }

  /** Latest messages of a conversation, or of one thread in it; newest first. */
  async history(channel: string, limit: number, thread?: string): Promise<SlackMessageInfo[]> {
    try {
      const res = thread
        ? await this.web.conversations.replies({ channel, ts: thread, limit })
        : await this.web.conversations.history({ channel, limit })
      const messages = ((res.messages ?? []) as Array<SlackMessage & { thread_ts?: string; username?: string }>)
        .filter((m) => !m.subtype || m.subtype === 'thread_broadcast' || m.subtype === 'bot_message')
        .sort((a, b) => compareSlackTs(b.ts, a.ts))
        .slice(0, limit)
      const out: SlackMessageInfo[] = []
      for (const m of messages) out.push(await this.toMessageInfo(m))
      return out
    } catch (err) {
      throw this.agentError(err)
    }
  }

  /** Post plain text as the user, optionally into a thread. */
  async send(channel: string, text: string, threadTs?: string): Promise<SlackMessageInfo> {
    let ts: string
    try {
      const res = await this.web.chat.postMessage({ channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) })
      ts = (res.ts as string | undefined) ?? ''
      if (!ts) throw new Error('Slack не вернул идентификатор сообщения')
    } catch (err) {
      throw this.agentError(err)
    }
    let permalink: string | null = null
    try {
      permalink = ((await this.web.chat.getPermalink({ channel, message_ts: ts })).permalink as string | undefined) ?? null
    } catch {
      // The message is out; a missing link is not a failure.
    }
    return {
      ts,
      date: slackTsToIso(ts),
      from: this.selfName,
      fromId: this.selfUserId,
      outgoing: true,
      text,
      threadTs: threadTs ?? null,
      permalink,
    }
  }

  private pace(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.pacingMs))
  }
}

function slackTsToIso(ts: string): string {
  const [seconds, micro] = ts.split('.')
  const ms = Number(seconds) * 1000 + Math.floor(Number(micro ?? '0') / 1000)
  return new Date(ms).toISOString()
}

/** Numeric compare of Slack ts strings ("1781131391.484159"). */
function compareSlackTs(a: string, b: string): number {
  const na = Number(a)
  const nb = Number(b)
  return na < nb ? -1 : na > nb ? 1 : 0
}

/** YYYY-MM-DD for `after:` search qualifiers, N days back from now. */
function dateNDaysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
}
