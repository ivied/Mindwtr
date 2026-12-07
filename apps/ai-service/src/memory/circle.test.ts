import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../context-store/db'
import { ChatScope, isOwnChat } from './chat-scope'
import { CircleStore, renderCircleEntry, renderCircleMap } from './circle'
import { HybridRetriever } from './retrieve'
import { MemoryStore } from './store'
import { TaskContextAssembler, renderTaskContext } from './task-context'

const MENU_CHAT = -4000000001
const JOBS_CHAT = -1000000002
const CITY_CHAT = -1000000003

let dbPath: string
let store: MemoryStore
let circle: CircleStore

beforeEach(() => {
  dbPath = join(tmpdir(), `circle-${Date.now()}-${Math.random().toString(36).slice(2)}.db`)
  const { db, vecAvailable } = openDb(dbPath)
  store = new MemoryStore({ db, vecAvailable })
  circle = new CircleStore(db, () => new Date('2026-11-16T12:00:00Z'))
})
afterEach(() => {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
})

let n = 0
const message = (chatId: number, chatTitle: string, senderId: number, body: string, fromSelf = false) =>
  store.insertEvent(
    { id: `m${++n}`, ts: `2026-11-1${n % 6}T10:00:00.000Z`, source: 'telegram_group', app: 'telegram_group', title: '', body, meta: { chatId, chatTitle, senderId, fromSelf } },
    null
  )

const cook = () =>
  circle.save('marko', {
    name: 'Марко',
    role: 'домашний повар',
    sphere: 'Дом',
    aliases: ['Marko'],
    keywords: ['повар'],
    places: [{ where: 'telegram', label: 'группа «Меню на неделю»', id: String(MENU_CHAT) }],
    note: 'Готовит раз в неделю, ставка почасовая.',
    confirmed: true,
  })

describe('the circle', () => {
  it('keeps an entry, changes only the fields sent, and refuses one without a name', () => {
    cook()
    const changed = circle.save('marko', { role: 'повар на дому' })
    expect(changed.role).toBe('повар на дому')
    expect(changed.name).toBe('Марко')
    expect(changed.places[0]).toEqual({ where: 'telegram', label: 'группа «Меню на неделю»', id: String(MENU_CHAT) })
    expect(circle.get('marko')?.confirmed).toBe(true)
    expect(() => circle.save('nobody', { role: 'сантехник' })).toThrow('name')
    expect(() => circle.save('bad slug', { name: 'X' })).toThrow('slug')
    expect(circle.remove('marko')).toBe(true)
    expect(circle.list()).toEqual([])
  })

  it('reads as a map: a line per entry under its sphere, drafts marked', () => {
    cook()
    circle.save('tax', { name: 'Вера', role: 'бухгалтер', sphere: 'Финансы', places: [{ where: 'telegram', label: 'личка', id: '77' }] })
    const map = renderCircleMap(circle.list())
    expect(map).toContain('## Дом\n- Марко (Marko) — домашний повар; Telegram: группа «Меню на неделю» (id -4000000001) [marko]')
    expect(map).toContain('## Финансы\n- Вера — бухгалтер; Telegram: личка (id 77) — не подтверждено [tax]')
    expect(renderCircleMap([])).toBe('')
    expect(renderCircleEntry(circle.get('marko')!)).toContain('Заметка: Готовит раз в неделю')
  })
})

describe('a task that names someone by their role', () => {
  it('is told who that is, where the conversation lives and what memory knows about them', async () => {
    cook()
    // The registrar filed the facts under the spelling it saw in the chat.
    store.insertFact({ statement: 'Marko is waiting for an answer about his rate', entitySlug: 'marko', factType: 'status', validFrom: '2026-11-11T10:00:00Z' })
    const ctx = await new TaskContextAssembler({ store, entities: () => [], circle: () => circle.list(), now: () => new Date('2026-11-15T00:00:00Z') }).assemble(
      'анализ требований зп повара'
    )
    expect(ctx.who.map((w) => [w.entry.slug, w.matched])).toEqual([['marko', 'повар']])
    const block = renderTaskContext(ctx)
    expect(block).toContain('«повар» в задаче — это Марко (Marko) — домашний повар; Telegram: группа «Меню на неделю» (id -4000000001). Готовит раз в неделю')
    expect(block).toContain('Marko is waiting for an answer about his rate')
    expect(block).not.toContain('по реестру')
  })

  it('says nothing about the circle when the task names no one from it', async () => {
    cook()
    const ctx = await new TaskContextAssembler({ store, entities: () => [], circle: () => circle.list() }).assemble('купить билеты на поезд')
    expect(ctx.who).toEqual([])
    expect(renderTaskContext(ctx)).toBe('')
  })
})

describe('own conversations', () => {
  it('counts a group as own when the user takes part in it, not when they asked once in a big chat', () => {
    expect(isOwnChat({ chatId: 1, messages: 200, own: 6, senders: 3 })).toBe(true)
    expect(isOwnChat({ chatId: 2, messages: 2000, own: 13, senders: 76 })).toBe(true)
    expect(isOwnChat({ chatId: 3, messages: 800, own: 1, senders: 312 })).toBe(false)
    expect(isOwnChat({ chatId: 4, messages: 24000, own: 0, senders: 2500 })).toBe(false)
  })

  it('a search limited to them leaves out groups the user only reads', async () => {
    message(MENU_CHAT, 'Меню на неделю', 5, 'если повар нам не врёт, ставка будет выше')
    message(MENU_CHAT, 'Меню на неделю', 1, 'ок, обсудим', true)
    message(JOBS_CHAT, 'Работа в городе', 9, 'Требуется повар в кафе, оплата по договорённости')
    message(JOBS_CHAT, 'Работа в городе', 10, 'Нужен повар на выходные')
    store.insertEvent({ id: 'note', ts: '2026-11-12T10:00:00.000Z', source: 'audio', app: 'audio', title: '', body: 'повар приходит по понедельникам' }, null)

    const scope = new ChatScope(store.db)
    expect(await scope.ownChatIds()).toEqual([MENU_CHAT])
    const retriever = new HybridRetriever(store, null, scope)
    const chats = async (opts: { scope?: 'own' | 'all' }) =>
      (await retriever.retrieve({ query: 'повар', ...opts })).map((h) => (h.meta as { chatTitle?: string } | null)?.chatTitle ?? h.source).sort()
    expect(await chats({ scope: 'own' })).toEqual(['audio', 'Меню на неделю'])
    expect(await chats({})).toEqual(['audio', 'Меню на неделю', 'Работа в городе', 'Работа в городе'])
  })

  it('a chat the circle points to is own even if the user never wrote there', async () => {
    message(CITY_CHAT, 'Дом, подъезд 3', 7, 'завтра отключат воду')
    expect(await new ChatScope(store.db).ownChatIds()).toEqual([])
    circle.save('house', { name: 'Домовой чат', places: [{ where: 'telegram', label: 'группа', id: String(CITY_CHAT) }] })
    expect(await new ChatScope(store.db).ownChatIds()).toEqual([CITY_CHAT])
  })
})
