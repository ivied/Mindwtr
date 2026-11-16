/**
 * Which Telegram groups are the user's own conversations.
 *
 * Most of what the account's client captures is groups the user only reads:
 * marketplaces, job boards, city chats. A search for the user's cook over all
 * of it returns cook vacancies. So a search can be limited to the user's own
 * conversations — everything that is not a Telegram group, plus the groups
 * the user takes part in:
 *
 *   - they wrote there, and the group is small or they wrote more than a
 *     couple of times (one question in a city chat does not make it theirs);
 *   - or the circle names the chat as the place to talk to someone.
 *
 * The list is recomputed from the events once an hour, off the main thread:
 * it is one pass over the Telegram events and takes a few seconds.
 */
import type { Database } from 'bun:sqlite'
import { offThreadAll } from '../context-store/offthread'
import { circleTelegramChatIds } from './circle'

export interface ChatStat {
  chatId: number
  messages: number
  /** Messages written by the user. */
  own: number
  senders: number
}

const SMALL_GROUP = 50
const REGULAR = 3

export const isOwnChat = (s: ChatStat): boolean => s.own >= 1 && (s.senders <= SMALL_GROUP || s.own >= REGULAR)

const STATS_SQL = `
  SELECT json_extract(meta, '$.chatId') AS chatId,
         COUNT(*) AS messages,
         SUM(CASE WHEN json_extract(meta, '$.fromSelf') THEN 1 ELSE 0 END) AS own,
         COUNT(DISTINCT json_extract(meta, '$.senderId')) AS senders
  FROM events
  WHERE source = 'telegram_group'
  GROUP BY 1
`

export class ChatScope {
  private cache: { at: number; ids: number[] } | null = null
  private inflight: Promise<number[]> | null = null

  constructor(
    private readonly db: Database,
    private readonly ttlMs = 60 * 60_000
  ) {}

  /**
   * Ids of the Telegram groups that count as the user's own. Never throws.
   * Only the very first call waits for the pass over the events; later ones
   * get the list they had while a fresh one is computed. The chats the circle
   * names are read every time, so a new entry counts at once.
   */
  async ownChatIds(): Promise<number[]> {
    const fresh = this.cache && Date.now() - this.cache.at < this.ttlMs
    if (!fresh) this.inflight ??= this.compute().finally(() => (this.inflight = null))
    const byActivity = this.cache ? this.cache.ids : await this.inflight!
    return [...new Set([...byActivity, ...circleTelegramChatIds(this.db)])]
  }

  private async compute(): Promise<number[]> {
    try {
      const stats = await offThreadAll<ChatStat>(this.db, STATS_SQL, [])
      const ids = stats.filter(isOwnChat).map((s) => Number(s.chatId))
      this.cache = { at: Date.now(), ids: ids.filter((n) => Number.isSafeInteger(n)) }
    } catch (err) {
      console.warn('[memory:chat-scope] could not list own chats:', (err as Error).message)
      this.cache = { at: Date.now(), ids: this.cache?.ids ?? [] }
    }
    return this.cache.ids
  }
}

/** A condition on `events` that keeps the user's own conversations. The ids are numbers and go in as literals. */
export function ownEventsClause(ownChatIds: number[]): string {
  const ids = ownChatIds.filter((n) => Number.isSafeInteger(n))
  if (!ids.length) return "events.source <> 'telegram_group'"
  return `(events.source <> 'telegram_group' OR json_extract(events.meta, '$.chatId') IN (${ids.join(',')}))`
}
