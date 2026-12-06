/**
 * HTTP endpoint for desktop capture agent (and other external clients).
 * Receives normalized capture items and routes them through the standard sink.
 *
 * Also exposes the Proposals REST surface used by the Mindwtr UI:
 *   GET    /v1/proposals                  — list pending (filters: type, sourceAgent, targetTaskId, limit)
 *   GET    /v1/proposals/:id              — full detail incl. versions, messages, audit
 *   POST   /v1/proposals/:id/approve      — apply → mark approved (or stale on drift)
 *   POST   /v1/proposals/:id/reject       — mark rejected (optional body { reason })
 *   POST   /v1/proposals/:id/comments     — append comment + run Reviser
 *   POST   /v1/proposals/task-changes     — webhook from Mindwtr cloud (edit/delete events)
 */

import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Hono } from 'hono'
import { bearerAuth } from 'hono/bearer-auth'
import { cors } from 'hono/cors'
import type { CaptureFn } from '../capture/sink'
import type { CapturedItem } from '../capture/normalizer'
import type { ContextStore } from '../context-store/store'
import type { CaptureRecord } from '../context-store/types'
import type { ProposalStore } from '../proposal-store/store'
import type { ProposalApplier } from '../proposal-store/apply'
import type { CommentHandler } from '../proposal-store/comment-handler'
import type {
  TaskChangeProcessor,
  TaskChangeEvent,
  TaskFieldsSnapshot,
} from '../proposal-store/task-change-processor'
import type { ProposalRecord, ProposalType } from '../proposal-store/types'
import type { CardVerdict } from '../proposal-store/done-audit'
import type { MuteRule, MuteRuleStore } from '../proposal-store/mute-rules'
import type {
  CreatePayload,
  FieldDiff,
  MindwtrTaskBlueprint,
  ModifyPayload,
} from '../proposal-store/payloads'
import type { PersonsProvider } from '../wiki/persons-reader'
import type { GlossaryStore } from '../wiki/glossary-store'
import type { GlossaryKind } from '../wiki/glossary-reader'
import type { OnboardingExtractor } from '../memory/onboarding-extractor'
import type { MindwtrClient } from '../api/mindwtr-client'
import { getThreadRegistry } from '../threads/registry'
import { mountAgentRunsRoutes, type AgentRunsHttpDeps } from '../agent-runs/routes'
import { bearerOf, mountWebAuthRoutes, sameSecret, type ForwardOptions, type WebAuthDeps } from '../web-auth/routes'
import type { RecordingSessionStore } from '../recording/store'
import type { HealthReport } from '../status/health'
import type { FocusContextAssembler, MemoryStore, HybridRetriever, IngestService } from '../memory'
import type { ChatScope } from '../memory/chat-scope'
import type { CircleBuilder } from '../memory/circle-builder'
import type { ProceduralStore, AppliesTo } from '../memory/procedural'

const MAX_TEXT_LENGTH = 10_000

interface CapturePayload {
  text: string
  sourceChannel?: CapturedItem['sourceChannel']
  type?: CapturedItem['type']
  timestamp?: string
  sourceMeta?: Record<string, unknown>
  extraTags?: string[]
}

export interface ProposalsHttpDeps {
  store: ProposalStore
  applier: ProposalApplier
  commentHandler: CommentHandler
  taskChangeProcessor: TaskChangeProcessor
  /**
   * Optional hook fired when the cloud webhook reports a task created
   * outside ai-service (manual quick-add, sync from another device, etc.).
   * Used by index.ts to spin up the Enricher pipeline so the user sees an
   * AI suggestion on the manually-added card. Fire-and-forget; the webhook
   * handler returns immediately.
   */
  onTaskCreated?: (taskId: string, fields: TaskFieldsSnapshot) => void
  /**
   * Optional: notify Telegram when an @ai-agent task transitions into
   * ai-stage:review (OpenClaw finished) or ai-stage:error (it failed).
   * Called from the task-changes webhook on every edit; dedup is the
   * notifier's problem.
   */
  onTaskEdited?: (taskId: string, fields: TaskFieldsSnapshot) => void | Promise<void>
  /**
   * Optional (FR89): on approve/reject, push a reliability signal to the
   * procedural memory for whatever playbook chunks the Proposer cited.
   * positive = AI was useful (approved / already-done), negative = AI was
   * wrong (plain reject). not-applicable is skipped (neither chunk's
   * fault). Phase 1b.1 only accumulates the score; retrieval is unchanged.
   */
  proceduralFeedback?: {
    applyResolutionFeedback(
      proposalId: string,
      signal: 'positive' | 'negative'
    ): number
  }
  /**
   * Optional on-demand "which pending suggestions look already done" sweep
   * (DoneSweeper). POST /v1/proposals/audit-done starts it, GET polls
   * progress. Absent when the LLM client is not configured.
   */
  doneAudit?: {
    start(): { started: boolean; total: number }
    status(): unknown
  }
  /**
   * Optional per-card "did I already do this?" judge behind
   * POST /v1/proposals/:id/check-done. Same core as doneAudit but for one
   * card, synchronous response, with an optional user hint. Absent when the
   * LLM client is not configured.
   */
  doneJudge?: (proposal: ProposalRecord, hint?: string) => Promise<CardVerdict | null>
  /**
   * Optional "не предлагай такое" rules. Reject with { mute: true } creates a
   * rule from the card; GET/DELETE /v1/proposals/mute-rules manage them. The
   * commitment pipeline consults the same store before writing new proposals.
   */
  muteRules?: MuteRuleStore
}

export interface MemoryHttpDeps {
  store: MemoryStore
  retriever: HybridRetriever
  focusContext: FocusContextAssembler
  /** Live ingest service — exposed via POST /v1/memory/ingest for ad-hoc testing. */
  ingest: IngestService | null
}

export interface ProceduralHttpDeps {
  store: ProceduralStore
  /** Optional — enables hand-written-rule CRUD under shared-memory/user/. */
  userCrud?: {
    /** Absolute path to shared-memory root (the dir that contains user/). */
    sharedMemoryDir: string
    /** Force a sync re-scan after a file mutation. */
    scanNow: () => Promise<void>
  }
}

export interface OnboardingHttpDeps {
  /** Used to pull the user's existing tasks (inbox + active) to scan. */
  mindwtr: MindwtrClient
  /** Collects glossary candidates from those tasks (no writes). */
  extractor: OnboardingExtractor
  /** Write side: candidate upsert + confirm/reject. */
  glossary: GlossaryStore
}

