/**
 * Gateway: the public face of ai-service.
 *
 * The full service (index.ts) ingests captures, runs the LLM pipelines, polls
 * Slack and Telegram and maintains memory on one thread next to a synchronous
 * database. When that work is heavy, nothing else in the process answers — and
 * the agent runner, whose claims and heartbeats time out, loses its runs.
 *
 * This process holds only what agent runs need — their tables, the task
 * memory block, the sessions on other computers — and answers those requests
 * itself. Everything else it passes to the full service, which listens on an
 * internal address. Both open the same database file.
 */
import { join } from 'node:path'
import { MindwtrClient } from './api/mindwtr-client'
import { buildAgentRunsMemory } from './agent-runs/memory-wiring'
import { ChatScope } from './memory/chat-scope'
import { SessionStore } from './agent-runs/session-routes'
import { SessionReviewStore } from './agent-runs/session-review-routes'
import { AgentRunStore } from './agent-runs/store'
import { REVIEW_DEFAULTS, createRunReviewer, routerReviewCall } from './agent-runs/review'
import { openDb } from './context-store/db'
import { OpenAIEmbeddings } from './context-store/embeddings'
import { createHttpServer } from './http/server'
import { HybridRetriever, MemoryStore } from './memory'
import { createGoogleVerifier } from './web-auth/google'
import { WebSessionStore } from './web-auth/sessions'
import type { HealthReport } from './status/health'

