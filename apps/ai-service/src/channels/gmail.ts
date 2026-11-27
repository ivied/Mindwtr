/**
 * Gmail adapter — the user's mail as one more capture source.
 *
 * Polls each connected mailbox through the Gmail API with read-only access and
 * hands every new message to the capture sink as an `email` capture: incoming
 * mail AND the user's own sent mail (fromSelf=true is completion evidence, as
 * with Slack and Telegram). Nothing is ever sent, labelled or marked as read.
 *
 * Everything is read except spam and drafts. A draft is left out because it is
 * not a letter yet: every autosave is a new copy, and as the user's own text it
 * would count as a reply that was never sent. Notifications and receipts are
 * flagged `automated` for the Proposer — a bill to pay arrives as one. Mail
 * from the Promotions / Social / Forums tabs (`bulk`) and deleted mail
 * (`trashed`) is kept for memory and search only: the capture sink does not
 * look for tasks in it.
 *
 * The checkpoint is the time of the newest message handled, kept per mailbox
 * in the channel state file. The first poll of a mailbox looks a few days back.
 */

import type { Channel, CaptureSink } from './types'
import type { CapturedItem } from '../capture/normalizer'
import { GmailAuthError, GmailTokenSource, type Fetch, type GmailAccount, type GmailOAuthClient } from './gmail-auth'

const API = 'https://gmail.googleapis.com/gmail/v1/users/me'

export interface GmailConfig {
  client: GmailOAuthClient
  accounts: GmailAccount[]
  pollIntervalMs?: number
  /** Extra Gmail search terms added to every poll. */
  query?: string
  /** How far back the first poll of a mailbox looks. Default 2 days. */
  backfillMs?: number
  /** Longer bodies are cut. Default 4000. */
  maxBodyChars?: number
  /** Capture the user's own sent mail. Default true. */
  captureOutgoing?: boolean
  /** Messages handled per mailbox per poll; the rest wait for the next one. Default 200. */
  maxPerPoll?: number
}

interface StateStore {
  get(key: string): Promise<string | null>
  set(key: string, iso: string): Promise<void>
}

export interface GmailHeader {
  name: string
  value: string
}

export interface GmailPart {
  mimeType?: string
  filename?: string
  headers?: GmailHeader[]
  body?: { size?: number; data?: string; attachmentId?: string }
  parts?: GmailPart[]
}

export interface GmailMessage {
  id: string
  threadId: string
  labelIds?: string[]
  snippet?: string
  /** Epoch milliseconds, as a string. */
  internalDate?: string
  payload?: GmailPart
}

export interface MailAddress {
  name: string
  email: string
}

// ── Parsing ─────────────────────────────────────────────────────────────────

function decodeBytes(bytes: Uint8Array, charset: string): string {
  const declared = charset.trim().toLowerCase() || 'utf-8'
  // Mail systems often declare iso-8859-1 and send UTF-8. Accented text in a
  // single-byte charset is practically never valid UTF-8, so when the bytes
  // decode as UTF-8 they are UTF-8.
  if (declared !== 'utf-8' && declared !== 'utf8' && bytes.some((b) => b > 0x7f)) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      // Really is the declared charset.
    }
  }
  try {
    return new TextDecoder(declared).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** RFC 2047 encoded words in a header value: `=?UTF-8?B?…?=`, `=?iso-8859-1?Q?…?=`. */
export function decodeMimeWords(value: string): string {
  return value
    // Whitespace between two encoded words is not part of the text.
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (whole, charset: string, enc: string, data: string) => {
      try {
        if (enc.toLowerCase() === 'b') return decodeBytes(Buffer.from(data, 'base64'), charset)
        const bytes: number[] = []
        for (let i = 0; i < data.length; i++) {
          const ch = data[i]!
          if (ch === '_') bytes.push(0x20)
          else if (ch === '=' && /^[0-9a-fA-F]{2}$/.test(data.slice(i + 1, i + 3))) {
            bytes.push(parseInt(data.slice(i + 1, i + 3), 16))
            i += 2
          } else bytes.push(ch.charCodeAt(0))
        }
        return decodeBytes(Uint8Array.from(bytes), charset)
      } catch {
        return whole
      }
    })
}

