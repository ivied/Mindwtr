/**
 * Where the circle builder gets conversations from.
 *
 *   Telegram  the account's own client: every private chat (the whole
 *             history is there, not only what was captured) and the groups
 *             the user takes part in;
 *   Slack     the captured events: private messages, and what a colleague
 *             writes in the channels the user writes in.
 */
import type { Database } from 'bun:sqlite'
import type { TelegramDialogInfo, TelegramMessageInfo } from '../channels/telegram-user'
import { offThreadAll } from '../context-store/offthread'
import type { CircleSource, Conversation, ConversationRef, ConvMessage, KnownPeople } from './circle-builder'
import { EntityRegistryStore } from './entity-registry-store'
import { entitiesInText, type KnownEntity } from './task-context'

// ---------------------------------------------------------------- Telegram

export interface TelegramReader {
  readonly ready: boolean
  listChats(opts: { query?: string; limit?: number }): Promise<TelegramDialogInfo[]>
  history(chat: number, opts: { limit?: number; beforeId?: number }): Promise<TelegramMessageInfo[]>
}

export interface TelegramSourceOptions {
  /** Groups that count as the user's own (chat-scope.ts). */
  ownGroups: () => Promise<number[]>
  /** How many dialogs to go through, newest first. */
  maxDialogs?: number
  /** Pause between history requests, ms. */
  pauseMs?: number
  sleep?: (ms: number) => Promise<void>
}

const PAGE = 100
const PAGES = 2
/** More people than this talking — a community, not a group to tell people apart in. */
const GROUP_SIZE = 8
const MIN_MESSAGES = 4
/** Telegram's own service notifications. */
const SERVICE_ACCOUNT = 777000

export class TelegramCircleSource implements CircleSource {
  readonly name = 'telegram'
  private kinds = new Map<string, TelegramDialogInfo>()

  constructor(
    private readonly tg: TelegramReader,
    private readonly opts: TelegramSourceOptions
  ) {}

  async list(): Promise<ConversationRef[]> {
    if (!this.tg.ready) return []
    const own = new Set(await this.opts.ownGroups())
    const dialogs = await this.tg.listChats({ limit: this.opts.maxDialogs ?? 800 })
    this.kinds.clear()
    const refs: ConversationRef[] = []
    for (const d of dialogs) {
      const person = d.type === 'user' && d.id > 0 && d.id !== SERVICE_ACCOUNT
      const group = (d.type === 'group' || d.type === 'supergroup') && own.has(d.id)
      if (!person && !group) continue
      const key = person ? `tg:user:${d.id}` : `tg:chat:${d.id}`
      this.kinds.set(key, d)
      refs.push({ key, label: d.title, lastContact: d.lastMessage?.date ?? '' })
    }
    return refs
  }

  async read(ref: ConversationRef): Promise<Conversation | null> {
    const dialog = this.kinds.get(ref.key)
    if (!dialog) return null
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
    const raw: TelegramMessageInfo[] = []
    for (let page = 0; page < PAGES; page++) {
      const batch = await this.tg.history(dialog.id, { limit: PAGE, ...(raw.length ? { beforeId: raw[raw.length - 1]!.id } : {}) })
      await sleep(this.opts.pauseMs ?? 300)
      raw.push(...batch)
      if (batch.length < PAGE) break
    }
    const messages: ConvMessage[] = raw
      .map((m) => ({ date: m.date, from: m.from, fromKey: `tg:user:${m.fromId}`, own: m.outgoing, text: m.text || (m.media ? `[${m.media}]` : '') }))
      .filter((m) => m.text)
      .reverse()
    const theirs = messages.filter((m) => !m.own)
    if (messages.length < MIN_MESSAGES || !theirs.length) return null
    const lastContact = messages[messages.length - 1]!.date
    if (dialog.type === 'user') {
      // One-sided: a broadcast to the user, or the user's unanswered message.
      if (theirs.length === messages.length) return null
      return { ...ref, lastContact, kind: 'person', place: { where: 'telegram', label: 'личка', id: String(dialog.id) }, messages }
    }
    const talking = new Set(theirs.map((m) => m.fromKey)).size
    return {
      ...ref,
      lastContact,
      kind: talking <= GROUP_SIZE ? 'group' : 'community',
      place: { where: 'telegram', label: `группа «${dialog.title}»`, id: String(dialog.id) },
      messages,
    }
  }
}

