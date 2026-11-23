/**
 * Proposal expiry — flips long-pending proposals without recent activity to
 * `expired`. Pure logic; the scheduler that calls it daily lives in index.ts.
 *
 * A proposal is considered idle when:
 *   - status = 'pending'
 *   - created_at older than maxIdleDays
 *   - no proposal_messages within the last maxIdleDays days
 *
 * (Both conditions; comments restart the clock.)
 */

import type { DB } from '../context-store/db'
import type { ProposalStore } from './store'
import type { ProposalRecord } from './types'

export interface ExpiryConfig {
  /** Default idle window in days. May be overridden per source_agent. */
  defaultMaxIdleDays: number
  /** Per-source-agent overrides (in days). */
  perSourceAgentDays?: Record<string, number>
  /**
   * Shorter window for create-suggestions by the category the Proposer gave
   * them (task.metadata.ai_suggested_category). Applies only when it is
   * shorter than the window the proposal would otherwise get.
   */
  perSuggestedCategoryDays?: Record<string, number>
}

/**
 * "Reply to …" (two_minute) and "wait for …" (waiting) suggestions are about
 * the moment: after a couple of days the reply is given or no longer wanted.
 * In the November 2026 backlog 3 of 117 such cards became tasks.
 */
export const DEFAULT_EXPIRY_CONFIG: ExpiryConfig = {
  defaultMaxIdleDays: 7,
  perSuggestedCategoryDays: { two_minute: 2, waiting: 2 },
}

export interface ExpiryRunResult {
  expired: ProposalRecord[]
  scanned: number
}

/** Minimal row shape we read in the scan SQL. */
interface ScanRow {
  id: string
  source_agent: string
  suggested_category: string | null
  created_at: string
  last_message_at: string | null
}

export class ProposalExpiryJob {
  constructor(
    private db: DB,
    private store: ProposalStore,
    private config: ExpiryConfig = DEFAULT_EXPIRY_CONFIG
  ) {}

  /** Run one pass. Returns proposals that were transitioned to expired. */
  run(now: Date = new Date()): ExpiryRunResult {
    const rows = this.db
      .query<ScanRow, []>(
        `SELECT
           p.id              AS id,
           p.source_agent    AS source_agent,
           CASE WHEN p.type = 'create'
                THEN json_extract(p.current_payload, '$.task.metadata.ai_suggested_category')
           END               AS suggested_category,
           p.created_at      AS created_at,
           (SELECT MAX(m.created_at) FROM proposal_messages m WHERE m.proposal_id = p.id) AS last_message_at
         FROM proposals p
         WHERE p.status = 'pending'`
      )
      .all()

    const expired: ProposalRecord[] = []
    for (const row of rows) {
      const maxDays = this.maxIdleDaysFor(row)
      if (this.isIdle(row, maxDays, now)) {
        this.store.transition(row.id, 'expired', 'system', { maxIdleDays: maxDays })
        const refreshed = this.store.get(row.id)
        if (refreshed) expired.push(refreshed)
      }
    }
    return { expired, scanned: rows.length }
  }

  private maxIdleDaysFor(row: ScanRow): number {
    const base =
      this.config.perSourceAgentDays?.[row.source_agent] ?? this.config.defaultMaxIdleDays
    const byCategory = row.suggested_category
      ? this.config.perSuggestedCategoryDays?.[row.suggested_category]
      : undefined
    return byCategory !== undefined ? Math.min(base, byCategory) : base
  }

  private isIdle(row: ScanRow, maxDays: number, now: Date): boolean {
    const maxAgeMs = maxDays * 24 * 60 * 60 * 1000
    const cutoff = now.getTime() - maxAgeMs
    if (Date.parse(row.created_at) > cutoff) return false
    if (row.last_message_at && Date.parse(row.last_message_at) > cutoff) return false
    return true
  }
}