/** `"Doe, Jane" <jane@x>, bob@y` → the two addresses. Groups and comments are not handled. */
export function parseAddressList(value: string | undefined): MailAddress[] {
  if (!value) return []
  const chunks: string[] = []
  let current = ''
  let quoted = false
  let angle = 0
  for (const ch of value) {
    if (ch === '"') quoted = !quoted
    else if (!quoted && ch === '<') angle++
    else if (!quoted && ch === '>') angle = Math.max(0, angle - 1)
    if (ch === ',' && !quoted && angle === 0) {
      chunks.push(current)
      current = ''
    } else current += ch
  }
  chunks.push(current)

  const out: MailAddress[] = []
  for (const chunk of chunks) {
    const raw = chunk.trim()
    if (!raw) continue
    const m = /^(.*)<([^<>]+)>\s*$/.exec(raw)
    const email = (m ? m[2]! : raw).trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) continue
    const name = m ? decodeMimeWords(m[1]!.trim().replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1')).trim() : ''
    out.push({ name, email })
  }
  return out
}

export function headerValue(part: GmailPart | undefined, name: string): string {
  const wanted = name.toLowerCase()
  return part?.headers?.find((h) => h.name.toLowerCase() === wanted)?.value ?? ''
}

const ENTITIES: Record<string, string> = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1>/gi, ' ')
    // The quoted original of a reply: Gmail wraps it, most clients use <blockquote>.
    .replace(/<blockquote\b[\s\S]*$/i, ' ')
    .replace(/<div class="gmail_quote\b[\s\S]*$/i, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (whole, n: string) => ENTITIES[n.toLowerCase()] ?? whole)
}

function partText(part: GmailPart): string {
  const data = part.body?.data
  if (!data) return ''
  const charset = /charset="?([^";\s]+)"?/i.exec(headerValue(part, 'Content-Type'))?.[1] ?? 'utf-8'
  return decodeBytes(Buffer.from(data, 'base64url'), charset)
}

function findPart(part: GmailPart | undefined, mimeType: string): GmailPart | null {
  if (!part) return null
  // An attached .txt or .html is not the letter.
  if (part.mimeType === mimeType && !part.filename && part.body?.data) return part
  for (const child of part.parts ?? []) {
    const found = findPart(child, mimeType)
    if (found) return found
  }
  return null
}

/** Some billing systems put the HTML letter into the part they label text/plain. */
function looksLikeHtml(text: string): boolean {
  return (text.match(/<\/?(?:div|p|table|tr|td|span|br|a|img|html|body|h[1-6]|ul|li)\b[^>]*>/gi)?.length ?? 0) >= 3
}

/** The letter's text: the plain part when there is one, otherwise the HTML part without markup. */
export function extractBody(payload: GmailPart | undefined): string {
  const plain = findPart(payload, 'text/plain')
  if (plain) {
    const text = partText(plain)
    return looksLikeHtml(text) ? htmlToText(text) : text
  }
  const html = findPart(payload, 'text/html')
  return html ? htmlToText(partText(html)) : ''
}

/** Where the quoted original starts in a plain-text reply, per mail client and language. */
const QUOTE_MARKERS: RegExp[] = [
  /^On [^\n]{0,200}(?:\n[^\n]{0,200})?\bwrote:\s*$/m,
  /^El [^\n]{0,200}(?:\n[^\n]{0,200})?\bescribió:\s*$/m,
  /^[^\n]{0,60}\d{4}\s*г\.\s*в\s*\d{1,2}:\d{2},[^\n]{0,160}(?:\n[^\n]{0,160})?:\s*$/m,
  /^-{2,}\s*(?:Original Message|Forwarded message|Пересылаемое сообщение|Mensaje original)\s*-{2,}\s*$/im,
  /^(?:From|De|От):[^\n]*\n(?:Sent|Enviado|Date|Fecha|Отправлено|Дата):/m,
]