export interface HttpServerConfig {
  port: number
  authToken: string
  capture: CaptureFn
  contextStore: ContextStore | null
  proposals: ProposalsHttpDeps | null
  /** Optional persons registry — when set, exposes GET /v1/persons for UI autocomplete. */
  persons: PersonsProvider | null
  /** Optional onboarding/glossary deps — when set, exposes /v1/onboarding/* and
   *  /v1/glossary/* for the cold-start seeding wizard. */
  onboarding?: OnboardingHttpDeps | null
  /** Optional memory module deps — when set, exposes GET /v1/memory/* routes. */
  memory?: MemoryHttpDeps | null
  /** Which Telegram groups are the user's own; when set, /v1/context/search leaves the rest out by default. */
  chatScope?: ChatScope | null
  /** Builds the circle from the user's conversations; when set, exposes /v1/circle-build. */
  circleBuilder?: CircleBuilder | null
  /** Optional procedural memory — when set, exposes GET/POST /v1/procedural/* (FR88 review API). */
  procedural?: ProceduralHttpDeps | null
  /** Optional recording-session store — exposes /v1/recordings/* (Phase 2). */
  recordings?: {
    store: RecordingSessionStore
    /** Optional: fired (fire-and-forget) after stop so distillation begins immediately. */
    onStopped?: (sessionId: string) => void
  } | null
  /** Allowed origins for CORS. Default ['http://localhost:5173']. */
  corsOrigins?: string[]
  /** Optional real component checks; when unset /health returns static ok. */
  healthMonitor?: { check(): Promise<HealthReport> } | null
  /**
   * Optional Slack session-credential receiver — when set, exposes
   * POST /v1/slack/session for the browser extension to push xoxc+d tokens.
   */
  slackSession?: {
    upsert(token: string, cookie: string): Promise<{ teamId: string; teamName: string }>
  } | null
  /** Optional control-plane config (Phase 3 capture pause). When set, exposes
   *  GET/POST /v1/agent-config and feeds capturePaused into the dashboard. */
  agentConfig?: {
    get(): { capturePaused: boolean; updatedAt: string | null }
    setCapturePaused(paused: boolean): { capturePaused: boolean; updatedAt: string | null }
  } | null
  /** Optional proposal backfill (outage recovery) — when set, exposes
   *  POST/GET /v1/backfill/proposals to re-run stored captures that never
   *  got a proposal through the commitment batcher. */
  backfill?: {
    listUnproposed(fromIso: string, toIso: string): CaptureRecord[]
    enqueue(record: CaptureRecord): void
    pending(): number
  } | null
  /** Optional agent runs (full agent per inbox item) — exposes /v1/agent-runs/*
   *  for the Inbox UI and for the host runner (apps/agent-runner). */
  agentRuns?: AgentRunsHttpDeps | null
  /**
   * Gateway mode: serve /health and the agent-runs routes here and pass every
   * other request to the full service at this address (see gateway.ts).
   */
  proxyTo?: string
  /**
   * Optional sign-in for the web app (see web-auth/routes.ts). When set, a
   * session token is accepted on /v1/* next to `authToken`, and /auth/* and
   * /cloud/* are served here.
   */
  webAuth?: WebAuthDeps | null
}

