import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb, type DB } from '../context-store/db'
import type { LLMClient } from '../ai/client'
import { ProposalStore } from './store'
import { AnsweredSweeper, excerpt } from './answered-sweep'

let dir: string
let db: DB
let store: ProposalStore
let seq = 0

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gtd-answered-'))
  db = openDb(join(dir, 'test.db')).db
  store = new ProposalStore(db)
  seq = 0
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

function addCapture(
  channel: string,
  capturedAt: string,
  text: string,
  meta: Record<string, unknown>
): string {
  const id = `cap-${++seq}`
  db.run(
    `INSERT INTO captures (id, text, source_channel, source_meta, captured_at, received_at, content_hash, ttl_at, is_pull)
     VALUES (?, ?, ?, ?, ?, ?, ?, '2099-01-01T00:00:00.000Z', 1)`,
    [id, text, channel, JSON.stringify(meta), capturedAt, capturedAt, `hash-${id}`]
  )
  return id
}

function createCard(sourceCaptureId: string | null, title = 'Reply to Alice about the estimate') {
  return store.create({
    type: 'create',
    targetTaskIds: [],
    sourceAgent: 'commitment-detector',
    sourceCaptureId,
    payload: { kind: 'create', task: { title, metadata: { ai_what: 'Alice asked for the estimate' } } },
  })
}

function fakeLlm(verdict: string, confidence: number) {
  const requests: string[] = []
  const llm = {
    chatCompletion: async (req: { messages: Array<{ content: string }> }) => {
      requests.push(req.messages[1].content)
      return {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  function: {
                    name: 'judge_completion',
                    arguments: JSON.stringify({
                      verdict,
                      confidence,
                      evidence_quote: 'sent you the estimate',
                      reasoning: 'the user answered in the same chat',
                    }),
                  },
                },
              ],
            },
          },
        ],
      }
    },
  } as unknown as LLMClient
  return { llm, requests }
}

const DM = { teamId: 'T1', channelId: 'D1' }