/** Drop the quoted original and collapse the whitespace mail clients leave behind. */
export function cleanBody(text: string, maxChars: number): string {
  let body = text.replace(/\r\n?/g, '\n')
  let cut = body.length
  for (const marker of QUOTE_MARKERS) {
    const m = marker.exec(body)
    if (m && m.index < cut) cut = m.index
  }
  body = body
    .slice(0, cut)
    .split('\n')
    .filter((line) => !line.startsWith('>'))
    .map((line) => line.replace(/[ \t ]+$/g, ''))
    .join('\n')
    .replace(/[ \t ]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return body.length > maxChars ? `${body.slice(0, maxChars).trimEnd()}…` : body
}

const AUTOMATED_SENDER = /^(?:no-?reply|do-?not-?reply|donotreply|notifications?|notificaciones|mailer-daemon|postmaster|bounces?|alerts?|news(?:letter)?|info-noreply)\b/i

/** A notification, receipt or mailing-list message rather than a person writing. */
export function isAutomated(payload: GmailPart | undefined, from: MailAddress | undefined): boolean {
  if (headerValue(payload, 'List-Id') || headerValue(payload, 'List-Unsubscribe')) return true
  if (/^(?:bulk|list|junk)$/i.test(headerValue(payload, 'Precedence').trim())) return true
  const auto = headerValue(payload, 'Auto-Submitted').trim().toLowerCase()
  if (auto && auto !== 'no') return true
  return from ? AUTOMATED_SENDER.test(from.email.split('@')[0] ?? '') : false
}

const label = (a: MailAddress): string => a.name || a.email

/** Search terms for "everything newer than the checkpoint that could matter". */
export function buildQuery(sinceMs: number, extra = ''): string {
  // A minute of overlap: `after:` works in whole seconds and Gmail indexes a
  // message a little after its timestamp. Repeats are dropped by id and, after
  // a restart, by the Context Store's content hash.
  const after = Math.max(0, Math.floor(sinceMs / 1000) - 60)
  return [`after:${after}`, '-in:spam -in:drafts -in:chats', extra.trim()].filter(Boolean).join(' ')
}

const SKIP_LABELS = new Set(['DRAFT', 'CHAT', 'SPAM'])
const BULK_LABELS = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS']

export function toCapturedItem(
  msg: GmailMessage,
  account: string,
  opts: { captureOutgoing?: boolean; maxBodyChars?: number } = {}
): CapturedItem | null {
  const labels = msg.labelIds ?? []
  if (labels.some((l) => SKIP_LABELS.has(l))) return null

  const self = account.toLowerCase()
  const from = parseAddressList(headerValue(msg.payload, 'From'))[0]
  const to = parseAddressList(headerValue(msg.payload, 'To'))
  const cc = parseAddressList(headerValue(msg.payload, 'Cc'))
  const fromSelf = labels.includes('SENT') || from?.email === self
  if (fromSelf && opts.captureOutgoing === false) return null

  const subject = decodeMimeWords(headerValue(msg.payload, 'Subject')).replace(/\s+/g, ' ').trim()
  const body = cleanBody(extractBody(msg.payload), opts.maxBodyChars ?? 4000) || (msg.snippet ?? '').trim()
  const text = [subject ? `Subject: ${subject}` : '', body].filter(Boolean).join('\n\n')
  if (!text) return null

  const bulk = !fromSelf && labels.some((l) => BULK_LABELS.includes(l))
  const trashed = labels.includes('TRASH')
  const automated = !fromSelf && (bulk || isAutomated(msg.payload, from))
  const others = [...to, ...cc].filter((a) => a.email !== self)
  const addressedToSelf = to.some((a) => a.email === self)
  const ms = Number(msg.internalDate)

  return {
    text,
    sourceChannel: 'email',
    type: 'text',
    timestamp: new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now()).toISOString(),
    sourceMeta: {
      // What the memory module shows as the source of an event.
      app: 'Gmail',
      title: subject,
      url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(self)}#all/${msg.threadId}`,
      account: self,
      messageId: msg.id,
      threadId: msg.threadId,
      subject,
      authorName: from ? label(from) : '',
      authorEmail: from?.email ?? '',
      to: to.slice(0, 5).map(label),
      ...(cc.length > 0 ? { cc: cc.slice(0, 5).map(label) } : {}),
      // Identity signals for the Proposer, mirroring the Slack and Telegram
      // adapters. A person writing To the user addresses them; a notification
      // or a copy does not — whether it obliges the user is for the Proposer.
      selfName: self,
      fromSelf,
      mentionsSelf: !fromSelf && !automated && addressedToSelf,
      isDm: !automated && (fromSelf ? others.length === 1 : addressedToSelf && others.length === 0),
      ...(fromSelf && to[0] ? { recipientName: label(to[0]) } : {}),
      ...(automated ? { automated: true } : {}),
      // Kept for memory and search; the sink does not look for tasks in these.
      ...(bulk ? { bulk: true } : {}),
      ...(trashed ? { trashed: true } : {}),
    },
  }
}