export function createHttpServer(config: HttpServerConfig) {
  const app = new Hono()

  // Liveness of this process alone; /health below also reports what it depends on.
  app.get('/healthz', (c) => c.json({ ok: true }))

  app.get('/health', async (c) => {
    if (!config.healthMonitor) return c.json({ ok: true })
    const report = await config.healthMonitor.check()
    return c.json(report, report.ok ? 200 : 503)
  })

  // CORS must precede bearerAuth: browser preflight OPTIONS arrives without
  // an Authorization header and would otherwise be rejected with 401.
  const corsOrigins = config.corsOrigins ?? ['http://localhost:5173']
  app.use(
    '/v1/*',
    cors({
      // Allow the configured web origins, plus any chrome-extension:// origin
      // (the Slack token-pusher extension's id isn't known ahead of time; the
      // bearer token is the real guard).
      origin: (origin) => {
        if (!origin) return corsOrigins[0] ?? null
        if (corsOrigins.includes(origin)) return origin
        if (origin.startsWith('chrome-extension://')) return origin
        return null
      },
      allowHeaders: ['Authorization', 'Content-Type'],
      allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      maxAge: 86400,
    })
  )

  // Requests let in by a web session rather than by the service token. The
  // full service knows only the token, so these are passed on with it.
  const viaSession = new WeakSet<Request>()
  const webAuth = config.webAuth ?? null
  if (webAuth) {
    mountWebAuthRoutes(app, webAuth, { corsOrigins, forward })
    app.use('/v1/*', async (c, next) => {
      const token = bearerOf(c.req.raw)
      if (token && sameSecret(token, config.authToken)) return next()
      if (token && webAuth.sessions.verify(token)) {
        viaSession.add(c.req.raw)
        return next()
      }
      return c.json({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' })
    })
  } else {
    app.use('/v1/*', bearerAuth({ token: config.authToken }))
  }

  if (config.proxyTo) {
    if (config.agentRuns) mountAgentRunsRoutes(app, config.agentRuns)
    app.all('*', (c) =>
      forward(c.req.raw, config.proxyTo!, viaSession.has(c.req.raw) ? { authorization: `Bearer ${config.authToken}` } : undefined)
    )
    return finish()
  }

  // Control Center dashboard aggregator (Phase 2). One read-only call that
  // bundles health + memory + procedural + recording + per-source arrivals so
  // the web view doesn't fan out. Registered AFTER cors + bearerAuth so it
  // inherits both. Every section is null-safe; a missing dep yields null.
  app.get('/v1/status/dashboard', async (c) => {
    const health = config.healthMonitor ? await config.healthMonitor.check() : null

    const mem = config.memory?.store ?? null
    const startOfDay = new Date()
    startOfDay.setUTCHours(0, 0, 0, 0)
    const memory = mem
      ? {
          events: mem.countEvents(),
          facts: mem.countFacts(),
          activeFacts: mem.allActiveFacts(1000).length,
          eventsToday: mem.countEventsSince(startOfDay.toISOString()),
          latestEventAt: mem.latestEventIngestedAt(),
        }
      : null

    let procedural: { total: number; visible: number } | null = null
    if (config.procedural?.store) {
      const all = config.procedural.store.listChunks({ limit: 500 })
      let visible = 0
      for (const r of all.items) if (r.appliesTo === 'universal' || r.appliesTo === 'mindwtr-only') visible++
      procedural = { total: all.total, visible }
    }

    const active = config.recordings?.store.getActive() ?? null
    const recording = { active: Boolean(active), taskTitle: active?.taskTitle ?? null }

    // per-source arrivals in the last 10 minutes → drives the honest flow.
    let sources: Record<string, { recent: number; lastAt: string | null }> | null = null
    if (mem) {
      const since = new Date(Date.now() - 10 * 60 * 1000).toISOString()
      const rows = mem.recentCountsBySource(since)
      const bucket = (s: string): 'screen' | 'audio' | 'chat' | 'telegram' | 'notes' | null => {
        if (s === 'screen') return 'screen'
        if (s === 'audio') return 'audio'
        if (s.startsWith('slack')) return 'chat'
        if (s.startsWith('telegram')) return 'telegram'
        if (s.startsWith('notion')) return 'notes'
        return null
      }
      const agg: Record<string, { recent: number; lastAt: string | null }> = {
        screen: { recent: 0, lastAt: null }, audio: { recent: 0, lastAt: null },
        chat: { recent: 0, lastAt: null }, telegram: { recent: 0, lastAt: null },
        notes: { recent: 0, lastAt: null },
      }
      for (const r of rows) {
        const b = bucket(r.source); if (!b) continue
        agg[b].recent += r.count
        if (!agg[b].lastAt || r.lastAt > agg[b].lastAt!) agg[b].lastAt = r.lastAt
      }
      // quiet sources: fall back to the all-time last arrival so the UI can
      // show "3 ч назад" instead of the misleading "нет данных"
      for (const r of mem.lastIngestedBySource()) {
        const b = bucket(r.source); if (!b) continue
        if (!agg[b].lastAt || r.lastAt > agg[b].lastAt!) agg[b].lastAt = r.lastAt
      }
      sources = agg
    }

    return c.json({
      ok: health?.ok ?? true,
      components: health?.components ?? null,
      capturePaused: config.agentConfig?.get().capturePaused ?? false,
      memory,
      procedural,
      recording,
      sources,
      checkedAt: new Date().toISOString(),
    })
  })

  // Source pulse — how many events PER bucket arrived since the client's
  // cursor (?since=ISO). The Control Center polls this fast (~3s) and emits
  // one particle per real arrival, so the flow is literal, not rate-scaled.
  // First call (no since) returns zeros + a fresh cursor to start from.
  app.get('/v1/status/source-pulse', (c) => {
    const now = new Date().toISOString()
    const since = c.req.query('since')
    const buckets: Record<'screen' | 'audio' | 'chat' | 'telegram' | 'notes', number> = {
      screen: 0, audio: 0, chat: 0, telegram: 0, notes: 0,
    }
    const mem = config.memory?.store ?? null
    if (mem && since) {
      for (const r of mem.recentCountsBySource(since)) {
        const s = r.source
        if (s === 'screen') buckets.screen += r.count
        else if (s === 'audio') buckets.audio += r.count
        else if (s.startsWith('slack')) buckets.chat += r.count
        else if (s.startsWith('telegram')) buckets.telegram += r.count
        else if (s.startsWith('notion')) buckets.notes += r.count
      }
    }
    return c.json({ now, sources: buckets })
  })

  // Control-plane: capture pause switch (Phase 3). capture-agent polls GET;
  // the Control Center toggles via POST { capturePaused }.
  if (config.agentConfig) {
    const ac = config.agentConfig
    app.get('/v1/agent-config', (c) => c.json(ac.get()))
    app.post('/v1/agent-config', async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { capturePaused?: unknown }
      if (typeof body.capturePaused !== 'boolean') {
        return c.json({ error: 'capturePaused (boolean) required' }, 400)
      }
      return c.json(ac.setCapturePaused(body.capturePaused))
    })
  }

  if (config.agentRuns) mountAgentRunsRoutes(app, config.agentRuns)

  app.post('/v1/capture', async (c) => {
    let payload: CapturePayload
    try {
      payload = await c.req.json<CapturePayload>()
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400)
    }

    const text = payload.text?.trim()
    if (!text) {
      return c.json({ error: 'text is required' }, 400)
    }
    if (text.length > MAX_TEXT_LENGTH) {
      return c.json({ error: `text exceeds ${MAX_TEXT_LENGTH} chars` }, 400)
    }

    const item: CapturedItem = {
      text,
      sourceChannel: payload.sourceChannel ?? 'screen_capture',
      type: payload.type ?? 'text',
      timestamp: payload.timestamp ?? new Date().toISOString(),
      sourceMeta: payload.sourceMeta,
    }

    try {
      await config.capture(item, { extraTags: payload.extraTags })
      return c.json({ ok: true })
    } catch (err) {
      console.error('[http] Capture failed:', err)
      return c.json({ error: 'Capture failed' }, 500)
    }
  })

  // Outage recovery: enqueue stored captures that never got a proposal into
  // the commitment batcher, which paces them like normal traffic. Idempotent:
  // re-invoking skips captures that gained a proposal since the last run
  // (not-actionable verdicts leave no trace and will be re-judged).
  // `from`/`to` bound when the capture was stored; `capturedSince` also leaves
  // out messages written before that moment — a source that came back after a
  // long silence stores months of old messages in one go, and those should not
  // come back as fresh cards.
  if (config.backfill) {
    const backfill = config.backfill
    app.post('/v1/backfill/proposals', async (c) => {
      let body: { from?: string; to?: string; capturedSince?: string; dryRun?: boolean; limit?: number }
      try {
        body = await c.req.json()
      } catch {
        return c.json({ error: 'Invalid JSON' }, 400)
      }
      const from = Date.parse(body.from ?? '')
      const to = Date.parse(body.to ?? '')
      if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
        return c.json({ error: 'from/to (ISO timestamps, from < to) required' }, 400)
      }
      let records = backfill.listUnproposed(
        new Date(from).toISOString(),
        new Date(to).toISOString()
      )
      if (body.capturedSince !== undefined) {
        const since = Date.parse(body.capturedSince)
        if (!Number.isFinite(since)) return c.json({ error: 'capturedSince must be an ISO timestamp' }, 400)
        records = records.filter((r) => Date.parse(r.capturedAt) >= since)
      }
      if (body.limit && body.limit > 0) records = records.slice(0, body.limit)
      if (!body.dryRun) {
        for (const record of records) backfill.enqueue(record)
        console.log(`[backfill] queued ${records.length} unproposed captures (${body.from} → ${body.to})`)
      }
      return c.json({
        matched: records.length,
        queued: body.dryRun ? 0 : records.length,
        pending: backfill.pending(),
        byChannel: records.reduce<Record<string, number>>((acc, r) => {
          acc[r.sourceChannel] = (acc[r.sourceChannel] ?? 0) + 1
          return acc
        }, {}),
      })
    })
    app.get('/v1/backfill/proposals', (c) => c.json({ pending: backfill.pending() }))
  }

  // The circle builder: reads the user's conversations and drafts who is who.
  // A run takes minutes to an hour, so POST starts it and GET reports on it.
  app.get('/v1/circle-build', (c) => {
    if (!config.circleBuilder) return c.json({ error: 'circle builder is not configured' }, 503)
    return c.json({ status: config.circleBuilder.status() })
  })
  app.post('/v1/circle-build', async (c) => {
    const builder = config.circleBuilder
    if (!builder) return c.json({ error: 'circle builder is not configured' }, 503)
    if (builder.status().state === 'running') return c.json({ status: builder.status(), started: false })
    const body = ((await c.req.json().catch(() => ({}))) ?? {}) as { limit?: unknown; only?: unknown; force?: unknown }
    void builder.start({
      limit: Number.isInteger(body.limit) && (body.limit as number) > 0 ? (body.limit as number) : undefined,
      only: Array.isArray(body.only) ? body.only.filter((s): s is string => typeof s === 'string') : undefined,
      force: body.force === true,
    })
    return c.json({ status: builder.status(), started: true })
  })

  app.get('/v1/context/search', async (c) => {
    if (!config.contextStore) {
      return c.json({ error: 'Context Store not configured' }, 503)
    }
    const query = c.req.query('q')
    if (!query) return c.json({ error: 'q is required' }, 400)
    const topK = Number(c.req.query('topK') ?? 10)
    // By default only the user's own conversations: Telegram groups they just
    // read (marketplaces, job boards) are searched with scope=all.
    const scope = c.req.query('scope') === 'all' || !config.chatScope ? 'all' : 'own'

    try {
      let hits = await config.contextStore.retrieve(query, { topK: scope === 'own' ? topK * 5 : topK })
      if (scope === 'own') {
        const own = new Set(await config.chatScope!.ownChatIds())
        hits = hits
          .filter((h) => h.capture.sourceChannel !== 'telegram_group' || own.has(Number((h.capture.sourceMeta as { chatId?: unknown } | null)?.chatId)))
          .slice(0, topK)
      }
      return c.json({
        query,
        topK,
        scope,
        size: config.contextStore.size(),
        hits: hits.map((h) => ({
          id: h.capture.id,
          text: h.capture.text,
          sourceChannel: h.capture.sourceChannel,
          sourceMeta: h.capture.sourceMeta,
          capturedAt: h.capture.capturedAt,
          score: h.score,
          via: h.via,
        })),
      })
    } catch (err) {
      console.error('[http] context search failed:', err)
      return c.json({ error: 'Search failed' }, 500)
    }
  })

  if (config.proposals) {
    mountProposalRoutes(app, config.proposals)
  }

  if (config.persons) {
    mountPersonsRoutes(app, config.persons)
  }

  if (config.onboarding) {
    mountOnboardingRoutes(app, config.onboarding)
  }

  if (config.memory) {
    mountMemoryRoutes(app, config.memory)
  }

  if (config.procedural) {
    mountProceduralRoutes(app, config.procedural)
  }

  if (config.recordings) {
    mountRecordingRoutes(app, config.recordings)
  }

  if (config.slackSession) {
    const slackSession = config.slackSession
    // POST /v1/slack/session { token: 'xoxc-...', cookie: 'xoxd-...' }
    // Browser extension pushes a freshly-lifted session credential. We resolve
    // identity (auth.test) and register/refresh the workspace in the poller.
    app.post('/v1/slack/session', async (c) => {
      let body: { token?: unknown; cookie?: unknown }
      try {
        body = (await c.req.json()) as typeof body
      } catch {
        return c.json({ error: 'invalid JSON' }, 400)
      }
      const token = typeof body.token === 'string' ? body.token.trim() : ''
      const cookie = typeof body.cookie === 'string' ? body.cookie.trim() : ''
      if (!token.startsWith('xoxc-')) return c.json({ error: 'token must be xoxc-' }, 400)
      if (!cookie.startsWith('xoxd-')) return c.json({ error: 'cookie must be xoxd-' }, 400)
      try {
        const { teamId, teamName } = await slackSession.upsert(token, cookie)
        return c.json({ ok: true, teamId, teamName })
      } catch (err) {
        const e = err as { data?: { error?: string } }
        const reason = e?.data?.error ?? (err as Error).message
        // invalid_auth → the credential is dead; tell the extension so it can
        // surface "re-login" instead of silently retrying.
        const status = reason === 'invalid_auth' ? 401 : 502
        return c.json({ error: `slack auth failed: ${reason}` }, status)
      }
    })
  }

  return finish()

  function finish() {
    return {
      serve(): { stop: () => void } {
        const server = Bun.serve({
          port: config.port,
          fetch: app.fetch,
          // A forwarded request may wait on the full service for a while.
          ...(config.proxyTo ? { idleTimeout: 150 } : {}),
        })
        return {
          stop: () => server.stop(),
        }
      },
      handler: app.fetch,
    }
  }
}

