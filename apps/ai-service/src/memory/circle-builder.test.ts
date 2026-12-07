import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TelegramDialogInfo, TelegramMessageInfo } from '../channels/telegram-user'
import { openDb } from '../context-store/db'
import { CircleStore, findInCircle, renderCircleMap } from './circle'
import { CircleBuilder, foldObservations, slugFor, type CircleSource, type Conversation, type ConvMessage, type Observation } from './circle-builder'
import { SlackCircleSource, TelegramCircleSource } from './circle-sources'
import { MemoryStore } from './store'

const NOW = new Date('2026-11-20T12:00:00Z')

let dbPath: string
let memory: MemoryStore
let store: CircleStore

beforeEach(() => {
  dbPath = join(tmpdir(), `circle-builder-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  const { db, vecAvailable } = openDb(dbPath)
  memory = new MemoryStore({ db, vecAvailable })
  store = new CircleStore(db, () => NOW)
})
afterEach(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
})

const msg = (day: number, from: string, fromKey: string, text: string, own = false): ConvMessage => ({
  date: `2026-11-${String(day).padStart(2, '0')}T10:00:00.000Z`,
  from,
  fromKey,
  own,
  text,
})

const MENU: Conversation = {
  key: 'tg:chat:-500',
  label: 'Меню на неделю',
  lastContact: '2026-11-16T10:00:00.000Z',
  kind: 'group',
  place: { where: 'telegram', label: 'группа «Меню на неделю»', id: '-500' },
  messages: [
    msg(14, 'Marko', 'tg:user:11', 'Меню на четверг: борщ, котлеты, пюре'),
    msg(14, 'Вера', 'tg:user:12', 'давай без пюре'),
    msg(15, '', '', 'ок, и купи ещё овощей', true),
    msg(16, 'Marko', 'tg:user:11', 'продукты 40, работа 4 часа'),
  ],
}
const VERA: Conversation = {
  key: 'tg:user:12',
  label: 'Вера',
  lastContact: '2026-11-18T10:00:00.000Z',
  kind: 'person',
  place: { where: 'telegram', label: 'личка', id: '12' },
  messages: [msg(17, 'Вера', 'tg:user:12', 'заберёшь детей?'), msg(17, '', '', 'да', true), msg(18, 'Вера', 'tg:user:12', 'спасибо'), msg(18, 'Вера', 'tg:user:12', 'купи хлеб')],
}

const source = (convs: Conversation[], reads: string[] = []): CircleSource => ({
  name: 'fake',
  list: async () => convs.map(({ key, label, lastContact }) => ({ key, label, lastContact })),
  read: async (ref) => {
    reads.push(ref.key)
    return convs.find((c) => c.key === ref.key) ?? null
  },
})

/** A model that answers from a table keyed by the conversation's label. */
const model = (answers: Record<string, unknown>, calls: string[] = []) => ({
  chatCompletion: async (req: { messages: Array<{ content: string | null }> }) => {
    const prompt = req.messages[1]!.content ?? ''
    const label = /Название в сервисе: (.*)/.exec(prompt)![1]!
    calls.push(label)
    if (!(label in answers)) throw new Error('503 upstream is down')
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function' as const, function: { name: 'save_circle_profile', arguments: JSON.stringify(answers[label]) } }] }, finish_reason: 'tool_calls' }] }
  },
})

const ANSWERS = {
  'Меню на неделю': {
    skip: false,
    sphere: 'Дом и семья',
    summary: 'согласование меню с поваром',
    people: [
      { id: 'P1', name: 'Марко', role: 'домашний повар, готовит раз в неделю', keywords: ['повар', 'готовка'], note: 'Присылает расчёт после готовки.', same_as: [], sure: true },
      { id: 'P2', name: 'Вера', role: 'участвует в выборе меню', keywords: [], note: '', same_as: [], sure: false },
    ],
  },
  Вера: { skip: false, sphere: 'Дом и семья', summary: 'семья', people: [{ id: 'P1', name: 'Вера', role: 'жена', keywords: ['жена'], note: '', same_as: [], sure: true }] },
}

const builder = (sources: CircleSource[], answers: Record<string, unknown>, calls: string[] = []) =>
  new CircleBuilder({ db: memory.db, store, llm: model(answers, calls) as never, sources, now: () => NOW, log: () => {}, sleep: async () => {} })

describe('a run of the builder', () => {
  it('drafts an entry per person: the role from where they talk the most, every place they are met', async () => {
    const status = await builder([source([MENU, VERA])], ANSWERS).start()
    expect(status).toMatchObject({ state: 'done', listed: 2, read: 2, profiled: 2, failed: 0, created: 2, entries: 2 })

    const cook = store.get('marko')!
    expect(cook).toMatchObject({ name: 'Марко', role: 'домашний повар, готовит раз в неделю', sphere: 'Дом и семья', confirmed: false, messages: 2 })
    expect(cook.aliases).toEqual(['Marko'])
    expect(cook.keywords).toEqual(['повар', 'готовка'])
    expect(cook.keys).toEqual(['tg:user:11'])
    expect(cook.places).toEqual([{ where: 'telegram', label: 'группа «Меню на неделю»', id: '-500' }])

    // Three messages in the private chat against one in the group: the private chat says who she is.
    const wife = store.get('vera')!
    expect(wife.role).toBe('жена')
    expect(wife.places.map((p) => p.id)).toEqual(['12', '-500'])
    expect(wife.lastContact).toBe('2026-11-18T10:00:00.000Z')

    expect(findInCircle(store.list(), 'зп повара').map((e) => e.slug)).toEqual(['marko'])
  })

  it('reads again only what changed, and leaves what the user confirmed in their words', async () => {
    const reads: string[] = []
    await builder([source([MENU, VERA], reads)], ANSWERS).start()
    store.save('marko', { role: 'наш повар', confirmed: true })

    reads.length = 0
    const later = { ...MENU, lastContact: '2026-11-19T10:00:00.000Z', messages: [...MENU.messages, msg(19, 'Marko', 'tg:user:11', 'со следующей недели ставка выше')] }
    const status = await builder([source([later, VERA], reads)], {
      ...ANSWERS,
      'Меню на неделю': { ...ANSWERS['Меню на неделю'], people: [{ id: 'P1', name: 'Марко', role: 'повар, поднимает ставку', keywords: ['повар'], note: '', same_as: [], sure: true }] },
    }).start()
    expect(reads).toEqual(['tg:chat:-500'])
    expect(status).toMatchObject({ fresh: 1, read: 1, created: 0 })
    expect(store.get('marko')).toMatchObject({ role: 'наш повар', confirmed: true, lastContact: '2026-11-19T10:00:00.000Z', messages: 3 })
  })

  it('tries a conversation again next time when the model could not be reached', async () => {
    const calls: string[] = []
    const first = await builder([source([MENU, VERA])], { Вера: ANSWERS['Вера'] }, calls).start()
    expect(first).toMatchObject({ profiled: 1, failed: 1, entries: 1 })
    expect(calls.filter((c) => c === 'Меню на неделю').length).toBe(4)
    const second = await builder([source([MENU, VERA])], ANSWERS).start()
    expect(second).toMatchObject({ fresh: 1, read: 1, profiled: 1, failed: 0, entries: 2 })
  })

  it('keeps out what the model calls not a person of the circle, and what the source refuses', async () => {
    const bot: Conversation = { ...VERA, key: 'tg:user:99', label: 'Доставка', messages: VERA.messages.map((m) => ({ ...m, fromKey: m.own ? '' : 'tg:user:99' })) }
    const gone = { key: 'tg:user:77', label: 'Кто-то', lastContact: '2026-11-01T00:00:00.000Z' }
    const src: CircleSource = { name: 'fake', list: async () => [bot, gone], read: async (ref) => (ref.key === bot.key ? bot : null) }
    const status = await builder([src], { Доставка: { skip: true, skip_reason: 'бот доставки', sphere: 'Другое', summary: '', people: [] } }).start()
    expect(status).toMatchObject({ read: 2, notCircle: 1, skippedByModel: 1, entries: 0 })
  })
})

describe('folding', () => {
  const person = (key: string, convKey: string, name: string, sameAs: string[], weight: number, where: string): Observation => ({
    key: convKey,
    kind: 'person',
    label: name,
    place: { where, label: 'личка', id: convKey },
    lastContact: '2026-11-10T00:00:00.000Z',
    skip: false,
    skipReason: '',
    sphere: 'Работа — команда',
    summary: '',
    keywords: [],
    people: [{ key, handle: name, name, role: 'ведёт выплаты', keywords: [], note: '', sameAs, sure: true, weight }],
    messages: weight,
  })

  it('makes one entry of a person memory knows as the same in two services, and never merges by first name', () => {
    const entries = foldObservations([
      person('tg:user:1', 'tg:user:1', 'Лена', ['lena-orlova'], 40, 'telegram'),
      person('slack:T1:U1', 'slack:T1:U1', 'lena', ['lena-orlova'], 90, 'slack'),
      person('tg:user:2', 'tg:user:2', 'Лена', [], 10, 'telegram'),
    ])
    expect(entries.length).toBe(2)
    expect(entries[0]).toMatchObject({ name: 'lena', messages: 130 })
    expect(entries[0]!.keys).toEqual(['slack:T1:U1', 'registry:lena-orlova', 'tg:user:1'])
    expect(entries[0]!.places.map((p) => p.where)).toEqual(['slack', 'telegram'])
  })

  it('a community is an entry of its own', () => {
    const club: Observation = { ...person('x', 'tg:chat:-9', 'Беговой клуб', [], 0, 'telegram'), kind: 'community', people: [], summary: 'беговой клуб: забеги по выходным', keywords: ['бег'], messages: 200 }
    expect(foldObservations([club])).toEqual([expect.objectContaining({ name: 'Беговой клуб', role: 'беговой клуб: забеги по выходным', sphere: 'Сообщества', keywords: ['бег'], keys: ['tg:chat:-9'] })])
  })

  it('drops a word that several entries share: it identifies none of them', () => {
    const dev = (n: number, words: string[]): Observation => {
      const o = person(`tg:user:${n}`, `tg:user:${n}`, `Имя${n} Фамилия${n}`, [], 10, 'telegram')
      o.people[0]!.keywords = words
      return o
    }
    const entries = foldObservations([dev(1, ['ios', 'дизайнер']), dev(2, ['ios']), dev(3, ['ios'])])
    expect(entries.map((e) => e.keywords)).toEqual([['дизайнер'], [], []])
  })

  it('names entries in Latin and keeps the names apart', () => {
    expect(slugFor('Анна Петрова', () => false)).toBe('anna-petrova')
    expect(slugFor('Анна', (s) => s === 'anna')).toBe('anna-2')
    expect(slugFor('🦞', () => false)).toBe('entry')
  })
})

describe('the map', () => {
  it('shows those the user deals with now and points to the rest', () => {
    for (let i = 0; i < 5; i++) store.save(`old-${i}`, { name: `Давний ${i}`, role: 'знакомый', lastContact: '2026-01-01T00:00:00.000Z', messages: 400 })
    store.save('cook', { name: 'Марко', role: 'повар', keywords: ['повар'], lastContact: '2026-11-16T00:00:00.000Z', messages: 30 })
    store.save('pinned', { name: 'Тётя', role: 'тётя', pinned: true, lastContact: '2025-01-01T00:00:00.000Z' })
    const map = renderCircleMap(store.list(), NOW, 3)
    expect(map).toContain('Марко — повар')
    expect(map).toContain('Тётя — тётя')
    expect(map.match(/Давний/g)?.length).toBe(1)
    expect(map).toContain('В справочнике ещё 4')
  })
})

describe('sources', () => {
  const dialog = (id: number, type: TelegramDialogInfo['type'], title: string): TelegramDialogInfo => ({ id, type, title, username: null, unread: 0, muted: false, archived: false, lastMessage: null })
  const tgMsg = (id: number, chatId: number, fromId: number, text: string, outgoing = false): TelegramMessageInfo => ({ id, date: `2026-11-10T10:00:0${id % 10}.000Z`, chatId, chatTitle: '', from: `u${fromId}`, fromId, outgoing, text, replyTo: null, media: null })

  it('Telegram: private chats with an exchange and own groups; not bots, broadcasts or unanswered messages', async () => {
    const histories: Record<number, TelegramMessageInfo[]> = {
      1: [tgMsg(4, 1, 1, 'd'), tgMsg(3, 1, 0, 'c', true), tgMsg(2, 1, 1, 'b'), tgMsg(1, 1, 1, 'a')],
      2: [tgMsg(4, 2, 2, 'promo'), tgMsg(3, 2, 2, 'promo'), tgMsg(2, 2, 2, 'promo'), tgMsg(1, 2, 2, 'promo')],
      [-10]: [tgMsg(4, -10, 5, 'x'), tgMsg(3, -10, 6, 'y'), tgMsg(2, -10, 0, 'z', true), tgMsg(1, -10, 5, 'w')],
    }
    const src = new TelegramCircleSource(
      {
        ready: true,
        listChats: async () => [dialog(1, 'user', 'Анна'), dialog(2, 'user', 'Рассылка'), dialog(3, 'bot', 'Бот'), dialog(-10, 'group', 'Семья'), dialog(-20, 'supergroup', 'Барахолка'), dialog(-30, 'channel', 'Новости')],
        history: async (chat) => histories[chat] ?? [],
      },
      { ownGroups: async () => [-10], pauseMs: 0, sleep: async () => {} }
    )
    const refs = await src.list()
    expect(refs.map((r) => r.key)).toEqual(['tg:user:1', 'tg:user:2', 'tg:chat:-10'])
    const anna = await src.read(refs[0]!)
    expect(anna).toMatchObject({ kind: 'person', place: { where: 'telegram', label: 'личка', id: '1' } })
    expect(anna!.messages.map((m) => m.text)).toEqual(['a', 'b', 'c', 'd'])
    expect(await src.read(refs[1]!)).toBeNull()
    expect(await src.read(refs[2]!)).toMatchObject({ kind: 'group', place: { label: 'группа «Семья»', id: '-10' } })
  })

  it('Slack: a colleague is the private chat with them plus what they write where the user writes', async () => {
    let n = 0
    const slack = (source: string, channel: string, channelName: string, user: string, author: string, body: string, fromSelf = false) =>
      memory.insertEvent(
        { id: `s${++n}`, ts: `2026-11-1${n % 9}T0${n % 9}:00:00.000Z`, source, app: source, title: '', body, meta: { teamId: 'T1', workspace: 'Studio', channelId: channel, channelName, userId: user, authorName: author, fromSelf } },
        null
      )
    slack('slack_dm', 'D1', 'U0000001', 'U0000001', 'lena', 'счёт готов')
    slack('slack_dm', 'D1', 'U0000001', 'U0000000', 'me', 'спасибо', true)
    slack('slack_channel', 'C1', 'pm', 'U0000000', 'me', 'всем привет', true)
    slack('slack_channel', 'C1', 'pm', 'U0000001', 'lena', 'отчёт за неделю')
    slack('slack_channel', 'C1', 'pm', 'U0000002', 'oleg', 'ок')
    slack('slack_channel', 'C9', 'random', 'U0000003', 'ivan', 'мем')

    const src = new SlackCircleSource(memory.db, 180, () => NOW)
    const refs = await src.list()
    expect(refs.map((r) => [r.key, r.label])).toEqual([['slack:T1:U0000001', 'lena']])
    const conv = await src.read(refs[0]!)
    expect(conv).toMatchObject({ kind: 'person', place: { where: 'slack', label: 'Studio, личка', id: 'D1' } })
    expect(conv!.messages.map((m) => m.text).sort()).toEqual(['(в канале #pm) отчёт за неделю', 'спасибо', 'счёт готов'])
  })
})