// ── Channel ─────────────────────────────────────────────────────────────────

interface Mailbox {
  email: string
  tokens: GmailTokenSource
  /** Message ids already handled, so the overlap window is not fetched again. */
  seen: Set<string>
  /** Sink failures per message id; a message that keeps failing is given up on. */
  failures: Map<string, number>
  disabled: boolean
}

const SEEN_LIMIT = 5000
const MAX_SINK_ATTEMPTS = 3
/** Pages of 100 ids looked at per poll: enough for a first backfill of a busy mailbox. */
const MAX_LIST_PAGES = 20

export class GmailChannel implements Channel {
  readonly name = 'gmail'

  private mailboxes: Mailbox[]
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = true
  private pollIntervalMs: number
  private backfillMs: number
  private maxPerPoll: number

  constructor(
    private config: GmailConfig,
    private sink: CaptureSink,
    private state: StateStore,
    private fetchFn: Fetch = fetch,
    private now: () => number = Date.now
  ) {
    this.pollIntervalMs = config.pollIntervalMs ?? 5 * 60 * 1000
    this.backfillMs = config.backfillMs ?? 2 * 24 * 60 * 60 * 1000
    this.maxPerPoll = config.maxPerPoll ?? 200
    this.mailboxes = config.accounts.map((a) => ({
      email: a.email.toLowerCase(),
      tokens: new GmailTokenSource(config.client, a.refreshToken, fetchFn, now),
      seen: new Set<string>(),
      failures: new Map<string, number>(),
      disabled: false,
    }))
  }

