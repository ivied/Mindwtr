/**
 * Context Store database layer — wraps bun:sqlite + sqlite-vec extension.
 * Owns connection, migrations, schema versioning.
 */

import { Database } from 'bun:sqlite'
import * as sqliteVec from 'sqlite-vec'
import { EMBEDDING_DIMS } from './embeddings'
import { maintainVecTables } from './vec-maintenance'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export type DB = Database

const SCHEMA_VERSION = 11

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS captures (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source_channel TEXT NOT NULL,
  source_meta TEXT,
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  ttl_at TEXT NOT NULL,
  is_pull INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_captures_received_at ON captures(received_at);
CREATE INDEX IF NOT EXISTS idx_captures_content_hash ON captures(content_hash);
CREATE INDEX IF NOT EXISTS idx_captures_ttl_at ON captures(ttl_at);
CREATE INDEX IF NOT EXISTS idx_captures_source_channel ON captures(source_channel);

CREATE VIRTUAL TABLE IF NOT EXISTS captures_fts USING fts5(
  text,
  content='captures',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS captures_fts_ai AFTER INSERT ON captures BEGIN
  INSERT INTO captures_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER IF NOT EXISTS captures_fts_ad AFTER DELETE ON captures BEGIN
  INSERT INTO captures_fts(captures_fts, rowid, text) VALUES('delete', old.rowid, old.text);
END;

-- Proposals: first-class entity for AI-suggested changes (replaces legacy
-- 'proposal-ai'-tagged Mindwtr inbox tasks). See architecture-addendum-
-- proposal-entity-2026-05-05.md.
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,                   -- create|modify|delete|merge|split|move
  target_task_ids TEXT NOT NULL,        -- JSON array of Mindwtr task ids; [] for create
  source_capture_id TEXT REFERENCES captures(id) ON DELETE SET NULL,
  source_agent TEXT NOT NULL,
  status TEXT NOT NULL,                 -- pending|approved|rejected|superseded|stale|expired
  current_payload TEXT NOT NULL,        -- JSON: latest diff/payload (mirrors latest version)
  current_version INTEGER NOT NULL DEFAULT 1,
  origin_snapshot TEXT,                 -- JSON: snapshot of target tasks at creation
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals(status);
CREATE INDEX IF NOT EXISTS idx_proposals_source_agent ON proposals(source_agent);
CREATE INDEX IF NOT EXISTS idx_proposals_created_at ON proposals(created_at);

CREATE TABLE IF NOT EXISTS proposal_versions (
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  payload TEXT NOT NULL,                -- JSON snapshot of payload at this version
  author TEXT NOT NULL,                 -- agent|user
  summary TEXT,                         -- one-liner explaining what changed
  created_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, version)
);

CREATE TABLE IF NOT EXISTS proposal_messages (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                   -- user|agent
  text TEXT NOT NULL,
  ref_version INTEGER,                  -- which version the message refers to
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposal_messages_proposal ON proposal_messages(proposal_id, created_at);

CREATE TABLE IF NOT EXISTS proposal_audit (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  event TEXT NOT NULL,                  -- created|revised|commented|approved|rejected
                                        -- |superseded|stale|expired|applied|apply_failed
  event_meta TEXT,                      -- JSON
  actor TEXT NOT NULL,                  -- agent|user|system
  ts TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposal_audit_proposal ON proposal_audit(proposal_id, ts);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

-- ---------------- Memory module (event+facts) ----------------
-- Distinct from \`captures\` (which is the short-TTL Context Store).
-- Events are long-lived per-capture rows used as the LLM-context corpus.
-- Backfilled once from wiki/captures/**/*.md, then appended at capture time.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,                  -- capture id (HHMMSS-source-<8hex> by convention)
  ts TEXT NOT NULL,                     -- ISO timestamp the capture happened
  source TEXT NOT NULL,                 -- screen|audio
  app TEXT,
  title TEXT,
  body TEXT NOT NULL,                   -- OCR text or transcript (truncated upstream if huge)
  meta TEXT,                            -- JSON: display_index, sent_to_inbox, etc.
  capture_path TEXT,                    -- path to wiki/captures/.../*.md if known
  content_hash TEXT NOT NULL,           -- sha256 of body for dedup
  ingested_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_source_app ON events(source, app);
CREATE INDEX IF NOT EXISTS idx_events_content_hash ON events(content_hash);
-- The status dashboard asks "what arrived lately" and "when did each source
-- last deliver"; without these every such question read all of events.
CREATE INDEX IF NOT EXISTS idx_events_ingested_at ON events(ingested_at);
CREATE INDEX IF NOT EXISTS idx_events_source_ingested ON events(source, ingested_at);

-- FTS over body+title. content='events' keeps storage contentless (no row duplication).
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  title,
  body,
  content='events',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS events_fts_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, title, body) VALUES (new.rowid, COALESCE(new.title, ''), new.body);
END;

CREATE TRIGGER IF NOT EXISTS events_fts_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, title, body) VALUES ('delete', old.rowid, COALESCE(old.title, ''), old.body);
END;

CREATE TRIGGER IF NOT EXISTS events_fts_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, title, body) VALUES ('delete', old.rowid, COALESCE(old.title, ''), old.body);
  INSERT INTO events_fts(rowid, title, body) VALUES (new.rowid, COALESCE(new.title, ''), new.body);
END;

-- Many-to-many: which entities are mentioned in which events. Slug-only
-- pointer so this table doesn't bind us to the wiki .md format — entity
-- definitions stay in wiki/entities/<slug>.md.
CREATE TABLE IF NOT EXISTS event_entities (
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entity_slug TEXT NOT NULL,
  PRIMARY KEY (event_id, entity_slug)
);
CREATE INDEX IF NOT EXISTS idx_event_entities_slug ON event_entities(entity_slug);

-- Facts: typed LLM-extracted statements about an entity with validity
-- windows. valid_to IS NULL → still active. fact_type is free-form (the
-- extractor picks from a hint list: working_on | waiting_on | met_with |
-- knows_about | location | role | status | other) — we don't enforce.
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  statement TEXT NOT NULL,
  entity_slug TEXT,
  fact_type TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  source_event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  confidence REAL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_facts_entity ON facts(entity_slug);
CREATE INDEX IF NOT EXISTS idx_facts_valid_to ON facts(valid_to);

-- One LLM-written summary per calendar day. Embedded for query, but
-- mostly used as a cheap rollup so weekly/monthly context doesn't
-- require pulling thousands of events.
CREATE TABLE IF NOT EXISTS daily_summary (
  date TEXT PRIMARY KEY,                -- YYYY-MM-DD (UTC)
  summary TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  facts_added INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- ---------------- Procedural memory (v4) ----------------
-- Markdown chunks from \`shared-memory/\` (initially OpenClaw's MEMORY.md
-- mirrored via rsync). Each chunk = one section of a source file, indexed
-- for hybrid retrieval and surfaced to the Proposer as KNOWN_PLAYBOOK.
--
-- Idempotent: \`id\` is sha256(source||path||section_index||content), so
-- re-importing an unchanged file is a no-op; replacing content yields a
-- new \`id\` and the stale one is deleted by the reader.
CREATE TABLE IF NOT EXISTS procedural_chunks (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,                 -- 'openclaw' | 'notion' | 'mindwtr-derived' | ...
  path TEXT NOT NULL,                   -- relative path within source root ('MEMORY.md', 'journals/2026-05-14.md')
  section_index INTEGER NOT NULL,       -- 0..N within the file
  section_title TEXT,                   -- '## Slack' / heading text for prompt rendering
  text TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  file_mtime INTEGER NOT NULL,
  indexed_at TEXT NOT NULL,
  -- Phase 0.5 (schema v5): visibility classification.
  -- 'needs-review' — default for new chunks; NOT surfaced to Mindwtr Proposer
  --                  until classifier (heuristic / LLM / user) categorises.
  -- 'universal'    — applies to any assistant acting on Sergey's behalf.
  -- 'openclaw-only'— specific to OpenClaw runtime ([[skill_call]]s, its own
  --                  algorithm, cron job IDs it controls). Hidden from us.
  -- 'mindwtr-only' — added later by Mindwtr-side curation.
  -- 'archived'     — superseded / out-of-date; preserved for audit.
  applies_to TEXT NOT NULL DEFAULT 'needs-review',
  -- 0..1 score updated by usage feedback (Proposer used this rule → user
  -- confirmed/denied). NULL == no signal yet.
  reliability_score REAL,
  -- Provenance of the current classification: 'heuristic' | 'llm' | 'user' | null.
  classified_by TEXT,
  classified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_proc_source ON procedural_chunks(source);
CREATE INDEX IF NOT EXISTS idx_proc_path ON procedural_chunks(source, path);
-- idx_proc_applies_to created via applyAdditiveMigrations() so existing
-- v4 databases get the column added before the index references it.

-- FR89 (Phase 1b.1): which procedural chunks the Proposer cited when it
-- produced a given commitment proposal. Loose coupling — proposal_id is
-- a plain string (proposals live in the same DB but we don't FK so the
-- two subsystems stay independent). On proposal resolution the
-- reliability hook reads this to credit/debit the cited chunks.
CREATE TABLE IF NOT EXISTS procedural_proposal_refs (
  proposal_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_ppr_chunk ON procedural_proposal_refs(chunk_id);

-- FTS5 over section_title + text (lexical channel).
CREATE VIRTUAL TABLE IF NOT EXISTS procedural_chunks_fts USING fts5(
  section_title,
  text,
  content='procedural_chunks',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS procedural_chunks_fts_ai AFTER INSERT ON procedural_chunks BEGIN
  INSERT INTO procedural_chunks_fts(rowid, section_title, text)
  VALUES (new.rowid, COALESCE(new.section_title, ''), new.text);
END;

CREATE TRIGGER IF NOT EXISTS procedural_chunks_fts_ad AFTER DELETE ON procedural_chunks BEGIN
  INSERT INTO procedural_chunks_fts(procedural_chunks_fts, rowid, section_title, text)
  VALUES ('delete', old.rowid, COALESCE(old.section_title, ''), old.text);
END;

CREATE TRIGGER IF NOT EXISTS procedural_chunks_fts_au AFTER UPDATE ON procedural_chunks BEGIN
  INSERT INTO procedural_chunks_fts(procedural_chunks_fts, rowid, section_title, text)
  VALUES ('delete', old.rowid, COALESCE(old.section_title, ''), old.text);
  INSERT INTO procedural_chunks_fts(rowid, section_title, text)
  VALUES (new.rowid, COALESCE(new.section_title, ''), new.text);
END;

-- v7 (Phase 2): task-grounded recording sessions. One row per "user
-- presses 🎙 on task X" session. Captures collected during the session
-- are tagged via source_meta JSON ({recording_session_id, task_id}).
-- After stop the distillation worker reads those captures and writes a
-- playbook chunk to shared-memory/user/recorded/<slug>.md.
CREATE TABLE IF NOT EXISTS recording_sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  task_title TEXT,
  started_at TEXT NOT NULL,
  stopped_at TEXT,
  distillation_status TEXT NOT NULL DEFAULT 'pending',
  distilled_chunk_id TEXT,
  distillation_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_rec_sess_active ON recording_sessions(stopped_at);
CREATE INDEX IF NOT EXISTS idx_rec_sess_task ON recording_sessions(task_id);

-- v8 (glossary decoder ring, writable): user-confirmed (or rejected)
-- decodings of non-person shorthand — project codenames, acronyms, internal
-- terms. Unlike wiki entities / facts (read-only sources the glossary reader
-- also consults), this table is the WRITE side: the onboarding scan proposes
-- candidates, the user confirms/edits/rejects, and confirmed rows feed the
-- KNOWN_GLOSSARY block. rejected rows are remembered so we never re-ask.
CREATE TABLE IF NOT EXISTS glossary (
  slug TEXT PRIMARY KEY,                -- canonical kebab id (slugified term)
  term TEXT NOT NULL,                   -- canonical display form ("Phoenix", "СБП")
  expansion TEXT NOT NULL DEFAULT '',   -- one-line decode; empty until known
  kind TEXT NOT NULL,                   -- project|term|technology|organization
  aliases TEXT NOT NULL DEFAULT '[]',   -- JSON array of alt spellings
  status TEXT NOT NULL DEFAULT 'candidate', -- candidate|confirmed|rejected
  source TEXT NOT NULL DEFAULT 'onboarding', -- onboarding|live|user
  confidence REAL,                      -- extractor confidence for candidates
  mention_count INTEGER NOT NULL DEFAULT 0,
  confirmed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_glossary_status ON glossary(status);

-- v9: entity_registry — clean LLM-curated entity list (handoff-entity-registry).
-- A shadow registry separate from the noisy event_entities/wiki: the
-- EntityRegistrar dedups by meaning (not string heuristics) and assigns type +
-- optional parent for hierarchy. Does NOT replace event_entities (raw mention
-- log stays); this is the canonical "who/what is real" view.
CREATE TABLE IF NOT EXISTS entity_registry (
  slug TEXT PRIMARY KEY,                 -- canonical kebab id
  name TEXT NOT NULL,                    -- display form
  type TEXT NOT NULL,                    -- project|person|organization|technology|topic|hobby
  aliases TEXT NOT NULL DEFAULT '[]',    -- JSON array of alt spellings/slugs folded in
  parent_slug TEXT,                      -- hierarchy: sub-entity → parent (NULL = top-level)
  description TEXT NOT NULL DEFAULT '',  -- one-line discriminator (helps LLM tell entities apart)
  mention_count INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_registry_parent ON entity_registry(parent_slug);
CREATE INDEX IF NOT EXISTS idx_entity_registry_mentions ON entity_registry(mention_count);

-- v10: entity cards + typed facts + glossary questions (data layer v2, validated
-- by the May-July full-history simulation — see handoff-entity-registry.md).
-- Cards accumulate raw signal per window (timeline/open_tasks); About+relations
-- are re-synthesized from the entity's accumulated facts on a cadence.
CREATE TABLE IF NOT EXISTS entity_cards (
  slug TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  open_tasks TEXT NOT NULL DEFAULT '',
  closed_tasks TEXT NOT NULL DEFAULT '',
  timeline TEXT NOT NULL DEFAULT '',
  relations TEXT NOT NULL DEFAULT '',
  facts_at_last_about INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entity_facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  statement TEXT NOT NULL,
  fact_type TEXT NOT NULL,
  confidence REAL,
  window_end TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_facts_slug ON entity_facts(slug);

CREATE TABLE IF NOT EXISTS glossary_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  kind TEXT NOT NULL,
  slugs TEXT NOT NULL DEFAULT '[]',
  window_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
);
CREATE INDEX IF NOT EXISTS idx_glossary_questions_status ON glossary_questions(status);

-- Cursor for the entity pipeline background job (single row per job name).
CREATE TABLE IF NOT EXISTS job_cursors (
  job TEXT PRIMARY KEY,
  cursor TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- v11: user "не предлагай такое" mute rules. Created from a rejected card;
-- the commitment pipeline checks new proposals against these before writing.
-- keywords = JSON array of normalized title words; a proposal is muted when
-- source_channel matches (or rule channel is NULL = any) and enough rule
-- keywords appear in its title (see mute-rules.ts for the match logic).
CREATE TABLE IF NOT EXISTS proposal_mute_rules (
  id TEXT PRIMARY KEY,
  source_channel TEXT,
  keywords TEXT NOT NULL,
  sample_title TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`

const VEC_SCHEMA_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS captures_vec USING vec0(
  capture_id TEXT PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIMS}]
);

-- Memory module: parallel vec table for events. Keyed by events.id so
-- joins are direct. sqlite-vec's vec0 doesn't support FKs, so we rely
-- on application-level cleanup (events ON DELETE → also remove vec row).
CREATE VIRTUAL TABLE IF NOT EXISTS events_vec USING vec0(
  event_id TEXT PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIMS}]
);

