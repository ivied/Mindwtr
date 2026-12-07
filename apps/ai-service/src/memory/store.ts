/**
 * Storage layer for the memory module. Shares the same SQLite handle as
 * Context Store and Proposal Store — pass `contextStore.rawDb` in.
 *
 * Responsibilities (keep this thin — no LLM, no retrieval logic):
 *   - INSERT/SELECT events with FTS auto-sync via triggers
 *   - INSERT events_vec rows with the embedding bytes
 *   - Append-only facts CRUD + "supersede previous active fact" helper
 *   - Daily summary upsert
 *   - Cleanup helpers for tests
 */

import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { embeddingToBytes } from '../context-store/embeddings'
import type {
  DailySummary,
  Event,
  Fact,
  NewEventInput,
  NewFactInput,
} from './types'

export interface MemoryStoreOptions {
  /** Provided by ContextStore.rawDb so we share the same SQLite handle. */
  db: Database
  /** True if sqlite-vec loaded successfully. When false, vec writes/reads are skipped. */
  vecAvailable: boolean
}

interface EventRow {
  id: string
  ts: string
  source: string
  app: string | null
  title: string | null
  body: string
  meta: string | null
  capture_path: string | null
  content_hash: string
  ingested_at: string
}

interface FactRow {
  id: number
  statement: string
  entity_slug: string | null
  fact_type: string | null
  valid_from: string
  valid_to: string | null
  source_event_id: string | null
  confidence: number | null
  created_at: string
  origin?: string | null
}

interface DailySummaryRow {
  date: string
  summary: string
  event_count: number
  facts_added: number
  created_at: string
}

export function contentHash(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex')
}

export class MemoryStore {
  constructor(private readonly opts: MemoryStoreOptions) {}

  get db(): Database {
    return this.opts.db
  }

  get vecAvailable(): boolean {
    return this.opts.vecAvailable
  }

  // -------- events --------

