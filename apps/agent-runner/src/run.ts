/**
 * Agent runner entrypoint — run ON THE HOST (not in Docker):
 *
 *   AI_SERVICE_URL=http://localhost:3030 AI_SERVICE_TOKEN=… bun run src/run.ts
 *
 * Install as a launchd agent with ./install-launchd.sh. See README.md for the
 * full list of settings.
 */

import { homedir, hostname } from 'node:os'
import { indexChats, openChatIndex } from './chat-index'
import { RunsClient } from './client'
import { askClaude, reviewApi, reviewDue, reviewSessions, reviewSettings } from './session-review'
import { readQuota } from './quota'
import { startRunner, type RunnerConfig } from './runner'
import { askModel, stewardApi, stewardPass, stewardSettings } from './steward'

const num = (raw: string | undefined, fallback: number): number => {
  const n = Number((raw ?? '').trim() || NaN)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const baseUrl = process.env.AI_SERVICE_URL ?? 'http://localhost:3030'
const token = process.env.AI_SERVICE_TOKEN ?? ''
if (!token) {
  console.error('[agent-runner] AI_SERVICE_TOKEN is required (ai-service HTTP_AUTH_TOKEN)')
  process.exit(1)
}

const cfg: RunnerConfig = {
  name: process.env.AGENT_RUNNER_NAME || hostname().split('.')[0] || 'mac',
  concurrency: Math.max(1, Math.floor(num(process.env.AGENT_RUNNER_CONCURRENCY, 2))),
  pollMs: Math.max(1000, num(process.env.AGENT_RUNNER_POLL_MS, 3000)),
  flushMs: 1500,
  cwd: process.env.AGENT_RUNNER_CWD || homedir(),
  model: process.env.AGENT_RUNNER_MODEL || undefined,
  maxBudgetUsd: num(process.env.AGENT_RUNNER_MAX_BUDGET_USD, 3),
  turnTimeoutMs: num(process.env.AGENT_RUNNER_TURN_TIMEOUT_MIN, 30) * 60_000,
  // The agent inherits this environment, including the tokens it needs to
  // query ai-service and Mindwtr (see the system prompt).
  chrome: (process.env.AGENT_RUNNER_CHROME ?? 'true').trim().toLowerCase() !== 'false',
  secretsFile: process.env.AGENT_SECRETS_FILE || undefined,
  env: { ...process.env, AGENT_RUNNER_TOKEN: undefined, AI_SERVICE_URL: baseUrl, AI_SERVICE_TOKEN: token },
}

const runner = startRunner(new RunsClient(baseUrl, token, process.env.AGENT_RUNNER_TOKEN?.trim() ?? ''), cfg)

// The local index of the user's conversations (chat-index.ts): a pass every few minutes. Once a day the
// conversations of the day before are reviewed from it (session-review.ts).
if ((process.env.CHAT_INDEX ?? '').trim() !== '0') {
  const review = reviewSettings()
  const api = reviewApi(baseUrl, token, process.env.AGENT_RUNNER_TOKEN?.trim() ?? '')
  let busy = false
  const pass = async () => {
    if (busy) return
    busy = true
    try {
      const db = openChatIndex()
      try {
        const { added } = await indexChats(db)
        if (added) console.log(`[agent-runner] chat index: +${added}`)
        if (review.enabled && reviewDue(db, new Date(), review.hour)) {
          const done = await reviewSessions(db, api, {
            days: review.days,
            max: review.max,
            ask: askClaude(review.claudeBin, review.model),
            log: (msg) => console.error(`[agent-runner] session review: ${msg}`),
          })
          console.log(`[agent-runner] session review: ${done.reviewed} reviewed, ${done.failed} failed`)
        }
      } finally {
        db.close()
      }
    } catch (err) {
      console.error(`[agent-runner] chat index: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      busy = false
    }
  }
  setTimeout(pass, 30_000)
  setInterval(pass, Math.max(1, num(process.env.CHAT_INDEX_EVERY_MIN, 5)) * 60_000)
}

// The steward (steward.ts): restarts runs that died for a mechanical reason, starts runs for tasks an agent
// can finish on its own and reports what needs the user. Off unless STEWARD=1.
const steward = stewardSettings()
if (steward.enabled) {
  // The runner's own numbers win over what the environment says.
  steward.concurrency = cfg.concurrency
  const api = stewardApi(baseUrl, token, process.env.AGENT_RUNNER_TOKEN?.trim() ?? '')
  let busy = false
  const pass = async () => {
    if (busy) return
    busy = true
    try {
      const report = await stewardPass({ api, ask: askModel(steward.claudeBin), readQuota, settings: steward, log: (msg) => console.error(`[agent-runner] steward: ${msg}`) })
      console.log(
        `[agent-runner] steward: started ${report.today.started.length}, resumed ${report.today.resumed.length} today; ${report.issues.length} issue(s)`
      )
    } catch (err) {
      console.error(`[agent-runner] steward: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      busy = false
    }
  }
  // After the first claims: a restart should not look like a wave of lost runs it has to repair.
  setTimeout(pass, 2 * 60_000)
  setInterval(pass, steward.everyMin * 60_000)
}

// In-flight turns die with the process; ai-service parks them as "stopped"
// once the heartbeat goes quiet, and they resume from the UI.
const shutdown = (sig: string) => {
  console.log(`[agent-runner] ${sig} — stopping (${runner.activeCount()} turn(s) in flight)`)
  runner.stop()
  process.exit(0)
}
// (cast: the installed bun typings only declare the 'memoryPressure' overload)
const signals = process as unknown as { on(event: string, cb: () => void): void }
signals.on('SIGINT', () => shutdown('SIGINT'))
signals.on('SIGTERM', () => shutdown('SIGTERM'))