const FORWARD_TIMEOUT_MS = 120_000
/** Headers that describe one hop, or that this server sets itself. */
const HOP_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding', 'host']

/** Pass a request to another service (the full service, the task cloud) and hand its answer back unchanged. */
export async function forward(request: Request, target: string, options: ForwardOptions = {}): Promise<Response> {
  const from = new URL(request.url)
  const headers = new Headers(request.headers)
  for (const name of HOP_HEADERS) if (!(options.keepBodyEncoding && name === 'content-encoding')) headers.delete(name)
  if (options.authorization) headers.set('authorization', options.authorization)
  const prefix = options.stripPrefix
  const path = prefix && from.pathname.startsWith(`${prefix}/`) ? from.pathname.slice(prefix.length) : from.pathname
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  try {
    const answer = await fetch(`${target.replace(/\/$/, '')}${path}${from.search}`, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    })
    const out = new Headers(answer.headers)
    for (const name of HOP_HEADERS) out.delete(name)
    // A HEAD answer has no body to measure: its length is the one thing the
    // caller asked for, so it is passed on as the target reported it.
    const length = answer.headers.get('content-length')
    if (request.method === 'HEAD' && length && !answer.headers.get('content-encoding')) out.set('content-length', length)
    // CORS is answered here; two sets of these headers confuse browsers.
    for (const name of [...out.keys()]) if (name.startsWith('access-control-')) out.delete(name)
    return new Response(answer.body, { status: answer.status, headers: out })
  } catch (err) {
    const timedOut = (err as Error).name === 'TimeoutError'
    return Response.json(
      { error: timedOut ? 'the service did not answer in time' : 'the service is not reachable', detail: (err as Error).message },
      { status: timedOut ? 504 : 502 }
    )
  }
}

