/**
 * Answered-sweep — closes a pending create-suggestion on its own when the user
 * has already dealt with it in the very conversation it came from.
 *
 * Most suggestions are "reply to …" / "confirm to …" noticed in a Slack or
 * Telegram message, and the user usually answers there long before they open
 * the suggestions list. Such a card is closed as `already-done` by the system.
 *
 * It is deliberately narrower than DoneSweeper (done-audit.ts), which only
 * flags: a card is closed here only when
 *   - it came from a chat message (Slack / Telegram), not from screen or audio;
 *   - the user wrote in that same conversation after that message;
 *   - the judge, shown only that conversation, says the user's own messages
 *     settle the card, with high confidence.
 * Everything else stays pending for the user to decide.
 */

import type { DB } from '../context-store/db'
import type { LLMClient } from '../ai/client'
import type { ProposalStore } from './store'
import type { ProposalRecord } from './types'
import type { CreatePayload } from './payloads'
import { AUDIT_TOOL, parseJudgement, type Judgement } from './done-audit'

/** Where the chat id lives in a capture's source_meta, per channel. */
const CHAT_ID_PATH: Record<string, string> = {
  slack_dm: '$.channelId',
  slack_channel: '$.channelId',
  telegram_user_dm: '$.chatId',
  telegram_group: '$.chatId',
  // A mail thread is the conversation: the user's reply in it answers the letter.
  email: '$.threadId',
}

const SYSTEM_PROMPT = `You check whether the user has already dealt with a pending to-do inside the
conversation it came from.

You get the task, the message that produced it, and what was written in the
same conversation afterwards. Lines marked USER were written by the user.

Rules:
- "done" when the USER's later lines carry the task out: the answer,
  confirmation or decision the task asks for has been given, or the USER
  reports the action as completed ("отправил", "оплатил", "sent it", "готово").
- A task of the form "wait for X" is done when X arrived in the conversation
  and the USER reacted to it.
- A reply that only postpones ("посмотрю завтра", "will check later") is NOT done.
- A USER line about a different topic is NOT done.
- When the task needs an action outside the conversation (pay, fix, deploy,
  send a file), a reply counts only if it reports that action as completed.
- Other people's lines are context, never completion by themselves.
- evidence_quote: the USER line that settles it, verbatim.
- A false "done" makes the user lose a real task. When in doubt: unclear.`

interface CaptureRow {
  id: string
  text: string
  source_channel: string
  source_meta: string | null
  captured_at: string
}

interface ChatLine {
  capturedAt: string
  text: string
  fromSelf: boolean
  author: string
}

export interface AnsweredSweepConfig {
  /** Minimum judge confidence to close a card. */
  minConfidence?: number
  /** Max pending cards looked at per run. */
  limit?: number
  /** Max judge calls per run. */
  maxJudged?: number
  /** Max of the user's own later messages shown to the judge. */
  maxOwnMessages?: number
}

export interface AnsweredSweepDeps {
  db: DB
  store: ProposalStore
  llm: LLMClient
}

export interface AnsweredSweepResult {
  /** Pending cards looked at. */
  scanned: number
  /** Cards from a chat where the user wrote afterwards. */
  candidates: number
  /** Judge calls made. */
  judged: number
  /** Ids of the cards closed as already-done. */
  closed: string[]
  errors: number
}

export class AnsweredSweeper {
  private running = false
  /**
   * Per card: timestamp of the user's latest message already shown to the
   * judge. A card is judged again only when the user wrote something newer.
   */
  private judgedUpTo = new Map<string, string>()

  constructor(
    private deps: AnsweredSweepDeps,
    private config: AnsweredSweepConfig = {}
  ) {}

  /** One pass over the pending cards. Returns null when a pass is already running. */
  async run(): Promise<AnsweredSweepResult | null> {
    if (this.running) return null
    this.running = true
    const result: AnsweredSweepResult = { scanned: 0, candidates: 0, judged: 0, closed: [], errors: 0 }
    try {
      const cards = this.deps.store.listPending({
        type: 'create',
        sourceAgent: 'commitment-detector',
        limit: this.config.limit ?? 500,
      })
      result.scanned = cards.length
      const pendingIds = new Set(cards.map((c) => c.id))
      for (const id of this.judgedUpTo.keys()) {
        if (!pendingIds.has(id)) this.judgedUpTo.delete(id)
      }

      for (const card of cards) {
        if (result.judged >= (this.config.maxJudged ?? 40)) break
        try {
          const thread = this.loadThread(card)
          if (!thread) continue
          const lastOwn = thread.later.filter((l) => l.fromSelf).at(-1)
          if (!lastOwn) continue
          result.candidates++
          if ((this.judgedUpTo.get(card.id) ?? '') >= lastOwn.capturedAt) continue

          const judgement = await this.judge(card, thread.source, thread.later)
          result.judged++
          this.judgedUpTo.set(card.id, lastOwn.capturedAt)

          if (
            judgement.verdict === 'done' &&
            judgement.confidence >= (this.config.minConfidence ?? 0.8) &&
            this.close(card.id, judgement)
          ) {
            result.closed.push(card.id)
          }
        } catch (err) {
          result.errors++
          console.warn(
            `[answered-sweep] ${card.id.slice(0, 8)} failed: ${(err as Error).message}`
          )
        }
      }
      return result
    } finally {
      this.running = false
    }
  }