// ------------------------------------------------------------------- Slack

interface SlackRow {
  source: string
  ts: string
  body: string
  team: string | null
  workspace: string | null
  channel: string | null
  channelName: string | null
  user: string | null
  author: string | null
  self: number | null
}

const SLACK_SQL = `
  SELECT source, ts, body,
         json_extract(meta, '$.teamId') AS team,
         json_extract(meta, '$.workspace') AS workspace,
         json_extract(meta, '$.channelId') AS channel,
         json_extract(meta, '$.channelName') AS channelName,
         json_extract(meta, '$.userId') AS user,
         json_extract(meta, '$.authorName') AS author,
         json_extract(meta, '$.fromSelf') AS self
  FROM events
  WHERE source IN ('slack_dm', 'slack_channel') AND ts >= ?
  ORDER BY ts
`

const USER_ID = /^[UW][A-Z0-9]{6,}$/
const DM_MESSAGES = 110
const CHANNEL_MESSAGES = 60
/** A colleague without a private chat is in the circle when they write this much where the user writes. */
const MIN_CHANNEL_MESSAGES = 15

interface SlackPerson {
  team: string
  workspace: string
  user: string
  names: Map<string, number>
  dm: ConvMessage[]
  dmChannel: string
  dmOwn: number
  dmTheirs: number
  inChannels: Array<ConvMessage & { channel: string; channelName: string }>
}

export class SlackCircleSource implements CircleSource {
  readonly name = 'slack'
  private people = new Map<string, SlackPerson>()

  constructor(
    private readonly db: Database,
    private readonly days = 180,
    private readonly now: () => Date = () => new Date()
  ) {}

  async list(): Promise<ConversationRef[]> {
    const since = new Date(this.now().getTime() - this.days * 86_400_000).toISOString()
    const rows = await offThreadAll<SlackRow>(this.db, SLACK_SQL, [since])
    const userChannels = new Set(rows.filter((r) => r.self && r.channel && r.source === 'slack_channel').map((r) => `${r.team}:${r.channel}`))
    this.people.clear()
    const person = (team: string, workspace: string, user: string): SlackPerson => {
      const key = `slack:${team}:${user}`
      let p = this.people.get(key)
      if (!p) this.people.set(key, (p = { team, workspace, user, names: new Map(), dm: [], dmChannel: '', dmOwn: 0, dmTheirs: 0, inChannels: [] }))
      return p
    }
    for (const r of rows) {
      if (!r.team || !r.channel || !r.body?.trim()) continue
      const workspace = r.workspace ?? ''
      const own = !!r.self
      const isDm = r.source === 'slack_dm' && r.channel.startsWith('D')
      if (isDm) {
        // The channel of a private chat is named by the other side's user id.
        const named = r.channelName && USER_ID.test(r.channelName) ? r.channelName : null
        const other = own ? named : r.user && USER_ID.test(r.user) ? r.user : named
        if (!other) continue
        const p = person(r.team, workspace, other)
        p.dmChannel = r.channel
        if (own) p.dmOwn++
        else {
          p.dmTheirs++
          if (r.author) p.names.set(r.author, (p.names.get(r.author) ?? 0) + 1)
        }
        p.dm.push({ date: r.ts, from: own ? '' : (r.author ?? other), fromKey: own ? '' : `slack:${r.team}:${other}`, own, text: r.body })
      } else if (!own && r.user && USER_ID.test(r.user) && userChannels.has(`${r.team}:${r.channel}`)) {
        const p = person(r.team, workspace, r.user)
        if (r.author) p.names.set(r.author, (p.names.get(r.author) ?? 0) + 1)
        const channelName = r.channelName ?? r.channel
        p.inChannels.push({ date: r.ts, from: r.author ?? r.user, fromKey: `slack:${r.team}:${r.user}`, own: false, text: `(в канале #${channelName}) ${r.body}`, channel: r.channel, channelName })
      }
    }
    const refs: ConversationRef[] = []
    for (const [key, p] of this.people) {
      const twoWay = p.dmOwn > 0 && p.dmTheirs > 0
      if (!twoWay && p.inChannels.length < MIN_CHANNEL_MESSAGES) continue
      const last = [p.dm.at(-1)?.date ?? '', p.inChannels.at(-1)?.date ?? ''].sort().at(-1) ?? ''
      refs.push({ key, label: displayName(p), lastContact: last })
    }
    return refs
  }