  async start(): Promise<void> {
    this.stopped = false
    // First poll after a short delay so the startup log stays readable.
    this.timer = setTimeout(() => void this.loop(), 3000)
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async loop(): Promise<void> {
    if (this.stopped) return
    await this.pollAll()
    if (!this.stopped) this.timer = setTimeout(() => void this.loop(), this.pollIntervalMs)
  }

  /** One pass over every mailbox. Returns how many messages reached the sink. */
  async pollAll(): Promise<number> {
    let captured = 0
    for (const box of this.mailboxes) {
      if (box.disabled) continue
      try {
        captured += await this.pollMailbox(box)
      } catch (err) {
        if (err instanceof GmailAuthError) {
          box.disabled = true
          console.error(
            `[gmail] the sign-in for ${box.email} no longer works (${err.message}) — run \`bun run scripts/gmail-login.ts\` again and restart`
          )
        } else {
          console.error(`[gmail] poll of ${box.email} failed:`, err)
        }
      }
    }
    return captured
  }

  private async pollMailbox(box: Mailbox): Promise<number> {
    const key = `gmail:${box.email}`
    const stored = await this.state.get(key)
    const parsed = stored ? Date.parse(stored) : NaN
    const sinceMs = Number.isFinite(parsed) ? parsed : this.now() - this.backfillMs

    // Gmail lists newest first; the oldest unseen ones are handled first so a
    // long backlog is worked through in order, a slice per poll.
    const ids = (await this.listIds(box, buildQuery(sinceMs, this.config.query))).filter((id) => !box.seen.has(id))
    const batch = ids.slice(-this.maxPerPoll)

    const messages: GmailMessage[] = []
    for (const id of batch) {
      const msg = await this.getMessage(box, id)
      if (msg) messages.push(msg)
      else this.remember(box, id)
    }
    messages.sort((a, b) => Number(a.internalDate ?? 0) - Number(b.internalDate ?? 0))

    let latest = sinceMs
    let captured = 0
    for (const msg of messages) {
      const item = toCapturedItem(msg, box.email, {
        captureOutgoing: this.config.captureOutgoing,
        maxBodyChars: this.config.maxBodyChars,
      })
      if (item) {
        try {
          await this.sink(item)
          captured++
        } catch (err) {
          const attempts = (box.failures.get(msg.id) ?? 0) + 1
          console.error(`[gmail] capture of message ${msg.id} failed (attempt ${attempts}):`, err)
          if (attempts < MAX_SINK_ATTEMPTS) {
            // Leave the checkpoint before this message: the next poll retries it.
            box.failures.set(msg.id, attempts)
            break
          }
        }
      }
      box.failures.delete(msg.id)
      this.remember(box, msg.id)
      const ts = Number(msg.internalDate ?? 0)
      if (ts > latest) latest = ts
    }

    if (latest > sinceMs || !stored) await this.state.set(key, new Date(latest).toISOString())
    if (captured > 0) console.log(`[gmail] ${box.email}: ${captured} new message(s)`)
    return captured
  }

  private remember(box: Mailbox, id: string): void {
    box.seen.add(id)
    if (box.seen.size > SEEN_LIMIT) {
      // A Set keeps insertion order: drop the oldest tenth.
      let drop = SEEN_LIMIT / 10
      for (const old of box.seen) {
        box.seen.delete(old)
        if (--drop <= 0) break
      }
    }
  }

  private async listIds(box: Mailbox, query: string): Promise<string[]> {
    const ids: string[] = []
    let pageToken = ''
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      // Search leaves spam and trash out unless asked; the query puts spam back out.
      const params = new URLSearchParams({ q: query, maxResults: '100', includeSpamTrash: 'true' })
      if (pageToken) params.set('pageToken', pageToken)
      const res = await this.api(box, `/messages?${params}`)
      if (!res.ok) throw new Error(`Gmail list: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
      const body = (await res.json()) as { messages?: Array<{ id: string }>; nextPageToken?: string }
      for (const m of body.messages ?? []) ids.push(m.id)
      pageToken = body.nextPageToken ?? ''
      if (!pageToken) break
    }
    return ids
  }

  private async getMessage(box: Mailbox, id: string): Promise<GmailMessage | null> {
    const res = await this.api(box, `/messages/${encodeURIComponent(id)}?format=full`)
    // Deleted between the list and the read.
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`Gmail get ${id}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
    return (await res.json()) as GmailMessage
  }

  private async api(box: Mailbox, path: string): Promise<Response> {
    const call = async (token: string): Promise<Response> =>
      this.fetchFn(`${API}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(30_000),
      })
    const res = await call(await box.tokens.token())
    if (res.status !== 401) return res
    return call(await box.tokens.token(true))
  }
}