-- And one over daily_summary.summary so weekly/monthly context lookups
-- can pull summary rows by semantic similarity.
CREATE VIRTUAL TABLE IF NOT EXISTS daily_summary_vec USING vec0(
  date TEXT PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIMS}]
);

-- Procedural memory vector channel. Keyed by procedural_chunks.id so
-- joins are direct. App-level cleanup keeps it consistent (DELETE on
-- procedural_chunks → also DELETE the vec row).
CREATE VIRTUAL TABLE IF NOT EXISTS procedural_chunks_vec USING vec0(
  chunk_id TEXT PRIMARY KEY,
  embedding FLOAT[${EMBEDDING_DIMS}]
);
`

export interface OpenDbResult {
  db: DB
  vecAvailable: boolean
}

/**
 * bun:sqlite is synchronous: a slow statement stops every request. Log the
 * ones that take long, and let a worker thread name the one that is still
 * running, so a stall can be traced to its query.
 */
function logSlowStatements(db: Database): void {
  const limitMs = Number(process.env.SQLITE_SLOW_MS ?? 1000)
  if (!(limitMs > 0)) return
  const probe = db.query('SELECT 1')
  const proto = Object.getPrototypeOf(probe) as Record<string, unknown>
  probe.finalize()
  if ((proto as { __slowLogged?: boolean }).__slowLogged) return
  Object.defineProperty(proto, '__slowLogged', { value: true })

  const shared = new SharedArrayBuffer(16 + 480)
  const started = new Float64Array(shared, 0, 1)
  const length = new Int32Array(shared, 8, 1)
  const text = new Uint8Array(shared, 16)
  const encoder = new TextEncoder()
  try {
    const worker = new Worker(new URL('./sql-watchdog.worker.ts', import.meta.url).href)
    worker.postMessage({ shared, limitMs: Math.max(5000, limitMs) })
    ;(worker as { unref?: () => void }).unref?.()
  } catch (err) {
    console.warn('[context-store] sql watchdog not started:', (err as Error).message)
  }

  const sqlOf = (statement: unknown): string =>
    String((statement as { toString?: () => string })?.toString?.() ?? '').replace(/\s+/g, ' ')
  let depth = 0
  const timed = <T>(label: string, sql: () => string, run: () => T): T => {
    const outer = depth++ === 0
    if (outer) {
      length[0] = encoder.encodeInto(`${label}: ${sql()}`.slice(0, 470), text).written
      started[0] = Date.now()
    }
    const t0 = performance.now()
    try {
      return run()
    } finally {
      depth--
      if (outer) started[0] = 0
      const ms = performance.now() - t0
      if (ms >= limitMs) console.warn(`[slow-sql] ${Math.round(ms)}ms ${label}: ${sql().slice(0, 300)}`)
    }
  }

  for (const method of ['all', 'get', 'run', 'values']) {
    const original = proto[method] as ((...a: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') continue
    proto[method] = function (this: unknown, ...args: unknown[]) {
      return timed(method, () => sqlOf(this), () => original.apply(this, args))
    }
  }
  const dbProto = Object.getPrototypeOf(db) as Record<string, unknown>
  for (const method of ['exec', 'run']) {
    const original = dbProto[method] as ((...a: unknown[]) => unknown) | undefined
    if (typeof original !== 'function') continue
    dbProto[method] = function (this: unknown, ...args: unknown[]) {
      return timed(`db.${method}`, () => String(args[0] ?? '').replace(/\s+/g, ' '), () => original.apply(this, args))
    }
  }
}

/**
 * Open and initialize the context store DB. Returns the connection plus a flag
 * indicating whether sqlite-vec loaded (false → vector search disabled, FTS still works).
 */
export interface OpenDbOptions {
  /**
   * Rebuild the vector tables when they need it (default). A second process on
   * the same file passes false: the rebuild is one long write, and only one of
   * them should start it.
   */
  maintainVec?: boolean
}

export function openDb(dbPath: string, options: OpenDbOptions = {}): OpenDbResult {
  mkdirSync(dirname(dbPath), { recursive: true })
  // enableLoadExtension is required for sqlite-vec
  const db = new Database(dbPath, { create: true })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  // Wait up to 5s for a competing writer instead of failing instantly with
  // SQLITE_BUSY. Cheap insurance against transient lock contention.
  db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Number(process.env.SQLITE_BUSY_MS ?? 5000))}`)
  // synchronous=FULL: fsync the WAL on every commit. The default in WAL mode
  // is NORMAL, which can leave the DB inconsistent on an unclean stop. The DB
  // lives on a Docker volume backed by virtiofs (Colima), where mmap/fsync
  // semantics are weaker — FULL trades a little write throughput for durability.
  db.exec('PRAGMA synchronous = FULL')
  // The default page cache is 2 MB, far too small for a DB of several GB.
  // Vector scans (the event vectors alone are ~2 GB) do not run on this
  // connection at all: see offthread.ts.
  db.exec(`PRAGMA cache_size = -${Math.max(2000, Number(process.env.SQLITE_CACHE_KB ?? 400_000))}`)
  logSlowStatements(db)

  let vecAvailable = false
  try {
    sqliteVec.load(db)
    vecAvailable = true
  } catch (err) {
    console.warn(
      '[context-store] sqlite-vec failed to load — vector search disabled, FTS only:',
      (err as Error).message
    )
  }

  db.exec(SCHEMA_SQL)
  if (vecAvailable) {
    db.exec(VEC_SCHEMA_SQL)
    if (options.maintainVec !== false) maintainVecTables(db)
  }
  applyAdditiveMigrations(db)

  recordMigration(db, SCHEMA_VERSION)
  return { db, vecAvailable }
}