describe('AnsweredSweeper', () => {
  it('closes a card the user answered in the chat it came from', async () => {
    const source = addCapture('slack_dm', '2026-05-10T10:00:00.000Z', 'Can you send the estimate?', {
      ...DM,
      authorName: 'Alice',
      fromSelf: false,
    })
    addCapture('slack_dm', '2026-05-10T10:30:00.000Z', 'sent you the estimate', { ...DM, fromSelf: true })
    const card = createCard(source)
    const { llm, requests } = fakeLlm('done', 0.9)

    const result = await new AnsweredSweeper({ db, store, llm }).run()

    expect(result).toMatchObject({ scanned: 1, candidates: 1, judged: 1, closed: [card.id], errors: 0 })
    expect(store.get(card.id)!.status).toBe('rejected')
    const row = store.auditLog(card.id).find((a) => a.event === 'rejected')!
    expect(row.actor).toBe('system')
    expect(row.eventMeta).toMatchObject({ kind: 'already-done', auto: 'answered-in-chat', confidence: 0.9 })
    expect(requests[0]).toContain('Alice: Can you send the estimate?')
    expect(requests[0]).toContain('USER: sent you the estimate')
  })

  it('does not ask the judge when the user wrote nothing afterwards', async () => {
    const source = addCapture('slack_dm', '2026-05-10T10:00:00.000Z', 'Can you send the estimate?', {
      ...DM,
      fromSelf: false,
    })
    addCapture('slack_dm', '2026-05-10T09:00:00.000Z', 'earlier message', { ...DM, fromSelf: true })
    addCapture('slack_dm', '2026-05-10T11:00:00.000Z', 'ping', { ...DM, fromSelf: false })
    const card = createCard(source)
    const { llm, requests } = fakeLlm('done', 0.9)

    const result = await new AnsweredSweeper({ db, store, llm }).run()

    expect(result).toMatchObject({ candidates: 0, judged: 0, closed: [] })
    expect(requests).toHaveLength(0)
    expect(store.get(card.id)!.status).toBe('pending')
  })

  it('ignores what the user wrote in another chat or another workspace', async () => {
    const source = addCapture('slack_dm', '2026-05-10T10:00:00.000Z', 'Can you send the estimate?', {
      ...DM,
      fromSelf: false,
    })
    addCapture('slack_dm', '2026-05-10T10:30:00.000Z', 'sent', { teamId: 'T1', channelId: 'D2', fromSelf: true })
    addCapture('slack_dm', '2026-05-10T10:31:00.000Z', 'sent', { teamId: 'T2', channelId: 'D1', fromSelf: true })
    addCapture('telegram_user_dm', '2026-05-10T10:32:00.000Z', 'sent', { chatId: 7, fromSelf: true })
    createCard(source)
    const { llm, requests } = fakeLlm('done', 0.9)

    const result = await new AnsweredSweeper({ db, store, llm }).run()

    expect(result).toMatchObject({ candidates: 0, judged: 0 })
    expect(requests).toHaveLength(0)
  })

  it('matches Telegram chats by their numeric id', async () => {
    const source = addCapture('telegram_user_dm', '2026-05-10T10:00:00.000Z', 'When are you coming?', {
      chatId: 42,
      fromSelf: false,
    })
    addCapture('telegram_user_dm', '2026-05-10T10:05:00.000Z', 'at six', { chatId: 42, fromSelf: true })
    const card = createCard(source)

    const result = await new AnsweredSweeper({ db, store, llm: fakeLlm('done', 0.95).llm }).run()

    expect(result!.closed).toEqual([card.id])
  })

  it('leaves the card when the judge is not confident or says not done', async () => {
    const source = addCapture('slack_dm', '2026-05-10T10:00:00.000Z', 'Can you send the estimate?', {
      ...DM,
      fromSelf: false,
    })
    addCapture('slack_dm', '2026-05-10T10:30:00.000Z', 'will look tomorrow', { ...DM, fromSelf: true })
    const card = createCard(source)

    const unsure = await new AnsweredSweeper({ db, store, llm: fakeLlm('done', 0.6).llm }).run()
    expect(unsure).toMatchObject({ judged: 1, closed: [] })
    const notDone = await new AnsweredSweeper({ db, store, llm: fakeLlm('not_done', 0.95).llm }).run()
    expect(notDone).toMatchObject({ judged: 1, closed: [] })
    expect(store.get(card.id)!.status).toBe('pending')
  })

  it('skips cards from screen and audio, and cards whose source message is gone', async () => {
    // A purged capture leaves the card with source_capture_id = NULL (ON DELETE SET NULL).
    const screen = addCapture('screen_capture', '2026-05-10T10:00:00.000Z', 'chat window', { app: 'Browser' })
    addCapture('screen_capture', '2026-05-10T10:30:00.000Z', 'sent', { app: 'Browser', fromSelf: true })
    createCard(screen)
    createCard(null)
    const { llm, requests } = fakeLlm('done', 0.9)

    const result = await new AnsweredSweeper({ db, store, llm }).run()

    expect(result).toMatchObject({ scanned: 2, candidates: 0, judged: 0, closed: [] })
    expect(requests).toHaveLength(0)
  })

  it('judges a card again only after the user writes something newer', async () => {
    const source = addCapture('slack_dm', '2026-05-10T10:00:00.000Z', 'Can you send the estimate?', {
      ...DM,
      fromSelf: false,
    })
    addCapture('slack_dm', '2026-05-10T10:30:00.000Z', 'will look tomorrow', { ...DM, fromSelf: true })
    createCard(source)
    const { llm, requests } = fakeLlm('not_done', 0.9)
    const sweeper = new AnsweredSweeper({ db, store, llm })

    await sweeper.run()
    await sweeper.run()
    expect(requests).toHaveLength(1)

    addCapture('slack_dm', '2026-05-11T09:00:00.000Z', 'sent you the estimate', { ...DM, fromSelf: true })
    await sweeper.run()
    expect(requests).toHaveLength(2)
  })
})

describe('excerpt', () => {
  const line = (n: number, fromSelf = false) => ({
    capturedAt: `2026-05-10T10:${String(n).padStart(2, '0')}:00.000Z`,
    text: `m${n}`,
    fromSelf,
    author: 'someone',
  })

  it('keeps each of the user\'s lines with the two lines before it', () => {
    const later = [line(1), line(2), line(3), line(4), line(5, true), line(6), line(7), line(8, true)]
    expect(excerpt(later, 15).map((l) => l.text)).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm8'])
  })

  it('stops after maxOwn of the user\'s lines', () => {
    const later = [line(1, true), line(2), line(3), line(4), line(5, true)]
    expect(excerpt(later, 1).map((l) => l.text)).toEqual(['m1'])
  })
})