  /** The message the card came from and what followed in the same chat. */
  private loadThread(card: ProposalRecord): { source: ChatLine; later: ChatLine[] } | null {
    if (!card.sourceCaptureId) return null
    const source = this.deps.db
      .query<CaptureRow, [string]>(
        `SELECT id, text, source_channel, source_meta, captured_at FROM captures WHERE id = ?`
      )
      .get(card.sourceCaptureId)
    if (!source) return null
    const path = CHAT_ID_PATH[source.source_channel]
    if (!path) return null
    const meta = parseMeta(source.source_meta)
    const chatId = meta[path.slice(2)]
    if (typeof chatId !== 'string' && typeof chatId !== 'number') return null

    const rows = this.deps.db
      .query<CaptureRow, [string, string, string, string | number]>(
        `SELECT id, text, source_channel, source_meta, captured_at
         FROM captures
         WHERE source_channel = ?
           AND captured_at > ?
           AND json_extract(source_meta, ?) = ?
         ORDER BY captured_at ASC
         LIMIT 2000`
      )
      .all(source.source_channel, source.captured_at, path, chatId)
      // Slack channel ids are unique per workspace, not globally.
      .filter((r) => parseMeta(r.source_meta).teamId === meta.teamId)

    return { source: toLine(source), later: rows.map(toLine) }
  }

  private async judge(card: ProposalRecord, source: ChatLine, later: ChatLine[]): Promise<Judgement> {
    const payload = card.currentPayload as CreatePayload
    const taskMeta = (payload.task.metadata ?? {}) as Record<string, unknown>
    const title = payload.task.title || String(taskMeta.ai_what ?? '')
    const what = typeof taskMeta.ai_what === 'string' ? taskMeta.ai_what : ''

    const response = await this.deps.llm.chatCompletion({
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content:
            `TASK:\n${title}\n${what}\n\n` +
            `MESSAGE IT CAME FROM:\n${formatLine(source)}\n\n` +
            `SAME CONVERSATION AFTERWARDS:\n${excerpt(later, this.config.maxOwnMessages ?? 15)
              .map(formatLine)
              .join('\n')}`,
        },
      ],
      tools: [AUDIT_TOOL],
      tool_choice: 'required',
      max_tokens: 1200,
    })
    return parseJudgement(response.choices[0]?.message?.tool_calls?.[0]?.function.arguments)
  }

  private close(proposalId: string, judgement: Judgement): boolean {
    const current = this.deps.store.get(proposalId)
    if (!current || current.status !== 'pending') return false
    this.deps.store.transition(proposalId, 'rejected', 'system', {
      kind: 'already-done',
      auto: 'answered-in-chat',
      confidence: judgement.confidence,
      evidence: judgement.evidence.slice(0, 200),
      reasoning: judgement.reasoning.slice(0, 300),
    })
    return true
  }
}

/**
 * The lines shown to the judge: each of the user's own messages with the two
 * lines before it, in order. A busy channel can put hundreds of unrelated
 * lines between the request and the answer; those are left out.
 */
export function excerpt(later: ChatLine[], maxOwn: number): ChatLine[] {
  const keep = new Set<number>()
  let own = 0
  for (let i = 0; i < later.length && own < maxOwn; i++) {
    if (!later[i].fromSelf) continue
    own++
    for (let j = Math.max(0, i - 2); j <= i; j++) keep.add(j)
  }
  return later.filter((_, i) => keep.has(i))
}

function parseMeta(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function toLine(row: CaptureRow): ChatLine {
  const meta = parseMeta(row.source_meta)
  return {
    capturedAt: row.captured_at,
    text: row.text,
    fromSelf: meta.fromSelf === true,
    author: typeof meta.authorName === 'string' ? meta.authorName : 'someone',
  }
}

function formatLine(line: ChatLine): string {
  const who = line.fromSelf ? 'USER' : line.author
  return `[${line.capturedAt}] ${who}: ${line.text.slice(0, 500)}`
}