const env = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim()
const number = (name: string, fallback: number): number => {
  const raw = env(name)
  const n = raw === '' ? fallback : Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const WORKER_URL = env('AI_WORKER_URL', 'http://ai-worker:3030').replace(/\/$/, '')
const HTTP_AUTH_TOKEN = env('HTTP_AUTH_TOKEN')
const MINDWTR_AUTH_TOKEN = env('MINDWTR_AUTH_TOKEN')
if (!HTTP_AUTH_TOKEN || !MINDWTR_AUTH_TOKEN) {
  console.error('gateway: HTTP_AUTH_TOKEN and MINDWTR_AUTH_TOKEN are required')
  process.exit(1)
}

// This process shares the worker's environment but needs far less of the
// database in memory, and it should wait for the worker's writes rather than
// fail a claim or a heartbeat.
process.env.SQLITE_CACHE_KB ??= '100000'
process.env.SQLITE_READER_CACHE_KB ??= '600000'
process.env.SQLITE_BUSY_MS ??= '30000'

// The full service owns the schema and the vector-table maintenance.
const { db, vecAvailable } = openDb(join(env('DATA_DIR', '/app/data'), 'context.db'), { maintainVec: false })
const store = new AgentRunStore(db)
const sessions = new SessionStore(db)
const sessionReviews = new SessionReviewStore(db)
const memoryStore = new MemoryStore({ db, vecAvailable })
const embeddings = env('OPENAI_API_KEY')
  ? new OpenAIEmbeddings({
      apiKey: env('OPENAI_API_KEY'),
      model: env('EMBEDDINGS_MODEL', 'text-embedding-3-small'),
      baseUrl: env('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    })
  : null
const chatScope = new ChatScope(db)
void chatScope.ownChatIds() // the first pass takes seconds: start it before a run asks for its memory block
const retriever = new HybridRetriever(memoryStore, embeddings, chatScope)

// Sign-in for the web app. Sessions always work (they can be issued from the
// host with web-auth/cli.ts); Google Sign-In needs a web client id and the
// list of addresses that may come in.
const webSessions = new WebSessionStore(db, { ttlDays: number('WEB_AUTH_SESSION_DAYS', 90) })
const googleClientId = env('WEB_AUTH_GOOGLE_CLIENT_ID')
const allowedEmails = env('WEB_AUTH_ALLOWED_EMAILS')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)
const googleSignIn =
  googleClientId && allowedEmails.length > 0
    ? { clientId: googleClientId, allowedEmails, verify: createGoogleVerifier({ clientId: googleClientId }) }
    : null
const MINDWTR_CLOUD_URL = env('MINDWTR_CLOUD_URL', 'http://localhost:8787')
const mindwtr = new MindwtrClient({ baseUrl: MINDWTR_CLOUD_URL, authToken: MINDWTR_AUTH_TOKEN })

// QA reviewer of finished task runs. Here and not in the worker: the gateway is
// the process that receives /finish, so every run is reviewed exactly once.
const LLM_BASE_URL = env('LLM_BASE_URL')
const LLM_API_KEY = env('LLM_API_KEY')
const reviewer =
  env('AGENT_REVIEW') !== '0' && LLM_BASE_URL && LLM_API_KEY
    ? createRunReviewer({
        store,
        mindwtr,
        call: routerReviewCall({ baseUrl: LLM_BASE_URL, apiKey: LLM_API_KEY }),
        model: env('AGENT_REVIEW_MODEL') || REVIEW_DEFAULTS.model,
        maxReturns: Math.floor(number('AGENT_REVIEW_MAX_RETURNS', REVIEW_DEFAULTS.maxReturns)),
        timeoutMs: REVIEW_DEFAULTS.timeoutMs,
      })
    : undefined
// A review in flight dies with the process that ran it.
if (reviewer) store.failInterruptedReviews()

/** /health reports the full service; when that is silent, say so instead of hanging. */
async function workerHealth(): Promise<HealthReport> {
  const checkedAt = new Date().toISOString()
  try {
    const res = await fetch(`${WORKER_URL}/health`, { signal: AbortSignal.timeout(5000) })
    const report = (await res.json()) as HealthReport
    return { ...report, components: { ...report.components, gateway: { ok: true } } as HealthReport['components'] }
  } catch (err) {
    return {
      ok: false,
      checkedAt,
      components: { gateway: { ok: true }, worker: { ok: false, detail: `no answer: ${(err as Error).message}` } } as HealthReport['components'],
    }
  }
}

const server = createHttpServer({
  port: number('HTTP_PORT', 3030),
  authToken: HTTP_AUTH_TOKEN,
  corsOrigins: env('HTTP_CORS_ORIGINS', 'http://localhost:5173').split(',').map((s) => s.trim()).filter(Boolean),
  capture: async () => {
    throw new Error('captures are handled by the full service')
  },
  contextStore: null,
  proposals: null,
  persons: null,
  healthMonitor: { check: workerHealth },
  proxyTo: WORKER_URL,
  webAuth: { sessions: webSessions, google: googleSignIn, cloud: { url: MINDWTR_CLOUD_URL, token: MINDWTR_AUTH_TOKEN } },
  agentRuns: {
    store,
    sessions,
    sessionReviews,
    mindwtr,
    reviewer,
    dailyBudgetUsd: number('AGENT_RUNS_DAILY_BUDGET_USD', 100),
    dailyQuotaPct: number('AGENT_RUNS_DAILY_QUOTA_PCT', 10),
    publicUrl: env('AI_SERVICE_PUBLIC_URL') || undefined,
    runnerToken: env('AGENT_RUNNER_TOKEN') || undefined,
    memory: buildAgentRunsMemory({
      db,
      store: memoryStore,
      searchEvents: (query, limit, withinDays) => retriever.retrieve({ query, limit, withinDays, scope: 'own' }),
    }),
    // The account's client lives in the full service, which also serves
    // /v1/telegram/* and /v1/assistant/*; here it is enough to know it exists.
    telegramElsewhere: !!env('TELEGRAM_API_ID') && !!env('TELEGRAM_API_HASH'),
    // Same for Slack: the sessions are in the full service, which serves /v1/slack/*.
    slackElsewhere: !!env('SLACK_SEND_TEAMS'),
  },
})

const http = server.serve()
console.log(`🚪 Gateway listening on :${number('HTTP_PORT', 3030)} — agent runs here, the rest → ${WORKER_URL}`)
console.log(reviewer ? `🔎 Run reviewer: ${env('AGENT_REVIEW_MODEL') || REVIEW_DEFAULTS.model}` : '🔎 Run reviewer: off')
console.log(
  googleSignIn
    ? `🔐 Web sign-in: Google, ${allowedEmails.length} address(es) allowed`
    : '🔐 Web sign-in: Google is not configured — sessions can only be issued from the host'
)

const shutdown = () => {
  http.stop()
  db.close()
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