function recordMigration(db: DB, version: number): void {
  db.run(
    'INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)',
    [version, new Date().toISOString()]
  )
}

/**
 * Apply idempotent ALTER TABLE migrations for already-existing databases.
 * `CREATE TABLE IF NOT EXISTS` in SCHEMA_SQL only fires on fresh DBs — when
 * we add columns to an existing table, we need explicit ALTERs guarded by
 * PRAGMA table_info checks.
 */
function applyAdditiveMigrations(db: DB): void {
  // v5: procedural_chunks gains applies_to + reliability_score + classified_by + classified_at.
  // facts.origin — 'user' marks a fact the user stated or confirmed. Those are
  // never superseded or expired by anything inferred from captured events.
  const factCols = db
    .query<{ name: string }, []>('PRAGMA table_info(facts)')
    .all()
    .map((c) => c.name)
  if (factCols.length && !factCols.includes('origin')) db.run('ALTER TABLE facts ADD COLUMN origin TEXT')

  const cols = db
    .query<{ name: string }, []>("PRAGMA table_info(procedural_chunks)")
    .all()
    .map((r) => r.name)
  if (!cols.includes('applies_to')) {
    db.run(
      "ALTER TABLE procedural_chunks ADD COLUMN applies_to TEXT NOT NULL DEFAULT 'needs-review'"
    )
  }
  if (!cols.includes('reliability_score')) {
    db.run('ALTER TABLE procedural_chunks ADD COLUMN reliability_score REAL')
  }
  if (!cols.includes('classified_by')) {
    db.run('ALTER TABLE procedural_chunks ADD COLUMN classified_by TEXT')
  }
  if (!cols.includes('classified_at')) {
    db.run('ALTER TABLE procedural_chunks ADD COLUMN classified_at TEXT')
  }
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_proc_applies_to ON procedural_chunks(applies_to)'
  )

  // v6 (FR89): proposal→chunk citation table. CREATE TABLE IF NOT EXISTS
  // in SCHEMA_SQL only fires on fresh DBs; run it here too so existing
  // v5 databases get the table + index.
  db.run(
    `CREATE TABLE IF NOT EXISTS procedural_proposal_refs (
       proposal_id TEXT NOT NULL,
       chunk_id TEXT NOT NULL,
       recorded_at TEXT NOT NULL,
       PRIMARY KEY (proposal_id, chunk_id)
     )`
  )
  db.run(
    'CREATE INDEX IF NOT EXISTS idx_ppr_chunk ON procedural_proposal_refs(chunk_id)'
  )

  // v7: recording_sessions for task-grounded playbook capture (Phase 2).
  db.run(
    `CREATE TABLE IF NOT EXISTS recording_sessions (
       id TEXT PRIMARY KEY,
       task_id TEXT NOT NULL,
       task_title TEXT,
       started_at TEXT NOT NULL,
       stopped_at TEXT,
       distillation_status TEXT NOT NULL DEFAULT 'pending',
       distilled_chunk_id TEXT,
       distillation_error TEXT
     )`
  )
  db.run('CREATE INDEX IF NOT EXISTS idx_rec_sess_active ON recording_sessions(stopped_at)')
  db.run('CREATE INDEX IF NOT EXISTS idx_rec_sess_task ON recording_sessions(task_id)')

  // v8: writable glossary table. CREATE TABLE IF NOT EXISTS in SCHEMA_SQL only
  // fires on fresh DBs; run it here too so existing v7 databases get it.
  db.run(
    `CREATE TABLE IF NOT EXISTS glossary (
       slug TEXT PRIMARY KEY,
       term TEXT NOT NULL,
       expansion TEXT NOT NULL DEFAULT '',
       kind TEXT NOT NULL,
       aliases TEXT NOT NULL DEFAULT '[]',
       status TEXT NOT NULL DEFAULT 'candidate',
       source TEXT NOT NULL DEFAULT 'onboarding',
       confidence REAL,
       mention_count INTEGER NOT NULL DEFAULT 0,
       confirmed_at TEXT,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`
  )
  db.run('CREATE INDEX IF NOT EXISTS idx_glossary_status ON glossary(status)')

  // v9: entity_registry — clean LLM-curated entity list. CREATE TABLE IF NOT
  // EXISTS in SCHEMA_SQL only fires on fresh DBs; run it here too so existing
  // v8 databases get it.
  db.run(
    `CREATE TABLE IF NOT EXISTS entity_registry (
       slug TEXT PRIMARY KEY,
       name TEXT NOT NULL,
       type TEXT NOT NULL,
       aliases TEXT NOT NULL DEFAULT '[]',
       parent_slug TEXT,
       description TEXT NOT NULL DEFAULT '',
       mention_count INTEGER NOT NULL DEFAULT 0,
       first_seen TEXT NOT NULL,
       last_seen TEXT NOT NULL,
       updated_at TEXT NOT NULL
     )`
  )
  db.run('CREATE INDEX IF NOT EXISTS idx_entity_registry_parent ON entity_registry(parent_slug)')
  db.run('CREATE INDEX IF NOT EXISTS idx_entity_registry_mentions ON entity_registry(mention_count)')

  // v11: proposal mute rules ("не предлагай такое"). Run here too so existing
  // v10 databases get the table.
  db.run(
    `CREATE TABLE IF NOT EXISTS proposal_mute_rules (
       id TEXT PRIMARY KEY,
       source_channel TEXT,
       keywords TEXT NOT NULL,
       sample_title TEXT NOT NULL,
       created_at TEXT NOT NULL
     )`
  )
}