  async read(ref: ConversationRef): Promise<Conversation | null> {
    const p = this.people.get(ref.key)
    if (!p) return null
    const name = displayName(p)
    const messages = [...p.dm.slice(-DM_MESSAGES), ...p.inChannels.slice(-CHANNEL_MESSAGES)]
      .map((m) => ({ date: m.date, from: m.own ? '' : name, fromKey: m.fromKey, own: m.own, text: m.text }))
      .sort((a, b) => a.date.localeCompare(b.date))
    if (!messages.some((m) => !m.own)) return null
    const twoWay = p.dmOwn > 0 && p.dmTheirs > 0
    let place = { where: 'slack', label: `${p.workspace}, личка`, id: p.dmChannel }
    if (!twoWay) {
      // No private chat: the channel where they write the most is where to find them.
      const counts = new Map<string, { n: number; name: string }>()
      for (const m of p.inChannels) counts.set(m.channel, { n: (counts.get(m.channel)?.n ?? 0) + 1, name: m.channelName })
      const top = [...counts.entries()].sort((a, b) => b[1].n - a[1].n)[0]
      if (top) place = { where: 'slack', label: `${p.workspace}, канал #${top[1].name}`, id: top[0] }
    }
    return { ...ref, kind: 'person', place, messages }
  }
}

const displayName = (p: SlackPerson): string => [...p.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? p.user

// ------------------------------------------------------------------ memory

/**
 * People memory already has an entity for, by the names a conversation shows.
 * The builder offers them to the model, which says which are the same person:
 * that is how facts memory holds reach the circle entry, and how one person in
 * two services becomes one entry.
 */
export function knownPeopleFrom(db: Database, ttlMs = 10 * 60_000): KnownPeople {
  const registry = new EntityRegistryStore(db)
  let cache: { at: number; people: KnownEntity[]; about: Map<string, string> } | null = null
  const load = () => {
    if (cache && Date.now() - cache.at < ttlMs) return cache
    const entities = registry.list(2, 5000).filter((e) => e.type === 'person')
    const cards = new Map(
      db
        .query<{ slug: string; about: string }, []>("SELECT slug, about FROM entity_cards WHERE type = 'person' AND about <> ''")
        .all()
        .map((r) => [r.slug, r.about])
    )
    cache = {
      at: Date.now(),
      people: entities.map((e) => ({ slug: e.slug, name: e.name, type: 'person', aliases: e.aliases, mentionCount: e.mentionCount })),
      about: new Map(entities.map((e) => [e.slug, [e.description, cards.get(e.slug) ?? ''].filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 420)])),
    }
    return cache
  }
  return (names) => {
    const { people, about } = load()
    return entitiesInText(names.join(' . '), people).map((e) => ({ slug: e.slug, name: e.name, about: about.get(e.slug) ?? '' }))
  }
}
