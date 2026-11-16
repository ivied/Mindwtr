/**
 * A local index of the user's conversations with Claude Code: what they typed
 * and the answer each turn ended with, in one SQLite file on this computer.
 *
 * It is filled from the transcripts Claude Code keeps itself (see
 * readUtterances in session-index.ts) — the same pass picks up new lines of a
 * live session and reads old transcripts for the first time. Claude Code
 * deletes old transcripts; rows here stay.
 *
 *   bun run src/chat-index.ts               one pass, prints what was added
 *   bun run src/chat-index.ts <words>       rows containing the words, newest first
 *
 * The runner makes a pass every few minutes (run.ts). Nothing leaves this
 * computer, so texts are stored as typed, without masking.
 *
 *   CHAT_INDEX_DB      the file (default ~/.local/share/gtd-agents/chat-index.db)
 *   CHAT_INDEX_ROOTS   transcript folders, colon-separated (default
 *                      ~/.claude/projects and, when present, ~/claude-projects-sync)
 */

import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readUtterances } from './session-index'

export const defaultDbPath = (): string => process.env.CHAT_INDEX_DB || join(homedir(), '.local', 'share', 'gtd-agents', 'chat-index.db')

export function defaultRoots(): string[] {
  const set = process.env.CHAT_INDEX_ROOTS
  if (set) return set.split(':').filter(Boolean)
  return [join(homedir(), '.claude', 'projects'), join(homedir(), 'claude-projects-sync')].filter((dir) => existsSync(dir))
}

export function openChatIndex(path = defaultDbPath()): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new Database(path)
  if (path !== ':memory:') chmodSync(path, 0o600)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS messages (
      uuid TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      ts TEXT,
      cwd TEXT,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_session ON messages (session_id, ts);
    CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      offset INTEGER NOT NULL
    );
  `)
  return db
}

/** Reads what is new in every transcript under `roots`. Returns how many rows were added. */
export async function indexChats(db: Database, roots = defaultRoots()): Promise<{ files: number; added: number }> {
  const seen = db.query<{ size: number; mtime_ms: number; offset: number }, [string]>('SELECT size, mtime_ms, offset FROM files WHERE path = ?')
  const insert = db.query('INSERT OR IGNORE INTO messages (uuid, session_id, role, ts, cwd, text) VALUES (?, ?, ?, ?, ?, ?)')
  const mark = db.query('INSERT OR REPLACE INTO files (path, size, mtime_ms, offset) VALUES (?, ?, ?, ?)')
  let files = 0
  let added = 0
  for (const root of roots) {
    for (const project of await readdir(root).catch(() => [] as string[])) {
      const dir = join(root, project)
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (!name.endsWith('.jsonl')) continue
        const file = join(dir, name)
        const info = await stat(file).catch(() => null)
        if (!info) continue
        const known = seen.get(file)
        if (known && known.size === info.size && known.mtime_ms === info.mtimeMs) continue
        try {
          // A file that got shorter was rewritten: read it again from the start (rows are keyed by record id).
          const { utterances, offset } = await readUtterances(file, known && known.offset <= info.size ? known.offset : 0)
          db.transaction(() => {
            for (const u of utterances) added += insert.run(u.uuid, u.sessionId, u.role, u.ts, u.cwd, u.text).changes
            mark.run(file, info.size, info.mtimeMs, offset)
          })()
          files += 1
        } catch {
          // unreadable right now (being replaced by the sync): the next pass takes it
        }
      }
    }
  }
  return { files, added }
}

export interface Hit {
  ts: string | null
  role: string
  session_id: string
  cwd: string | null
  text: string
}

/** Rows containing every word, newest first. */
export function searchChats(db: Database, words: string[], limit = 30): Hit[] {
  const where = words.map(() => "text LIKE ? ESCAPE '\\'").join(' AND ') || '1'
  const args = words.map((word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`)
  return db.query<Hit, string[]>(`SELECT ts, role, session_id, cwd, text FROM messages WHERE ${where} ORDER BY ts DESC LIMIT ${Math.floor(limit)}`).all(...args)
}

if (import.meta.main) {
  const db = openChatIndex()
  const words = process.argv.slice(2)
  if (words.length) {
    for (const hit of searchChats(db, words).reverse()) {
      console.log(`\n── ${hit.ts ?? '?'} · ${hit.role === 'user' ? 'я' : 'Claude'} · ${hit.session_id.slice(0, 8)} · ${hit.cwd ?? ''}\n${hit.text}`)
    }
  } else {
    const { files, added } = await indexChats(db)
    const total = db.query<{ n: number }, []>('SELECT count(*) AS n FROM messages').get()?.n ?? 0
    console.log(`read ${files} transcript(s), added ${added} message(s), ${total} in the index`)
  }
}