function mountProposalRoutes(app: Hono, deps: ProposalsHttpDeps): void {
  // Static audit-done routes are registered BEFORE /v1/proposals/:id so the
  // param route can never shadow them, whatever router Hono picks.
  app.post('/v1/proposals/audit-done', (c) => {
    if (!deps.doneAudit) return c.json({ error: 'done-audit unavailable (LLM not configured)' }, 503)
    const result = deps.doneAudit.start()
    return c.json({ ok: true, ...result }, result.started ? 202 : 200)
  })

  app.get('/v1/proposals/audit-done', (c) => {
    if (!deps.doneAudit) return c.json({ error: 'done-audit unavailable (LLM not configured)' }, 503)
    return c.json(deps.doneAudit.status() as Record<string, unknown>)
  })

  // Mute-rule management ("не предлагай такое"). Registered before
  // /v1/proposals/:id so the param route can't shadow the static path.
  app.get('/v1/proposals/mute-rules', (c) => {
    if (!deps.muteRules) return c.json({ error: 'mute-rules unavailable' }, 503)
    return c.json({ items: deps.muteRules.list() })
  })

  app.delete('/v1/proposals/mute-rules/:ruleId', (c) => {
    if (!deps.muteRules) return c.json({ error: 'mute-rules unavailable' }, 503)
    const deleted = deps.muteRules.delete(c.req.param('ruleId'))
    if (!deleted) return c.json({ error: 'not found' }, 404)
    return c.json({ ok: true })
  })

  app.get('/v1/proposals', (c) => {
    const type = c.req.query('type') as ProposalType | undefined
    const sourceAgent = c.req.query('sourceAgent') ?? undefined
    const targetTaskId = c.req.query('targetTaskId') ?? undefined
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined
    const items = deps.store.listPending({ type, sourceAgent, targetTaskId, limit })
    return c.json({ items })
  })

  app.get('/v1/proposals/:id', (c) => {
    const id = c.req.param('id')
    const detail = deps.store.getDetail(id)
    if (!detail) return c.json({ error: 'not found' }, 404)
    return c.json(detail)
  })

  app.post('/v1/proposals/:id/approve', async (c) => {
    const id = c.req.param('id')
    const proposal = deps.store.get(id)
    if (!proposal) return c.json({ error: 'not found' }, 404)

    // Optional partial approval for type=modify: only apply the listed fields.
    // Body: { includeFields?: string[] }. When present and non-empty, we
    // synthesize a filtered version (author=user, summary='partial approval')
    // and the applier then reads that filtered payload from the store.
    //
    // Optional create overrides: { overrides: { status?: 'done', title?: string } }.
    // Same version-synthesis mechanism — used by the "did it just now" button
    // (status='done') and edit-then-approve (title). type=create only.
    let includeFields: string[] | undefined
    let overrides: { status?: string; title?: string } | undefined
    try {
      const body = (await c.req.json()) as {
        includeFields?: unknown
        overrides?: { status?: unknown; title?: unknown }
      }
      if (Array.isArray(body?.includeFields)) {
        includeFields = body.includeFields.filter(
          (f): f is string => typeof f === 'string' && f.length > 0
        )
      }
      if (body?.overrides && typeof body.overrides === 'object') {
        const status =
          typeof body.overrides.status === 'string' ? body.overrides.status.trim() : undefined
        const title =
          typeof body.overrides.title === 'string' ? body.overrides.title.trim() : undefined
        if (status || title) overrides = { status, title }
      }
    } catch {
      // No body / not JSON — fine, treated as full approval.
    }

    if (includeFields && includeFields.length > 0) {
      const partialErr = applyPartialFilter(deps.store, proposal, includeFields)
      if (partialErr) return c.json({ error: partialErr }, 400)
    }

    if (overrides) {
      const overrideErr = applyCreateOverrides(deps.store, proposal, overrides)
      if (overrideErr) return c.json({ error: overrideErr }, 400)
    }

    const result = await deps.applier.apply(id)
    if (!result.ok) {
      // For stale we already transitioned; for other errors we leave pending.
      const status = result.reason === 'stale' ? 409 : result.reason === 'not_pending' ? 409 : 500
      return c.json(
        {
          ok: false,
          reason: result.reason,
          details: result.details,
          proposal: deps.store.get(id),
        },
        status
      )
    }

    // Apply succeeded → flip to approved with the applied task ids in audit meta.
    deps.store.transition(id, 'approved', 'user', { appliedTaskIds: result.appliedTaskIds })
    // FR89: approval = the playbook chunks that informed this proposal
    // were useful. Best-effort, never blocks the response.
    try {
      deps.proceduralFeedback?.applyResolutionFeedback(id, 'positive')
    } catch (err) {
      console.warn('[http] procedural feedback (approve) failed:', (err as Error).message)
    }
    return c.json({
      ok: true,
      appliedTaskIds: result.appliedTaskIds,
      ...(result.projectId ? { projectId: result.projectId } : {}),
      ...(result.projectTitle ? { projectTitle: result.projectTitle } : {}),
      proposal: deps.store.get(id),
    })
  })

  // Per-card "did I already do this?" check — synchronous (one LLM call),
  // unlike the whole-backlog audit-done sweep. Body: { hint?: string } where
  // hint is a user nudge about where/how to look. Read-only: returns the
  // verdict, does NOT flag or resolve the card — that stays a user decision.
  app.post('/v1/proposals/:id/check-done', async (c) => {
    if (!deps.doneJudge) {
      return c.json({ error: 'done-check unavailable (LLM not configured)' }, 503)
    }
    const id = c.req.param('id')
    const proposal = deps.store.get(id)
    if (!proposal) return c.json({ error: 'not found' }, 404)
    if (proposal.status !== 'pending') {
      return c.json({ error: `proposal is ${proposal.status}, nothing to check` }, 409)
    }
    let hint: string | undefined
    try {
      const body = (await c.req.json()) as { hint?: unknown }
      if (typeof body?.hint === 'string' && body.hint.trim()) hint = body.hint.trim().slice(0, 500)
    } catch {
      // No body — plain check.
    }
    try {
      const verdict = await deps.doneJudge(proposal, hint)
      if (!verdict) return c.json({ error: 'only create proposals can be checked' }, 400)
      return c.json({ ok: true, verdict })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502)
    }
  })

  app.post('/v1/proposals/:id/reject', async (c) => {
    const id = c.req.param('id')
    const proposal = deps.store.get(id)
    if (!proposal) return c.json({ error: 'not found' }, 404)
    if (proposal.status !== 'pending') {
      return c.json({ error: `proposal is ${proposal.status}, cannot reject` }, 409)
    }

    // Body shape:
    //   { reason?: string, kind?: 'rejected' | 'already-done' | 'not-applicable' }
    // kind distinguishes "AI was wrong" (default `rejected`) from "AI was right
    // but I already did it" (`already-done`) and "AI was right but the task
    // doesn't apply anymore" (`not-applicable`). All three flip status to
    // 'rejected' but the audit meta carries the nuance for telemetry —
    // already-done counts as a TRUE positive in the false-positive vs
    // delayed-action breakdown.
    let reason: string | undefined
    let kind: 'rejected' | 'already-done' | 'not-applicable' = 'rejected'
    let mute = false
    try {
      const body = (await c.req.json()) as {
        reason?: string
        kind?: string
        mute?: unknown
      }
      reason = typeof body?.reason === 'string' ? body.reason.trim() : undefined
      if (body?.kind === 'already-done' || body?.kind === 'not-applicable') {
        kind = body.kind
      }
      mute = body?.mute === true
    } catch {
      // No body — that's fine, reject without reason.
    }
    if (reason) {
      deps.store.addMessage({ proposalId: id, role: 'user', text: reason })
    }
    const meta: Record<string, unknown> = { kind }
    if (reason) meta.reason = reason
    // "Не предлагай такое": derive a mute rule from the card before rejecting,
    // so similar future proposals are skipped by the pipeline.
    let muteRule: MuteRule | null = null
    if (mute && deps.muteRules) {
      const payload = proposal.currentPayload as CreatePayload | null
      if (payload?.kind === 'create') {
        const muteMeta = (payload.task.metadata ?? {}) as Record<string, unknown>
        muteRule = deps.muteRules.create({
          title: payload.task.title,
          sourceChannel:
            typeof muteMeta.source_channel === 'string' ? muteMeta.source_channel : null,
        })
        if (muteRule) meta.muteRuleId = muteRule.id
      }
    }
    deps.store.transition(id, 'rejected', 'user', meta)
    // FR89: 'rejected' = AI was wrong → negative for cited chunks.
    // 'already-done' = AI was right (true positive) → positive.
    // 'not-applicable' = situation changed, neither chunk's fault → skip.
    try {
      if (kind === 'rejected') {
        deps.proceduralFeedback?.applyResolutionFeedback(id, 'negative')
      } else if (kind === 'already-done') {
        deps.proceduralFeedback?.applyResolutionFeedback(id, 'positive')
      }
    } catch (err) {
      console.warn('[http] procedural feedback (reject) failed:', (err as Error).message)
    }
    return c.json({
      ok: true,
      proposal: deps.store.get(id),
      ...(muteRule ? { muteRule } : {}),
    })
  })

  app.post('/v1/proposals/:id/comments', async (c) => {
    const id = c.req.param('id')
    const proposal = deps.store.get(id)
    if (!proposal) return c.json({ error: 'not found' }, 404)

    let body: { text?: string }
    try {
      body = (await c.req.json()) as { text?: string }
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const text = (body.text ?? '').trim()
    if (!text) return c.json({ error: 'text is required' }, 400)

    try {
      const result = await deps.commentHandler.handle({ proposalId: id, text })
      return c.json({
        ok: result.ok,
        outcome: result.outcome,
        error: result.error,
        proposal: deps.store.getDetail(id),
      })
    } catch (err) {
      const msg = (err as Error).message
      const status = /resolved|rejected|approved|expired|superseded|stale/.test(msg) ? 409 : 400
      return c.json({ error: msg }, status)
    }
  })

  app.post('/v1/proposals/task-changes', async (c) => {
    let body: TaskChangeWebhookBody
    try {
      body = (await c.req.json()) as TaskChangeWebhookBody
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const event = parseTaskChangeEvent(body)
    if (!event) return c.json({ error: 'invalid event shape' }, 400)
    // create events: dispatch to the Enricher hook. TaskChangeProcessor itself
    // returns [] for create — it only handles supersession/staling on edit/delete.
    if (event.kind === 'create' && deps.onTaskCreated) {
      try {
        deps.onTaskCreated(event.taskId, event.fields)
      } catch (err) {
        console.error('[task-changes] onTaskCreated hook threw:', (err as Error).message)
      }
    }
    // edit events: notify on @ai-agent stage transitions (review / error).
    if (event.kind === 'edit' && deps.onTaskEdited) {
      Promise.resolve(deps.onTaskEdited(event.taskId, event.fields)).catch((err) =>
        console.error('[task-changes] onTaskEdited hook threw:', (err as Error).message)
      )
    }
    const outcomes = deps.taskChangeProcessor.process(event)
    return c.json({ ok: true, outcomes })
  })
}

interface TaskChangeWebhookBody {
  kind?: string
  taskId?: string
  fields?: TaskFieldsSnapshot
}

/**
 * Apply a partial-approval filter to a pending modify proposal: filter the
 * payload.diff to only the listed fields and append a new version (author=user)
 * so the applier picks it up. Returns an error string when the proposal is not
 * a modify, the filter selects nothing, or all listed fields are unknown.
 */
function applyPartialFilter(
  store: ProposalStore,
  proposal: ProposalRecord,
  includeFields: string[]
): string | null {
  const payload = proposal.currentPayload as { kind?: string } | null
  if (!payload || payload.kind !== 'modify') {
    return 'partial approval (includeFields) only supported for type=modify'
  }
  const modify = payload as unknown as ModifyPayload
  const fieldSet = new Set(includeFields)
  const filtered = modify.diff.filter((entry: FieldDiff) => fieldSet.has(entry.field))
  if (filtered.length === 0) {
    return 'includeFields matched no diff entries'
  }
  if (filtered.length === modify.diff.length) {
    // Full set selected — no-op (avoid pointless extra version).
    return null
  }
  const filteredPayload: ModifyPayload = {
    ...modify,
    diff: filtered,
  }
  store.addVersion({
    proposalId: proposal.id,
    payload: filteredPayload,
    author: 'user',
    summary: `partial approval: ${filtered.map((d) => d.field).join(', ')}`,
  })
  return null
}

/** Statuses a user may force on approval. Matches Mindwtr cloud's accepted set. */
const APPROVE_STATUS_OVERRIDES = new Set([
  'inbox',
  'next',
  'waiting',
  'someday',
  'reference',
  'done',
])

/**
 * Apply user overrides (status and/or title) to a pending create proposal by
 * appending a new version (author=user), mirroring applyPartialFilter. The
 * applier then creates the Mindwtr task from the overridden blueprint —
 * status='done' is the "did it just now" path (cloud stamps completedAt).
 */
function applyCreateOverrides(
  store: ProposalStore,
  proposal: ProposalRecord,
  overrides: { status?: string; title?: string }
): string | null {
  const payload = proposal.currentPayload as { kind?: string } | null
  if (!payload || payload.kind !== 'create') {
    return 'overrides only supported for type=create'
  }
  if (overrides.status && !APPROVE_STATUS_OVERRIDES.has(overrides.status)) {
    return `invalid status override: ${overrides.status}`
  }
  const create = payload as unknown as CreatePayload
  const nextTask: MindwtrTaskBlueprint = {
    ...create.task,
    ...(overrides.status ? { status: overrides.status as MindwtrTaskBlueprint['status'] } : {}),
    ...(overrides.title ? { title: overrides.title.slice(0, 200) } : {}),
  }
  if (nextTask.status === create.task.status && nextTask.title === create.task.title) {
    return null // no-op — avoid a pointless extra version
  }
  const parts: string[] = []
  if (overrides.status && overrides.status !== create.task.status) {
    parts.push(`status → ${overrides.status}`)
  }
  if (overrides.title && overrides.title !== create.task.title) {
    parts.push('title edited')
  }
  store.addVersion({
    proposalId: proposal.id,
    payload: { ...create, task: nextTask },
    author: 'user',
    summary: `approve overrides: ${parts.join(', ')}`,
  })
  return null
}

function parseTaskChangeEvent(body: TaskChangeWebhookBody): TaskChangeEvent | null {
  if (typeof body?.taskId !== 'string' || !body.taskId) return null
  if (body.kind === 'delete') {
    return { kind: 'delete', taskId: body.taskId }
  }
  if (body.kind === 'edit') {
    if (typeof body.fields !== 'object' || body.fields === null) return null
    return { kind: 'edit', taskId: body.taskId, fields: body.fields }
  }
  if (body.kind === 'create') {
    if (typeof body.fields !== 'object' || body.fields === null) return null
    return { kind: 'create', taskId: body.taskId, fields: body.fields }
  }
  return null
}

function mountPersonsRoutes(app: Hono, provider: PersonsProvider): void {
  // GET /v1/persons?q=foo&limit=20 — used by the desktop AssignedToPicker.
  // Filters case-insensitively against canonical name + aliases. Returns
  // mention_count so callers can show "most-mentioned first" without sorting.
  app.get('/v1/persons', async (c) => {
    const qRaw = c.req.query('q') ?? ''
    const q = qRaw.trim().toLowerCase()
    const limitRaw = Number(c.req.query('limit') ?? 30)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 30

    // Fetch a comfortable superset; the wiki rollup keeps mention_count
    // monotone so newer mentions don't promote rare matches above already
    // canonical ones in the cached list.
    let persons
    try {
      persons = await provider.recentPersons(500)
    } catch (err) {
      return c.json({ error: `persons fetch failed: ${(err as Error).message}` }, 500)
    }

    const filtered = q
      ? persons.filter((p) => {
          if (p.name.toLowerCase().includes(q)) return true
          if (p.slug.toLowerCase().includes(q)) return true
          for (const a of p.aliases) if (a.toLowerCase().includes(q)) return true
          return false
        })
      : persons

    return c.json({ items: filtered.slice(0, limit) })
  })

  // Live Claude Code threads on the Mac — the routing-target picker's source.
  // Single source of truth (scanned from ~/.claude/projects); desktop fetches
  // this instead of carrying a static copy.
  app.get('/v1/threads', (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase()
    const limitRaw = Number(c.req.query('limit') ?? 120)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 120
    let threads
    try {
      threads = getThreadRegistry()
    } catch (err) {
      return c.json({ error: `thread scan failed: ${(err as Error).message}` }, 500)
    }
    const filtered = q
      ? threads.filter(
          (t) =>
            t.alias.toLowerCase().includes(q) ||
            t.repoLabel.toLowerCase().includes(q) ||
            t.summary.toLowerCase().includes(q)
        )
      : threads
    return c.json({ items: filtered.slice(0, limit) })
  })
}

function mountOnboardingRoutes(app: Hono, deps: OnboardingHttpDeps): void {
  // POST /v1/onboarding/scan — pull existing tasks, extract glossary candidates
  // (no writes), upsert them as 'candidate' rows (skipping slugs the user has
  // already confirmed/rejected), and return the pending list for the wizard.
  app.post('/v1/onboarding/scan', async (c) => {
    let tasks
    try {
      const inbox = await deps.mindwtr.listTasks({ status: 'inbox', limit: 200 })
      const next = await deps.mindwtr.listTasks({ status: 'next', limit: 200 })
      const waiting = await deps.mindwtr.listTasks({ status: 'waiting', limit: 100 })
      tasks = [...inbox, ...next, ...waiting]
    } catch (err) {
      return c.json({ error: `task fetch failed: ${(err as Error).message}` }, 502)
    }

    let candidates
    try {
      candidates = await deps.extractor.collect(
        tasks.map((t) => ({ title: t.title, description: t.description }))
      )
    } catch (err) {
      return c.json({ error: `extraction failed: ${(err as Error).message}` }, 500)
    }

    // Persist as candidates, skipping anything the user already decided on.
    const pending = []
    for (const cand of candidates) {
      if (deps.glossary.isKnown(cand.slug)) {
        const existing = deps.glossary.get(cand.slug)
        // Re-surface only if it's still an open candidate; confirmed/rejected stay hidden.
        if (existing && existing.status === 'candidate') pending.push(toCandidateView(existing, cand))
        continue
      }
      const rec = deps.glossary.upsertCandidate({
        slug: cand.slug,
        term: cand.term,
        kind: cand.kind,
        expansion: cand.expansion,
        confidence: cand.confidence,
        source: 'onboarding',
      })
      pending.push(toCandidateView(rec, cand))
    }

    return c.json({
      scannedTasks: tasks.length,
      candidates: pending,
      counts: {
        candidate: deps.glossary.countByStatus('candidate'),
        confirmed: deps.glossary.countByStatus('confirmed'),
        rejected: deps.glossary.countByStatus('rejected'),
      },
    })
  })

  // GET /v1/glossary?status=candidate|confirmed|rejected — list rows by status.
  app.get('/v1/glossary', (c) => {
    const status = (c.req.query('status') ?? 'candidate') as 'candidate' | 'confirmed' | 'rejected'
    if (!['candidate', 'confirmed', 'rejected'].includes(status)) {
      return c.json({ error: 'invalid status' }, 400)
    }
    const limitRaw = Number(c.req.query('limit') ?? 200)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200
    return c.json({ items: deps.glossary.listByStatus(status, limit) })
  })

  // POST /v1/glossary/confirm { slug, expansion?, term?, kind?, aliases? }
  app.post('/v1/glossary/confirm', async (c) => {
    let body: { slug?: unknown; expansion?: unknown; term?: unknown; kind?: unknown; aliases?: unknown }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    if (!slug) return c.json({ error: 'slug is required' }, 400)
    const rec = deps.glossary.confirm({
      slug,
      expansion: typeof body.expansion === 'string' ? body.expansion : undefined,
      term: typeof body.term === 'string' ? body.term : undefined,
      kind: isGlossaryKind(body.kind) ? body.kind : undefined,
      aliases: Array.isArray(body.aliases)
        ? body.aliases.filter((a): a is string => typeof a === 'string')
        : undefined,
    })
    if (!rec) return c.json({ error: 'not found' }, 404)
    return c.json({ record: rec })
  })

  // POST /v1/glossary/reject { slug }
  app.post('/v1/glossary/reject', async (c) => {
    let body: { slug?: unknown }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    if (!slug) return c.json({ error: 'slug is required' }, 400)
    const rec = deps.glossary.reject(slug)
    if (!rec) return c.json({ error: 'not found' }, 404)
    return c.json({ record: rec })
  })
}

function isGlossaryKind(v: unknown): v is GlossaryKind {
  return v === 'project' || v === 'term' || v === 'technology' || v === 'organization'
}

function toCandidateView(
  rec: { slug: string; term: string; expansion: string; kind: GlossaryKind; confidence: number | null; mentionCount: number },
  cand: { grade: 'high' | 'needs_input'; evidence: string }
) {
  return {
    slug: rec.slug,
    term: rec.term,
    expansion: rec.expansion,
    kind: rec.kind,
    confidence: rec.confidence,
    mentionCount: rec.mentionCount,
    grade: cand.grade,
    evidence: cand.evidence,
  }
}

function mountMemoryRoutes(app: Hono, deps: MemoryHttpDeps): void {
  app.get('/v1/memory/stats', (c) => {
    return c.json({
      events: deps.store.countEvents(),
      facts: deps.store.countFacts(),
      activeFacts: deps.store.allActiveFacts(1000).length,
      recentDailySummaries: deps.store.recentDailySummaries(30).length,
      vecAvailable: deps.store.vecAvailable,
    })
  })

  app.get('/v1/memory/search', async (c) => {
    const query = c.req.query('q')
    if (!query) return c.json({ error: 'q is required' }, 400)
    const limit = Number(c.req.query('limit') ?? 10)
    const withinDays = c.req.query('days') ? Number(c.req.query('days')) : undefined
    const entitySlugs = c.req.query('entities')?.split(',').map((s) => s.trim()).filter(Boolean)
    // Same default as /v1/context/search: the user's own conversations.
    const scope = c.req.query('scope') === 'all' ? 'all' : 'own'

    try {
      const hits = await deps.retriever.retrieve({ query, limit, withinDays, entitySlugs, scope })
      return c.json({
        query,
        scope,
        hits: hits.map((h) => ({
          id: h.id,
          ts: h.ts,
          source: h.source,
          app: h.app,
          title: h.title,
          // Which conversation the message is from, when the source has one.
          chat: typeof h.meta?.chatTitle === 'string' ? h.meta.chatTitle : undefined,
          chatId: typeof h.meta?.chatId === 'number' ? h.meta.chatId : undefined,
          excerpt: h.body.slice(0, 240),
          score: h.score,
          ranks: h.ranks,
        })),
      })
    } catch (err) {
      console.error('[http] memory search failed:', err)
      return c.json({ error: 'search failed' }, 500)
    }
  })

  app.get('/v1/memory/focus-context', async (c) => {
    const query = c.req.query('q')
    if (!query) return c.json({ error: 'q is required' }, 400)
    const eventLimit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined
    const withinDays = c.req.query('days') ? Number(c.req.query('days')) : undefined
    const entitySlugs = c.req.query('entities')?.split(',').map((s) => s.trim()).filter(Boolean)
    const withBriefing = c.req.query('briefing') === '1'

    try {
      const ctx = await deps.focusContext.assemble({
        query,
        eventLimit,
        withinDays,
        entitySlugs,
        withBriefing,
      })
      return c.json({
        query,
        activeFacts: ctx.activeFacts,
        recentEvents: ctx.recentEvents.map((e) => ({
          id: e.id,
          ts: e.ts,
          source: e.source,
          app: e.app,
          title: e.title,
          excerpt: e.body.slice(0, 320),
          score: e.score,
          ranks: e.ranks,
        })),
        relatedEntities: ctx.relatedEntities,
        briefing: ctx.briefing,
      })
    } catch (err) {
      console.error('[http] focus-context failed:', err)
      return c.json({ error: 'focus-context failed' }, 500)
    }
  })

  app.post('/v1/memory/ingest', async (c) => {
    if (!deps.ingest) return c.json({ error: 'ingest not configured' }, 503)
    let body: Record<string, unknown>
    try {
      body = (await c.req.json()) as Record<string, unknown>
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const required = ['id', 'ts', 'source', 'app', 'title', 'body']
    for (const k of required) {
      if (typeof body[k] !== 'string') return c.json({ error: `missing ${k}` }, 400)
    }
    try {
      const res = await deps.ingest.live({
        id: body.id as string,
        ts: body.ts as string,
        source: body.source as 'screen' | 'audio',
        app: body.app as string,
        title: body.title as string,
        url: typeof body.url === 'string' ? body.url : undefined,
        body: body.body as string,
        meta: (body.meta as Record<string, unknown> | undefined) ?? undefined,
        capturePath: typeof body.capturePath === 'string' ? body.capturePath : undefined,
      })
      return c.json({
        inserted: res.inserted,
        duplicate: res.duplicate,
        entityCount: res.extraction?.entities.length ?? 0,
        factCount: res.extraction?.facts.length ?? 0,
        factIdsInserted: res.factIdsInserted,
      })
    } catch (err) {
      console.error('[http] memory ingest failed:', err)
      return c.json({ error: 'ingest failed' }, 500)
    }
  })
}

const VALID_APPLIES: AppliesTo[] = [
  'universal',
  'openclaw-only',
  'mindwtr-only',
  'archived',
  'needs-review',
]
// What a human reviewer is allowed to set. 'needs-review' is excluded —
// a reviewer either decides or leaves the row untouched; sending it back
// to needs-review would just re-trigger automated classification.
const USER_SETTABLE_APPLIES: AppliesTo[] = [
  'universal',
  'openclaw-only',
  'mindwtr-only',
  'archived',
]

function mountProceduralRoutes(app: Hono, deps: ProceduralHttpDeps): void {
  // Distribution snapshot — drives the review dashboard + telemetry.
  app.get('/v1/procedural/stats', (c) => {
    const all = deps.store.listChunks({ limit: 500 })
    const byApplies: Record<string, number> = {}
    const byClassifier: Record<string, number> = {}
    for (const r of all.items) {
      byApplies[r.appliesTo] = (byApplies[r.appliesTo] ?? 0) + 1
      const cb = r.classifiedBy ?? 'null'
      byClassifier[cb] = (byClassifier[cb] ?? 0) + 1
    }
    return c.json({
      total: all.total,
      byApplies,
      byClassifier,
      reliability: deps.store.reliabilitySummary(),
    })
  })

  // Paged review listing. ?applies=universal,openclaw-only &source= &limit= &offset=
  app.get('/v1/procedural/chunks', (c) => {
    const appliesParam = c.req.query('applies')
    const applies = appliesParam
      ? (appliesParam
          .split(',')
          .map((s) => s.trim())
          .filter((s): s is AppliesTo =>
            (VALID_APPLIES as string[]).includes(s)
          ))
      : undefined
    const source = c.req.query('source') || undefined
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined
    const offset = c.req.query('offset') ? Number(c.req.query('offset')) : undefined

    const { total, items } = deps.store.listChunks({ applies, source, limit, offset })
    return c.json({
      total,
      items: items.map((r) => ({
        id: r.id,
        source: r.source,
        path: r.path,
        sectionIndex: r.sectionIndex,
        sectionTitle: r.sectionTitle,
        excerpt: r.text.replace(/\s+/g, ' ').trim().slice(0, 280),
        // Full body — only used by the edit dialog for source='user' rows.
        // Trade-off: ~30KB extra payload across the whole list, negligible.
        text: r.text,
        appliesTo: r.appliesTo,
        classifiedBy: r.classifiedBy,
        classifiedAt: r.classifiedAt,
        reliabilityScore: r.reliabilityScore,
      })),
    })
  })

  // Human override. Body: { appliesTo }. Sets classified_by='user' which
  // is terminal — heuristic back-pass + LLM batch both skip user verdicts.
  app.post('/v1/procedural/chunks/:id/classify', async (c) => {
    const id = c.req.param('id')
    let body: { appliesTo?: unknown }
    try {
      body = (await c.req.json()) as { appliesTo?: unknown }
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const appliesTo = body.appliesTo
    if (
      typeof appliesTo !== 'string' ||
      !(USER_SETTABLE_APPLIES as string[]).includes(appliesTo)
    ) {
      return c.json(
        { error: `appliesTo must be one of ${USER_SETTABLE_APPLIES.join(', ')}` },
        400
      )
    }
    const existing = deps.store.getById(id)
    if (!existing) return c.json({ error: 'chunk not found' }, 404)
    deps.store.classify(id, appliesTo as AppliesTo, 'user')
    const updated = deps.store.getById(id)
    return c.json({
      ok: true,
      chunk: updated
        ? {
            id: updated.id,
            sectionTitle: updated.sectionTitle,
            appliesTo: updated.appliesTo,
            classifiedBy: updated.classifiedBy,
            classifiedAt: updated.classifiedAt,
          }
        : null,
    })
  })

  // ---------------- Hand-written-rule CRUD (source='user') ----------------
  // File-as-source-of-truth: every mutation writes shared-memory/user/<slug>.md
  // then forces a re-scan so the returned row reflects what the reader sees.
  // Only chunks with source='user' are editable — openclaw/mined files are
  // owned by sync scripts / the miner agent and would be clobbered.

  if (deps.userCrud) {
    const { sharedMemoryDir, scanNow } = deps.userCrud
    const userDir = join(sharedMemoryDir, 'user')

    const slugify = (title: string): string =>
      title
        .toLowerCase()
        .normalize('NFKD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9Ѐ-ӿ]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || 'untitled'

    const renderFile = (title: string, body: string): string => {
      const cleanBody = body.trim()
      const titleLine = title.trim()
      return `## ${titleLine}\n\n${cleanBody}\n`
    }

    const findFreeSlug = async (base: string): Promise<string> => {
      await mkdir(userDir, { recursive: true })
      const existing = new Set(await readdir(userDir).catch(() => [] as string[]))
      if (!existing.has(`${base}.md`)) return base
      for (let i = 2; i < 1000; i++) {
        const cand = `${base}-${i}`
        if (!existing.has(`${cand}.md`)) return cand
      }
      throw new Error('failed to allocate slug')
    }

    // POST /v1/procedural/chunks  — create a new hand-written rule
    // Body: { title: string, body: string, appliesTo?: 'universal'|'openclaw-only'|'mindwtr-only' }
    app.post('/v1/procedural/chunks', async (c) => {
      let body: { title?: unknown; body?: unknown; appliesTo?: unknown }
      try {
        body = (await c.req.json()) as typeof body
      } catch {
        return c.json({ error: 'invalid JSON' }, 400)
      }
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      const ruleBody = typeof body.body === 'string' ? body.body.trim() : ''
      if (!title) return c.json({ error: 'title is required' }, 400)
      if (!ruleBody) return c.json({ error: 'body is required' }, 400)
      const appliesTo =
        typeof body.appliesTo === 'string' &&
        (USER_SETTABLE_APPLIES as string[]).includes(body.appliesTo)
          ? (body.appliesTo as AppliesTo)
          : ('universal' as AppliesTo)

      const baseSlug = slugify(title)
      const slug = await findFreeSlug(baseSlug)
      const relPath = `${slug}.md`
      const absPath = join(userDir, relPath)
      await writeFile(absPath, renderFile(title, ruleBody), 'utf8')
      await scanNow()

      // Reader re-scanned — find the new chunk by (source, path).
      const created = deps.store
        .listChunks({ source: 'user', limit: 500 })
        .items.find((r) => r.path === relPath)
      if (!created) return c.json({ error: 'chunk written but not indexed' }, 500)

      // Stamp the user's intent so the heuristic/LLM passes don't second-guess.
      deps.store.classify(created.id, appliesTo, 'user')
      const final = deps.store.getById(created.id)
      return c.json(
        {
          ok: true,
          chunk: final
            ? {
                id: final.id,
                source: final.source,
                path: final.path,
                sectionTitle: final.sectionTitle,
                excerpt: final.text.replace(/\s+/g, ' ').trim().slice(0, 280),
                appliesTo: final.appliesTo,
                classifiedBy: final.classifiedBy,
              }
            : null,
        },
        201
      )
    })

    // PATCH /v1/procedural/chunks/:id  — edit title and/or body
    // Body: { title?: string, body?: string, appliesTo?: AppliesTo }
    app.patch('/v1/procedural/chunks/:id', async (c) => {
      const id = c.req.param('id')
      const existing = deps.store.getById(id)
      if (!existing) return c.json({ error: 'chunk not found' }, 404)
      if (existing.source !== 'user') {
        return c.json({ error: 'only user-source chunks are editable' }, 403)
      }
      let body: { title?: unknown; body?: unknown; appliesTo?: unknown }
      try {
        body = (await c.req.json()) as typeof body
      } catch {
        return c.json({ error: 'invalid JSON' }, 400)
      }
      const newTitle =
        typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : existing.sectionTitle ?? 'Untitled'
      const newBody =
        typeof body.body === 'string' && body.body.trim()
          ? body.body.trim()
          : // Strip the leading "## title\n\n" preamble to recover the body.
            existing.text.replace(/^##\s+[^\n]+\n+/, '').trim()
      const appliesTo =
        typeof body.appliesTo === 'string' &&
        (USER_SETTABLE_APPLIES as string[]).includes(body.appliesTo)
          ? (body.appliesTo as AppliesTo)
          : existing.appliesTo

      const absPath = join(userDir, existing.path)
      await writeFile(absPath, renderFile(newTitle, newBody), 'utf8')
      await scanNow()

      // Content hash changed → new id. Look up the post-edit row.
      const updated = deps.store
        .listChunks({ source: 'user', limit: 500 })
        .items.find((r) => r.path === existing.path)
      if (!updated) return c.json({ error: 'chunk written but not re-indexed' }, 500)
      deps.store.classify(updated.id, appliesTo, 'user')
      const final = deps.store.getById(updated.id)
      return c.json({
        ok: true,
        chunk: final
          ? {
              id: final.id,
              source: final.source,
              path: final.path,
              sectionTitle: final.sectionTitle,
              excerpt: final.text.replace(/\s+/g, ' ').trim().slice(0, 280),
              appliesTo: final.appliesTo,
              classifiedBy: final.classifiedBy,
            }
          : null,
      })
    })

    // DELETE /v1/procedural/chunks/:id  — unlink the file; reader purges row
    app.delete('/v1/procedural/chunks/:id', async (c) => {
      const id = c.req.param('id')
      const existing = deps.store.getById(id)
      if (!existing) return c.json({ error: 'chunk not found' }, 404)
      if (existing.source !== 'user') {
        return c.json({ error: 'only user-source chunks are deletable' }, 403)
      }
      const absPath = join(userDir, existing.path)
      await unlink(absPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err
      })
      await scanNow()
      return c.json({ ok: true })
    })
  }
}

// ----------------------------------------------------------------------------
// Recording sessions (Phase 2)
// ----------------------------------------------------------------------------

function mountRecordingRoutes(
  app: Hono,
  deps: {
    store: RecordingSessionStore
    onStopped?: (sessionId: string) => void
  }
): void {
  // GET /v1/recordings/active — capture-agent polls this every few seconds
  // to decide whether to enter intensified mode. Public-ish: anything that
  // can authenticate can read; we never tag the inverse "off" because no
  // session is the default.
  app.get('/v1/recordings/active', (c) => {
    const session = deps.store.getActive()
    return c.json({ session })
  })

  // GET /v1/recordings — recent list for the review/status UI.
  app.get('/v1/recordings', (c) => {
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 50
    return c.json({ items: deps.store.listRecent(limit) })
  })

  // POST /v1/recordings/start { taskId, taskTitle? } — start a session.
  // Refuses if another session is already active (single-active invariant).
  app.post('/v1/recordings/start', async (c) => {
    let body: { taskId?: unknown; taskTitle?: unknown }
    try {
      body = (await c.req.json()) as typeof body
    } catch {
      return c.json({ error: 'invalid JSON' }, 400)
    }
    const taskId = typeof body.taskId === 'string' ? body.taskId.trim() : ''
    if (!taskId) return c.json({ error: 'taskId is required' }, 400)
    const existing = deps.store.getActive()
    if (existing) {
      return c.json(
        {
          error: 'a recording session is already active',
          session: existing,
        },
        409
      )
    }
    const taskTitle =
      typeof body.taskTitle === 'string' ? body.taskTitle.trim() || null : null
    const session = deps.store.start({ taskId, taskTitle })
    return c.json({ ok: true, session }, 201)
  })

  // POST /v1/recordings/:id/stop — stop a session. Returns the session row;
  // distillation worker (separate process) picks it up via status='pending'.
  app.post('/v1/recordings/:id/stop', (c) => {
    const id = c.req.param('id')
    const session = deps.store.stop(id)
    if (!session) return c.json({ error: 'session not found' }, 404)
    deps.onStopped?.(id)
    return c.json({ ok: true, session })
  })
}