  /**
   * Insert a new event. Returns true if inserted, false if a row with the
   * same content_hash already exists (dedup). Idempotent on duplicate ids
   * — same id + same hash is a no-op; same id + different hash throws to
   * surface accidental overwrites.
   */
  insertEvent(input: NewEventInput, embedding: Float32Array | null): boolean {
    const hash = contentHash(input.body)
    const ingestedAt = new Date().toISOString()

    // Dedup by content hash → don't re-embed the same body.
    const dup = this.db
      .query<{ id: string }, [string]>(
        'SELECT id FROM events WHERE content_hash = ? LIMIT 1'
      )
      .get(hash)
    if (dup) return false

    try {
      this.db
        .query(
          `INSERT INTO events (id, ts, source, app, title, body, meta, capture_path, content_hash, ingested_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.id,
          input.ts,
          input.source,
          input.app ?? null,
          input.title ?? null,
          input.body,
          input.meta ? JSON.stringify(input.meta) : null,
          input.capturePath ?? null,
          hash,
          ingestedAt
        )
    } catch (err) {
      const msg = (err as Error).message
      if (msg.includes('UNIQUE constraint failed: events.id')) {
        // same id but different body — caller should pick a fresh id
        throw new Error(
          `event id "${input.id}" already exists with a different body — refusing to overwrite`
        )
      }
      throw err
    }

    if (embedding && this.vecAvailable) {
      try {
        this.db
          .query('INSERT OR REPLACE INTO events_vec (event_id, embedding) VALUES (?, ?)')
          .run(input.id, embeddingToBytes(embedding))
      } catch (err) {
        console.error(
          `[memory] vec insert failed for event ${input.id} — semantic search degraded, FTS still works:`,
          (err as Error).message
        )
      }
    }
    return true
  }

  /** Attach entity slugs to an event (idempotent). */
  linkEntities(eventId: string, slugs: string[]): void {
    if (slugs.length === 0) return
    const stmt = this.db.query(
      'INSERT OR IGNORE INTO event_entities (event_id, entity_slug) VALUES (?, ?)'
    )
    this.db.transaction(() => {
      for (const slug of slugs) stmt.run(eventId, slug)
    })()
  }

  getEvent(id: string): Event | null {
    const row = this.db
      .query<EventRow, [string]>('SELECT * FROM events WHERE id = ?')
      .get(id)
    return row ? rowToEvent(row) : null
  }

  /** For test/admin use — count rows fast. */
  countEvents(): number {
    const r = this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM events').get()
    return r?.n ?? 0
  }

  /** Newest event ingestion time, for the Control Center capture heartbeat. */
  latestEventIngestedAt(): string | null {
    const r = this.db
      .query<{ ingested_at: string }, []>('SELECT ingested_at FROM events ORDER BY ingested_at DESC LIMIT 1')
      .get()
    return r?.ingested_at ?? null
  }

  /** Count of events ingested today (server-local UTC date), for day-strip. */
  countEventsSince(sinceIso: string): number {
    const r = this.db
      .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM events WHERE ingested_at >= ?')
      .get(sinceIso)
    return r?.n ?? 0
  }

  /** Per-source recent counts + last ingestion, for the Control Center flow
   *  animation (so particles reflect real arrivals, not a fixed rate). */
  recentCountsBySource(sinceIso: string): Array<{ source: string; count: number; lastAt: string }> {
    return this.db
      .query<{ source: string; count: number; lastAt: string }, [string]>(
        'SELECT source, COUNT(*) AS count, MAX(ingested_at) AS lastAt FROM events WHERE ingested_at >= ? GROUP BY source'
      )
      .all(sinceIso)
  }

  /** All-time last ingestion per source — a quiet source still shows "N ч назад" instead of "нет данных". */
  lastIngestedBySource(): Array<{ source: string; lastAt: string }> {
    return this.db
      .query<{ source: string; lastAt: string }, []>(
        'SELECT source, MAX(ingested_at) AS lastAt FROM events GROUP BY source'
      )
      .all()
  }

  /** Date range scan, ts-ascending. */
  eventsBetween(startIso: string, endIso: string, limit = 5000): Event[] {
    const rows = this.db
      .query<EventRow, [string, string, number]>(
        'SELECT * FROM events WHERE ts >= ? AND ts < ? ORDER BY ts ASC LIMIT ?'
      )
      .all(startIso, endIso, limit)
    return rows.map(rowToEvent)
  }

  // -------- facts --------

  /**
   * Insert a fact. If `supersedePrevious` is set, any currently-active fact
   * for the same (entitySlug, factType) is closed (valid_to set to the new
   * fact's valid_from) before the new one is inserted.
   */
  insertFact(input: NewFactInput, supersedePrevious = false): Fact {
    const createdAt = new Date().toISOString()

    if (supersedePrevious && input.entitySlug && input.factType) {
      this.db
        .query(
          `UPDATE facts
             SET valid_to = ?
           WHERE entity_slug = ?
             AND fact_type = ?
             AND valid_to IS NULL
             AND origin IS NULL`
        )
        .run(input.validFrom, input.entitySlug, input.factType)
    }

    const inserted = this.db
      .query<{ id: number }, [string, string | null, string | null, string, string | null, number | null, string, string | null]>(
        `INSERT INTO facts (statement, entity_slug, fact_type, valid_from, source_event_id, confidence, created_at, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id`
      )
      .get(
        input.statement,
        input.entitySlug ?? null,
        input.factType ?? null,
        input.validFrom,
        input.sourceEventId ?? null,
        input.confidence ?? null,
        createdAt,
        input.origin ?? null
      )
    if (!inserted) throw new Error('insertFact: RETURNING returned nothing')

    return {
      id: inserted.id,
      statement: input.statement,
      entitySlug: input.entitySlug ?? null,
      factType: input.factType ?? null,
      validFrom: input.validFrom,
      validTo: null,
      sourceEventId: input.sourceEventId ?? null,
      confidence: input.confidence ?? null,
      createdAt,
      origin: input.origin ?? null,
    }
  }

  /** Facts the user stated or confirmed, newest first: for the given slugs, or the ones tied to no entity. */
  verifiedFacts(slugs: string[] | null, limit = 60): Fact[] {
    if (slugs && slugs.length === 0) return []
    const where = slugs ? `entity_slug IN (${slugs.map(() => '?').join(',')})` : 'entity_slug IS NULL'
    return this.db
      .query<FactRow, (string | number)[]>(
        `SELECT * FROM facts WHERE origin = 'user' AND valid_to IS NULL AND ${where} ORDER BY valid_from DESC LIMIT ?`
      )
      .all(...(slugs ?? []), limit)
      .map(rowToFact)
  }

  /** Every active fact the user stated or confirmed, newest first. */
  allVerifiedFacts(limit = 500): Fact[] {
    return this.db
      .query<FactRow, [number]>(`SELECT * FROM facts WHERE origin = 'user' AND valid_to IS NULL ORDER BY valid_from DESC LIMIT ?`)
      .all(limit)
      .map(rowToFact)
  }

  /** Distinct entity slugs that carry user-confirmed facts. */
  verifiedSlugs(): string[] {
    return this.db
      .query<{ entity_slug: string }, []>(
        `SELECT DISTINCT entity_slug FROM facts WHERE origin = 'user' AND valid_to IS NULL AND entity_slug IS NOT NULL`
      )
      .all()
      .map((r) => r.entity_slug)
  }

  /** Inferred facts for a set of slugs, newest first. */
  inferredFactsFor(slugs: string[], sinceIso: string, limit = 400): Fact[] {
    if (slugs.length === 0) return []
    return this.db
      .query<FactRow, (string | number)[]>(
        `SELECT * FROM facts
          WHERE origin IS NULL AND valid_to IS NULL AND valid_from >= ?
            AND entity_slug IN (${slugs.map(() => '?').join(',')})
          ORDER BY valid_from DESC LIMIT ?`
      )
      .all(sinceIso, ...slugs, limit)
      .map(rowToFact)
  }

  /** Retire one fact (the user removed it). Returns false when it was not active. */
  closeFact(id: number, nowIso: string): boolean {
    const res = this.db.query('UPDATE facts SET valid_to = ? WHERE id = ? AND valid_to IS NULL').run(nowIso, id)
    return Number((res as unknown as { changes?: number }).changes ?? 0) > 0
  }

  /**
   * Mark every currently-active fact for an entity as expired (valid_to=nowIso).
   * Returns the number of facts closed. Used when an external signal (e.g.
   * Mindwtr task moved to done/someday) tells us the fact group is resolved.
   */
  expireFactsForEntity(entitySlug: string, nowIso: string): number {
    const res = this.db
      .query(
        `UPDATE facts
           SET valid_to = ?
         WHERE entity_slug = ?
           AND valid_to IS NULL
           AND origin IS NULL`
      )
      .run(nowIso, entitySlug)
    return Number((res as unknown as { changes?: number }).changes ?? 0)
  }

  /** All currently-active facts for a slug. */
  activeFactsFor(entitySlug: string): Fact[] {
    const rows = this.db
      .query<FactRow, [string]>(
        'SELECT * FROM facts WHERE entity_slug = ? AND valid_to IS NULL ORDER BY valid_from DESC'
      )
      .all(entitySlug)
    return rows.map(rowToFact)
  }

  /** All currently-active facts across all slugs. */
  allActiveFacts(limit = 200): Fact[] {
    const rows = this.db
      .query<FactRow, [number]>(
        'SELECT * FROM facts WHERE valid_to IS NULL ORDER BY valid_from DESC LIMIT ?'
      )
      .all(limit)
    return rows.map(rowToFact)
  }

  /** Facts still in force. A count, not the rows: the dashboard only shows the number. */
  countActiveFacts(): number {
    const r = this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM facts WHERE valid_to IS NULL').get()
    return r?.n ?? 0
  }

  countFacts(): number {
    const r = this.db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM facts').get()
    return r?.n ?? 0
  }

  // -------- daily summary --------

  upsertDailySummary(s: DailySummary, embedding: Float32Array | null): void {
    this.db
      .query(
        `INSERT INTO daily_summary (date, summary, event_count, facts_added, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(date) DO UPDATE SET
           summary = excluded.summary,
           event_count = excluded.event_count,
           facts_added = excluded.facts_added,
           created_at = excluded.created_at`
      )
      .run(s.date, s.summary, s.eventCount, s.factsAdded, s.createdAt)
    if (embedding && this.vecAvailable) {
      try {
        this.db
          .query(
            'INSERT OR REPLACE INTO daily_summary_vec (date, embedding) VALUES (?, ?)'
          )
          .run(s.date, embeddingToBytes(embedding))
      } catch (err) {
        console.error(
          `[memory] daily_summary_vec insert failed for ${s.date}:`,
          (err as Error).message
        )
      }
    }
  }

  getDailySummary(date: string): DailySummary | null {
    const row = this.db
      .query<DailySummaryRow, [string]>('SELECT * FROM daily_summary WHERE date = ?')
      .get(date)
    return row
      ? {
          date: row.date,
          summary: row.summary,
          eventCount: row.event_count,
          factsAdded: row.facts_added,
          createdAt: row.created_at,
        }
      : null
  }

  /** Last N daily summaries, newest first. */
  recentDailySummaries(limit = 7): DailySummary[] {
    const rows = this.db
      .query<DailySummaryRow, [number]>(
        'SELECT * FROM daily_summary ORDER BY date DESC LIMIT ?'
      )
      .all(limit)
    return rows.map((r) => ({
      date: r.date,
      summary: r.summary,
      eventCount: r.event_count,
      factsAdded: r.facts_added,
      createdAt: r.created_at,
    }))
  }
}

// ---------------- row mappers ----------------

function rowToEvent(row: EventRow): Event {
  return {
    id: row.id,
    ts: row.ts,
    source: row.source,
    app: row.app,
    title: row.title,
    body: row.body,
    meta: row.meta ? safeJson(row.meta) : null,
    capturePath: row.capture_path,
    contentHash: row.content_hash,
    ingestedAt: row.ingested_at,
  }
}

function rowToFact(row: FactRow): Fact {
  return {
    id: row.id,
    statement: row.statement,
    entitySlug: row.entity_slug,
    factType: row.fact_type,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    sourceEventId: row.source_event_id,
    confidence: row.confidence,
    createdAt: row.created_at,
    origin: row.origin ?? null,
  }
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
}
