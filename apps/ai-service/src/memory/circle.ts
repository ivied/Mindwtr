/**
 * The user's circle — "who is who": the people and places the user actually
 * deals with, one row each: who it is to the user (the role) and where the
 * conversation with them lives.
 *
 * Search answers "which messages contain these words". A task like "зп повара"
 * asks something else: who is the cook, and where do we talk to him. Nothing in
 * the messages says that — the cook's chat is called «Меню на неделю», and
 * he never calls himself a cook there. So this is kept as a directory, not
 * searched for:
 *
 *   level 0  the whole map, a line per entry — goes into every task
 *            (renderCircleMap);
 *   level 1  one entry with its note — on request (renderCircleEntry), and
 *            unfolded in the task block when the task names the entry;
 *   level 2  the conversation itself — the place the entry points to.
 *
 * Rows are the user's: drafted from the chats they write in, corrected and
 * confirmed by them. Nothing here is rewritten by the entity registrar.
 */
import type { Database } from 'bun:sqlite'

export interface CirclePlace {
  /** The service: 'telegram', 'slack', 'email', 'whatsapp', … */
  where: string
  /** What it is called there: "группа «Меню на неделю»", "личка". */
  label: string
  /** The id to open it by (a Telegram chat id, a Slack channel id); '' when there is none. */
  id: string
}

export interface CircleEntry {
  slug: string
  name: string
  /** Who this is to the user: "домашний повар", "бухгалтер по монотрибуто". */
  role: string
  /** The part of life it belongs to: "Дом и семья", an agency, a client. */
  sphere: string
  /** Other spellings of the name. Facts in memory filed under them belong to this entry. */
  aliases: string[]
  /** Words a task may call the entry by instead of the name: "повар", "готовка". */
  keywords: string[]
  places: CirclePlace[]
  /** Terms, habits, what to keep in mind. Shown at level 1 only. */
  note: string
  /** false — drafted automatically and not yet looked at by the user. */
  confirmed: boolean
  updatedAt: string
}

export type CircleInput = Partial<Omit<CircleEntry, 'slug' | 'updatedAt'>>

const SCHEMA = `
CREATE TABLE IF NOT EXISTS circle (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  sphere TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  keywords TEXT NOT NULL DEFAULT '[]',
  places TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  confirmed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`

interface Row {
  slug: string
  name: string
  role: string
  sphere: string
  aliases: string
  keywords: string
  places: string
  note: string
  confirmed: number
  updated_at: string
}

const MAX_ENTRIES = 150
const MAX_LIST = 12

export const isCircleSlug = (slug: string): boolean => /^[\p{L}\p{N}][\p{L}\p{N}-]{1,59}$/u.test(slug)

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '')

const words = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.map((v) => text(v, 80)).filter(Boolean))].slice(0, MAX_LIST) : []

const places = (value: unknown): CirclePlace[] =>
  (Array.isArray(value) ? value : [])
    .map((p) => {
      const o = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>
      return { where: text(o.where, 30).toLowerCase(), label: text(o.label, 160), id: text(typeof o.id === 'number' ? String(o.id) : o.id, 80) }
    })
    .filter((p) => p.where && (p.label || p.id))
    .slice(0, MAX_LIST)

const parse = <T>(json: string, fallback: T): T => {
  try {
    return JSON.parse(json) as T
  } catch {
    return fallback
  }
}

const fromRow = (r: Row): CircleEntry => ({
  slug: r.slug,
  name: r.name,
  role: r.role,
  sphere: r.sphere,
  aliases: words(parse(r.aliases, [])),
  keywords: words(parse(r.keywords, [])),
  places: places(parse(r.places, [])),
  note: r.note,
  confirmed: !!r.confirmed,
  updatedAt: r.updated_at,
})

