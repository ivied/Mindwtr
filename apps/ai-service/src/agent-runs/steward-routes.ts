/**
 * The steward ("дежурный"): a periodic pass in the agent runner that resumes
 * runs which died for mechanical reasons, picks open tasks an agent can finish
 * on its own and starts ordinary runs for them, and watches the health of the
 * system (apps/agent-runner/src/steward.ts). It decides what to start; the
 * runs themselves go through the usual routes and confirmations.
 *
 * This server gives it what it cannot read elsewhere and keeps its report:
 *
 *   GET  /v1/steward/tasks     runner: open tasks (next, inbox) and whether each has ever had a run
 *   POST /v1/steward/report    runner: the latest report of a pass
 *   GET  /v1/steward/report    the UI: that report, or null before the first pass
 *
 * Mounted through mountAgentRunsRoutes, so the gateway answers it itself.
 */

import type { Hono } from 'hono'
import type { Task } from '../api/mindwtr-client'
import type { AgentRunStore } from './store'

export const STEWARD_REPORT_KEY = 'steward_report'

/** Lists a task can be taken from. Waiting and someday tasks are the user's call. */
const CANDIDATE_STATUSES = ['next', 'inbox'] as const
const DESCRIPTION_MAX = 600
/** A report is a few dozen lines; anything much bigger is not one. */
const REPORT_MAX_BYTES = 128_000

export interface StewardMindwtr {
  listTasks(params: { status?: string; limit?: number }): Promise<Task[]>
  /** Project titles; without it the tasks go out with their project id only. */
  listProjects?(): Promise<Array<{ id: string; title: string }>>
}

export interface StewardRoutesDeps {
  store: AgentRunStore
  mindwtr: StewardMindwtr
  runnerToken?: string
  log?: (msg: string) => void
}

export interface StewardTask {
  id: string
  title: string
  status: string
  description: string
  projectId: string | null
  project: string | null
  createdAt: string
  /** The task has had an agent run in any state, closed included. */
  hasRun: boolean
}

const clip = (text: string | undefined, max: number): string => {
  const s = (text ?? '').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function mountStewardRoutes(app: Hono, deps: StewardRoutesDeps): void {
  const { store, mindwtr } = deps
  const log = deps.log ?? ((m: string) => console.log(`[steward] ${m}`))
  const runnerOnly = (c: { req: { header(name: string): string | undefined } }): boolean =>
    !deps.runnerToken || c.req.header('x-runner-token') === deps.runnerToken

  app.get('/v1/steward/tasks', async (c) => {
    if (!runnerOnly(c)) return c.json({ error: 'runner token required' }, 403)
    try {
      const lists = await Promise.all(CANDIDATE_STATUSES.map((status) => mindwtr.listTasks({ status, limit: 300 })))
      // Titles are a nicety: a project list that fails must not cost the pass its tasks.
      const projects = new Map<string, string>()
      if (mindwtr.listProjects) {
        try {
          for (const p of await mindwtr.listProjects()) projects.set(p.id, p.title)
        } catch (err) {
          log(`projects not listed: ${(err as Error).message}`)
        }
      }
      const withRuns = store.taskIdsWithRuns()
      const tasks: StewardTask[] = lists.flat().map((t) => ({
        id: t.id,
        title: clip(t.title, 200),
        status: t.status,
        description: clip(t.description, DESCRIPTION_MAX),
        projectId: t.projectId ?? null,
        project: t.projectId ? (projects.get(t.projectId) ?? null) : null,
        createdAt: t.createdAt,
        hasRun: withRuns.has(t.id),
      }))
      return c.json({ tasks })
    } catch (err) {
      return c.json({ error: (err as Error).message }, 502)
    }
  })

  app.post('/v1/steward/report', async (c) => {
    if (!runnerOnly(c)) return c.json({ error: 'runner token required' }, 403)
    const body = (await c.req.json().catch(() => null)) as { report?: unknown } | null
    const report = body?.report
    if (!report || typeof report !== 'object' || Array.isArray(report)) return c.json({ error: 'report (object) required' }, 400)
    const at = (report as { at?: unknown }).at
    if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return c.json({ error: 'report.at (ISO time) required' }, 400)
    const text = JSON.stringify(report)
    if (text.length > REPORT_MAX_BYTES) return c.json({ error: 'report too large' }, 413)
    store.setMeta(STEWARD_REPORT_KEY, text)
    return c.json({ ok: true })
  })

  app.get('/v1/steward/report', (c) => {
    const raw = store.getMeta(STEWARD_REPORT_KEY)
    if (!raw) return c.json({ report: null })
    try {
      return c.json({ report: JSON.parse(raw) as unknown })
    } catch {
      return c.json({ report: null })
    }
  })
}