export class CircleStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => Date = () => new Date()
  ) {
    db.exec(SCHEMA)
  }

  /** Every entry, grouped the way the map shows them: by sphere, then by name. */
  list(): CircleEntry[] {
    return this.db
      .query<Row, []>(`SELECT * FROM circle ORDER BY sphere = '', sphere COLLATE NOCASE, name COLLATE NOCASE LIMIT ${MAX_ENTRIES}`)
      .all()
      .map(fromRow)
  }

  get(slug: string): CircleEntry | null {
    const row = this.db.query<Row, [string]>('SELECT * FROM circle WHERE slug = ?').get(slug)
    return row ? fromRow(row) : null
  }

  /**
   * Creates the entry or changes the fields that were sent; the rest keep
   * their values. A new entry needs a name.
   */
  save(slug: string, input: CircleInput): CircleEntry {
    if (!isCircleSlug(slug)) throw new Error('slug: буквы, цифры и дефис, от 2 до 60 знаков')
    const prior = this.get(slug)
    const has = (key: keyof CircleInput) => input[key] !== undefined
    const next: CircleEntry = {
      slug,
      name: has('name') ? text(input.name, 120) : (prior?.name ?? ''),
      role: has('role') ? text(input.role, 200) : (prior?.role ?? ''),
      sphere: has('sphere') ? text(input.sphere, 60) : (prior?.sphere ?? ''),
      aliases: has('aliases') ? words(input.aliases) : (prior?.aliases ?? []),
      keywords: has('keywords') ? words(input.keywords) : (prior?.keywords ?? []),
      places: has('places') ? places(input.places) : (prior?.places ?? []),
      note: has('note') ? text(input.note, 1500) : (prior?.note ?? ''),
      confirmed: has('confirmed') ? input.confirmed === true : (prior?.confirmed ?? false),
      updatedAt: this.now().toISOString(),
    }
    if (!next.name) throw new Error('name: у записи должно быть имя')
    this.db
      .query(
        `INSERT INTO circle (slug, name, role, sphere, aliases, keywords, places, note, confirmed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(slug) DO UPDATE SET name = excluded.name, role = excluded.role, sphere = excluded.sphere,
           aliases = excluded.aliases, keywords = excluded.keywords, places = excluded.places, note = excluded.note,
           confirmed = excluded.confirmed, updated_at = excluded.updated_at`
      )
      .run(
        slug,
        next.name,
        next.role,
        next.sphere,
        JSON.stringify(next.aliases),
        JSON.stringify(next.keywords),
        JSON.stringify(next.places),
        next.note,
        next.confirmed ? 1 : 0,
        next.updatedAt
      )
    return next
  }

  remove(slug: string): boolean {
    return this.db.query('DELETE FROM circle WHERE slug = ?').run(slug).changes > 0
  }
}

/**
 * Telegram chats the circle names as places. Read straight from the table so
 * the chat scope does not need a store; [] when the table is not there yet.
 */
export function circleTelegramChatIds(db: Database): number[] {
  try {
    const rows = db.query<{ places: string }, []>("SELECT places FROM circle WHERE places LIKE '%telegram%'").all()
    const ids = rows.flatMap((r) => places(parse(r.places, [])).filter((p) => p.where === 'telegram').map((p) => Number(p.id)))
    return [...new Set(ids.filter((n) => Number.isSafeInteger(n) && n !== 0))]
  } catch {
    return []
  }
}

const SERVICE: Record<string, string> = { telegram: 'Telegram', slack: 'Slack', email: 'почта', whatsapp: 'WhatsApp' }

export const placeLine = (p: CirclePlace): string =>
  `${SERVICE[p.where] ?? p.where}${p.label ? `: ${p.label}` : ''}${p.id ? ` (id ${p.id})` : ''}`

const who = (e: CircleEntry): string => `${e.name}${e.aliases.length ? ` (${e.aliases.slice(0, 2).join(', ')})` : ''}`

/** One line of the map: the person, who they are to the user, where the conversation is. */
export function circleLine(e: CircleEntry): string {
  const where = e.places.map(placeLine).join('; ')
  return `${who(e)}${e.role ? ` — ${e.role}` : ''}${where ? `; ${where}` : ''}${e.confirmed ? '' : ' — не подтверждено'}`
}

/** Level 0: the whole map as an agent reads it at the start of a task. '' when the circle is empty. */
export function renderCircleMap(entries: CircleEntry[]): string {
  if (!entries.length) return ''
  const lines = [
    '# Кто есть кто',
    'Люди и чаты, с которыми пользователь действительно имеет дело: человек — кто он пользователю — где с ним переписка. ' +
      'Роль или имя из задачи сначала найди здесь: это ответ на «кто это и где с ним говорят», поиск для этого не нужен — открой указанный чат и читай. ' +
      'Строки с пометкой «не подтверждено» собраны автоматически: сверь по чату, прежде чем на них опираться. ' +
      'Подробнее об одной записи: GET $AI_SERVICE_URL/v1/circle/<метка в квадратных скобках>.',
  ]
  let sphere: string | null = null
  for (const e of entries) {
    if (e.sphere !== sphere) {
      sphere = e.sphere
      lines.push('', `## ${sphere || 'Остальное'}`)
    }
    lines.push(`- ${circleLine(e)} [${e.slug}]`)
  }
  return lines.join('\n')
}

/** Level 1: one entry in full. */
export function renderCircleEntry(e: CircleEntry): string {
  return [
    `${who(e)}${e.role ? ` — ${e.role}` : ''} [${e.slug}]${e.confirmed ? '' : ' — не подтверждено пользователем'}`,
    e.sphere ? `Сфера: ${e.sphere}` : '',
    e.places.length ? `Где переписка: ${e.places.map(placeLine).join('; ')}` : 'Где переписка: не указано',
    e.keywords.length ? `Как называют в задачах: ${e.keywords.join(', ')}` : '',
    e.note ? `Заметка: ${e.note}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}
