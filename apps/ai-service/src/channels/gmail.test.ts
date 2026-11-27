import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CapturedItem } from '../capture/normalizer'
import {
  GmailChannel,
  buildQuery,
  cleanBody,
  decodeMimeWords,
  extractBody,
  htmlToText,
  isAutomated,
  parseAddressList,
  toCapturedItem,
  type GmailMessage,
  type GmailPart,
} from './gmail'
import {
  GmailAuthError,
  GmailTokenSource,
  buildAuthUrl,
  gmailSettingsFile,
  loadGmailSettings,
  parseClientSecretFile,
  saveGmailAccount,
} from './gmail-auth'

const SELF = 'me@example.com'
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url')

interface StubOpts {
  id?: string
  from?: string
  to?: string
  cc?: string
  subject?: string
  body?: string
  labels?: string[]
  headers?: Record<string, string>
  internalDate?: number
  payload?: GmailPart
}

function stubMessage(opts: StubOpts = {}): GmailMessage {
  const headers = [
    { name: 'From', value: opts.from ?? 'Alice Smith <alice@example.org>' },
    { name: 'To', value: opts.to ?? SELF },
    ...(opts.cc ? [{ name: 'Cc', value: opts.cc }] : []),
    { name: 'Subject', value: opts.subject ?? 'Invoice for March' },
    ...Object.entries(opts.headers ?? {}).map(([name, value]) => ({ name, value })),
  ]
  return {
    id: opts.id ?? 'm1',
    threadId: 't1',
    labelIds: opts.labels ?? ['INBOX', 'CATEGORY_PERSONAL'],
    snippet: 'snippet text',
    internalDate: String(opts.internalDate ?? Date.parse('2026-07-01T12:00:00Z')),
    payload: opts.payload
      ? { ...opts.payload, headers: [...headers, ...(opts.payload.headers ?? [])] }
      : { mimeType: 'text/plain', headers, body: { data: b64(opts.body ?? 'Could you pay it by Friday?') } },
  }
}

describe('header parsing', () => {
  it('decodes RFC 2047 words in both encodings', () => {
    expect(decodeMimeWords('=?UTF-8?B?0J/RgNC40LLQtdGC?=')).toBe('Привет')
    expect(decodeMimeWords('=?iso-8859-1?Q?Se=F1or_L=F3pez?=')).toBe('Señor López')
    expect(decodeMimeWords('=?UTF-8?B?0J/RgNC4?= =?UTF-8?B?0LLQtdGC?=')).toBe('Привет')
    expect(decodeMimeWords('plain subject')).toBe('plain subject')
  })

  it('splits an address list on the commas between addresses only', () => {
    expect(parseAddressList('"Doe, Jane" <Jane@Example.org>, bob@example.org, =?UTF-8?B?0JjQstCw0L0=?= <ivan@example.org>')).toEqual([
      { name: 'Doe, Jane', email: 'jane@example.org' },
      { name: '', email: 'bob@example.org' },
      { name: 'Иван', email: 'ivan@example.org' },
    ])
    expect(parseAddressList('undisclosed-recipients:;')).toEqual([])
    expect(parseAddressList(undefined)).toEqual([])
  })
})

describe('body extraction', () => {
  it('prefers the plain part of a multipart letter and ignores attachments', () => {
    const payload: GmailPart = {
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            { mimeType: 'text/plain', body: { data: b64('plain version') } },
            { mimeType: 'text/html', body: { data: b64('<p>html version</p>') } },
          ],
        },
        { mimeType: 'text/plain', filename: 'notes.txt', body: { data: b64('attached file') } },
      ],
    }
    expect(extractBody(payload)).toBe('plain version')
  })

  it('falls back to the HTML part without markup, entities or the quoted original', () => {
    const html =
      '<html><head><style>p{color:red}</style></head><body><p>Hello&nbsp;&amp; welcome</p><div>Line two<br>Line three</div>' +
      '<blockquote>earlier letter</blockquote></body></html>'
    expect(extractBody({ mimeType: 'text/html', body: { data: b64(html) } }).trim()).toBe('Hello & welcome\nLine two\nLine three')
    expect(htmlToText('a &#233; &#x1F600; &unknown;')).toBe('a é 😀 &unknown;')
  })

  it('strips markup that a sender put into the plain part, and leaves a stray tag in real plain text', () => {
    const fake = "Header\n<div><p>Estimada familia, ponemos a su disposición:</p><table><tr><td><img src='http://example.org/t.png'>Factura 1</td></tr></table></div>"
    const text = extractBody({ mimeType: 'text/plain', body: { data: b64(fake) } })
    expect(text).not.toContain('<')
    expect(text).toContain('Estimada familia, ponemos a su disposición:')
    expect(text).toContain('Factura 1')

    const real = 'Use the <br> tag for a line break, write to Alice <alice@example.org>'
    expect(extractBody({ mimeType: 'text/plain', body: { data: b64(real) } })).toBe(real)
  })

  it('decodes UTF-8 bytes that were declared as a single-byte charset', () => {
    const part = (bytes: Buffer): GmailPart => ({
      mimeType: 'text/plain',
      headers: [{ name: 'Content-Type', value: 'text/plain; charset=iso-8859-1' }],
      body: { data: bytes.toString('base64url') },
    })
    expect(extractBody(part(Buffer.from('a su disposición', 'utf8')))).toBe('a su disposición')
    // Genuine iso-8859-1 is not valid UTF-8 and keeps its declared charset.
    expect(extractBody(part(Buffer.from([0x64, 0x69, 0x73, 0x70, 0x6f, 0x73, 0x69, 0x63, 0x69, 0xf3, 0x6e])))).toBe('disposición')
  })

  it('reads the charset of a part', () => {
    const data = Buffer.from([0x53, 0x65, 0xf1, 0x6f, 0x72]).toString('base64url')
    expect(
      extractBody({ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset="iso-8859-1"' }], body: { data } })
    ).toBe('Señor')
  })
})

describe('cleanBody', () => {
  it('cuts the quoted original in English, Spanish and Russian replies', () => {
    expect(cleanBody('Sure, Friday works.\n\nOn Mon, 1 Jun 2026 at 10:00, Alice <alice@example.org> wrote:\n> can we meet?', 4000)).toBe(
      'Sure, Friday works.'
    )
    expect(cleanBody('Perfecto.\n\nEl lun, 1 jun 2026 a las 10:00, Alicia (<a@example.org>)\nescribió:\n> hola', 4000)).toBe('Perfecto.')
    expect(cleanBody('Хорошо.\n\nпн, 1 июн. 2026 г. в 10:00, Алиса <a@example.org>:\n> привет', 4000)).toBe('Хорошо.')
    expect(cleanBody('See below.\n\n---------- Forwarded message ----------\nFrom: x', 4000)).toBe('See below.')
  })

  it('keeps an ordinary sentence that only resembles a quote header', () => {
    const text = 'Отчёт за 2026 г. готов, смотри:\nтаблица во вложении'
    expect(cleanBody(text, 4000)).toBe(text)
  })

  it('drops quoted lines, collapses blank runs and cuts long bodies', () => {
    expect(cleanBody('a\r\n\r\n\r\n\r\n> quoted\r\nb   \r\n', 4000)).toBe('a\n\nb')
    expect(cleanBody('x'.repeat(50), 10)).toBe(`${'x'.repeat(10)}…`)
  })
})

describe('isAutomated', () => {
  const headers = (h: Record<string, string>): GmailPart => ({ headers: Object.entries(h).map(([name, value]) => ({ name, value })) })

  it('recognises lists, bulk mail, auto-replies and no-reply senders', () => {
    const person = { name: 'Alice', email: 'alice@example.org' }
    expect(isAutomated(headers({ 'List-Unsubscribe': '<mailto:x@example.org>' }), person)).toBe(true)
    expect(isAutomated(headers({ Precedence: 'bulk' }), person)).toBe(true)
    expect(isAutomated(headers({ 'Auto-Submitted': 'auto-generated' }), person)).toBe(true)
    expect(isAutomated(headers({}), { name: 'Billing', email: 'no-reply@example.org' })).toBe(true)
    expect(isAutomated(headers({}), { name: 'School', email: 'notificaciones@example.org' })).toBe(true)
  })

  it('leaves a person alone', () => {
    expect(isAutomated(headers({ 'Auto-Submitted': 'no' }), { name: 'Alice', email: 'alice@example.org' })).toBe(false)
    expect(isAutomated(headers({}), { name: 'Info', email: 'information@example.org' })).toBe(false)
  })
})

describe('buildQuery', () => {
  it('starts a minute before the checkpoint and leaves out only spam, drafts and chats', () => {
    const q = buildQuery(Date.parse('2026-07-01T12:00:00Z'), '-label:newsletters')
    expect(q).toBe(`after:${Date.parse('2026-07-01T11:59:00Z') / 1000} -in:spam -in:drafts -in:chats -label:newsletters`)
    expect(buildQuery(0)).toBe('after:0 -in:spam -in:drafts -in:chats')
  })
})

describe('toCapturedItem (gmail)', () => {
  it('maps a letter written to the user', () => {
    const item = toCapturedItem(stubMessage(), SELF)
    expect(item).not.toBeNull()
    expect(item!.sourceChannel).toBe('email')
    expect(item!.text).toBe('Subject: Invoice for March\n\nCould you pay it by Friday?')
    expect(item!.timestamp).toBe('2026-07-01T12:00:00.000Z')
    expect(item!.sourceMeta).toMatchObject({
      app: 'Gmail',
      title: 'Invoice for March',
      account: SELF,
      messageId: 'm1',
      threadId: 't1',
      authorName: 'Alice Smith',
      authorEmail: 'alice@example.org',
      to: [SELF],
      fromSelf: false,
      mentionsSelf: true,
      isDm: true,
    })
    expect(item!.sourceMeta).not.toHaveProperty('automated')
    expect(item!.sourceMeta).not.toHaveProperty('recipientName')
  })

  it('treats the user in cc as informed, not asked', () => {
    const item = toCapturedItem(stubMessage({ to: 'Bob <bob@example.org>', cc: SELF }), SELF)
    expect(item!.sourceMeta).toMatchObject({ mentionsSelf: false, isDm: false, cc: [SELF] })
  })

  it('does not call a letter to several people a direct one', () => {
    const item = toCapturedItem(stubMessage({ to: `${SELF}, Bob <bob@example.org>` }), SELF)
    expect(item!.sourceMeta).toMatchObject({ mentionsSelf: true, isDm: false })
  })

  it('flags notifications and never marks them as addressing the user', () => {
    const item = toCapturedItem(stubMessage({ from: 'Billing <no-reply@example.org>', subject: 'Your invoice' }), SELF)
    expect(item!.sourceMeta).toMatchObject({ automated: true, mentionsSelf: false, isDm: false })
  })

  it('maps sent mail as the user’s own message with its recipient', () => {
    const item = toCapturedItem(stubMessage({ from: `Me <${SELF}>`, to: 'Alice Smith <alice@example.org>', labels: ['SENT'] }), SELF)
    expect(item!.sourceMeta).toMatchObject({ fromSelf: true, mentionsSelf: false, isDm: true, recipientName: 'Alice Smith' })
    expect(toCapturedItem(stubMessage({ labels: ['SENT'] }), SELF, { captureOutgoing: false })).toBeNull()
  })

  it('skips drafts, chats and spam', () => {
    for (const label of ['DRAFT', 'CHAT', 'SPAM']) {
      expect(toCapturedItem(stubMessage({ labels: ['INBOX', label] }), SELF)).toBeNull()
    }
  })

  it('keeps mail from the bulk tabs and deleted mail, marked as reference only', () => {
    for (const label of ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS']) {
      const item = toCapturedItem(stubMessage({ labels: ['INBOX', label] }), SELF)
      expect(item!.sourceMeta).toMatchObject({ bulk: true, automated: true, mentionsSelf: false, isDm: false })
    }
    const deleted = toCapturedItem(stubMessage({ labels: ['TRASH'] }), SELF)
    expect(deleted!.sourceMeta).toMatchObject({ trashed: true, mentionsSelf: true })
    expect(deleted!.sourceMeta).not.toHaveProperty('bulk')

    const ordinary = toCapturedItem(stubMessage({ labels: ['INBOX', 'CATEGORY_UPDATES'] }), SELF)
    expect(ordinary!.sourceMeta).not.toHaveProperty('bulk')
    expect(ordinary!.sourceMeta).not.toHaveProperty('trashed')
  })

  it('falls back to the snippet when the letter has no text part', () => {
    const item = toCapturedItem(stubMessage({ subject: '', payload: { mimeType: 'multipart/mixed', parts: [] } }), SELF)
    expect(item!.text).toBe('snippet text')
  })
})

// ── Channel against a fake Gmail ────────────────────────────────────────────

class MemoryState {
  data = new Map<string, string>()
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value)
  }
}

interface FakeGmail {
  fetch: (input: string, init?: RequestInit) => Promise<Response>
  calls: string[]
  tokenRequests: number
}

function fakeGmail(opts: {
  messages: GmailMessage[]
  pageSize?: number
  /** Access tokens the API rejects with 401. */
  rejectTokens?: Set<string>
  tokenError?: string
}): FakeGmail {
  const state: FakeGmail = { calls: [], tokenRequests: 0, fetch: async () => new Response('', { status: 500 }) }
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  state.fetch = async (input, init) => {
    if (input.startsWith('https://oauth2.googleapis.com/token')) {
      state.tokenRequests++
      if (opts.tokenError) return json({ error: opts.tokenError }, 400)
      return json({ access_token: `access-${state.tokenRequests}`, expires_in: 3600 })
    }
    const url = new URL(input)
    state.calls.push(`${url.pathname}${url.search}`)
    const auth = new Headers(init?.headers).get('Authorization') ?? ''
    if (opts.rejectTokens?.has(auth.replace('Bearer ', ''))) return json({ error: 'expired' }, 401)

    if (url.pathname.endsWith('/messages')) {
      const after = Number(/after:(\d+)/.exec(url.searchParams.get('q') ?? '')?.[1] ?? 0) * 1000
      const matching = opts.messages
        .filter((m) => Number(m.internalDate) >= after)
        .sort((a, b) => Number(b.internalDate) - Number(a.internalDate))
      const size = opts.pageSize ?? 100
      const start = Number(url.searchParams.get('pageToken') ?? 0)
      const pageItems = matching.slice(start, start + size)
      return json({
        messages: pageItems.map((m) => ({ id: m.id, threadId: m.threadId })),
        ...(start + size < matching.length ? { nextPageToken: String(start + size) } : {}),
      })
    }
    const id = decodeURIComponent(url.pathname.split('/').pop() ?? '')
    const found = opts.messages.find((m) => m.id === id)
    return found ? json(found) : json({ error: 'not found' }, 404)
  }
  return state
}

const T0 = Date.parse('2026-07-01T12:00:00Z')

function makeChannel(
  gmail: FakeGmail,
  sink: (item: CapturedItem) => Promise<void>,
  state = new MemoryState(),
  extra: { maxPerPoll?: number; now?: number } = {}
): { channel: GmailChannel; state: MemoryState } {
  const channel = new GmailChannel(
    {
      client: { clientId: 'client', clientSecret: 'secret' },
      accounts: [{ email: SELF, refreshToken: 'refresh' }],
      maxPerPoll: extra.maxPerPoll,
    },
    sink,
    state,
    gmail.fetch,
    () => extra.now ?? T0 + 60 * 60 * 1000
  )
  return { channel, state }
}

describe('GmailChannel', () => {
  it('captures new mail oldest first, moves the checkpoint and does not fetch a message twice', async () => {
    const gmail = fakeGmail({
      pageSize: 2,
      messages: [
        stubMessage({ id: 'a', subject: 'first', internalDate: T0 }),
        stubMessage({ id: 'b', subject: 'second', internalDate: T0 + 1000 }),
        stubMessage({ id: 'c', subject: 'third', internalDate: T0 + 2000 }),
      ],
    })
    const seen: string[] = []
    const { channel, state } = makeChannel(gmail, async (item) => void seen.push(String(item.sourceMeta?.subject)))

    expect(await channel.pollAll()).toBe(3)
    expect(seen).toEqual(['first', 'second', 'third'])
    expect(state.data.get(`gmail:${SELF}`)).toBe(new Date(T0 + 2000).toISOString())
    // Two list pages, three reads; deleted mail is asked for too.
    expect(gmail.calls.filter((c) => c.includes('/messages?')).length).toBe(2)
    expect(gmail.calls[0]).toContain('includeSpamTrash=true')
    expect(gmail.calls.filter((c) => c.includes('format=full')).length).toBe(3)

    // The overlap window lists the same letters again; none is read or captured twice.
    expect(await channel.pollAll()).toBe(0)
    expect(gmail.calls.filter((c) => c.includes('format=full')).length).toBe(3)
    expect(seen.length).toBe(3)
  })

  it('works a backlog through in order, a slice per poll', async () => {
    const gmail = fakeGmail({
      messages: [1, 2, 3, 4, 5].map((n) => stubMessage({ id: `m${n}`, subject: `s${n}`, internalDate: T0 + n * 120_000 })),
    })
    const seen: string[] = []
    const { channel } = makeChannel(gmail, async (item) => void seen.push(String(item.sourceMeta?.subject)), new MemoryState(), {
      maxPerPoll: 2,
    })
    await channel.pollAll()
    expect(seen).toEqual(['s1', 's2'])
    await channel.pollAll()
    await channel.pollAll()
    expect(seen).toEqual(['s1', 's2', 's3', 's4', 's5'])
  })

  it('looks back from the first poll and records a checkpoint even for an empty mailbox', async () => {
    const gmail = fakeGmail({ messages: [] })
    const { channel, state } = makeChannel(gmail, async () => {})
    await channel.pollAll()
    const twoDaysBack = Math.floor((T0 + 60 * 60 * 1000 - 2 * 24 * 60 * 60 * 1000) / 1000) - 60
    expect(decodeURIComponent(gmail.calls[0]!)).toContain(`after:${twoDaysBack}`)
    expect(state.data.has(`gmail:${SELF}`)).toBe(true)
  })

  it('retries a letter the sink refused and gives up after three attempts', async () => {
    const gmail = fakeGmail({
      messages: [stubMessage({ id: 'bad', subject: 'bad', internalDate: T0 }), stubMessage({ id: 'good', subject: 'good', internalDate: T0 + 1000 })],
    })
    const seen: string[] = []
    let badAttempts = 0
    const { channel, state } = makeChannel(gmail, async (item) => {
      if (item.sourceMeta?.subject === 'bad') {
        badAttempts++
        throw new Error('store is down')
      }
      seen.push(String(item.sourceMeta?.subject))
    })

    await channel.pollAll()
    // Nothing after the failed letter is handled, and the checkpoint stays before it.
    expect(seen).toEqual([])
    expect(Date.parse(state.data.get(`gmail:${SELF}`)!)).toBeLessThan(T0)
    await channel.pollAll()
    await channel.pollAll()
    expect(badAttempts).toBe(3)
    expect(seen).toEqual(['good'])
    expect(state.data.get(`gmail:${SELF}`)).toBe(new Date(T0 + 1000).toISOString())
  })

  it('refreshes the token once when the API answers 401', async () => {
    const gmail = fakeGmail({ messages: [stubMessage({ id: 'a', internalDate: T0 })], rejectTokens: new Set(['access-1']) })
    const { channel } = makeChannel(gmail, async () => {})
    expect(await channel.pollAll()).toBe(1)
    expect(gmail.tokenRequests).toBe(2)
  })

  it('stops polling a mailbox whose sign-in was revoked', async () => {
    const gmail = fakeGmail({ messages: [], tokenError: 'invalid_grant' })
    const { channel } = makeChannel(gmail, async () => {})
    const realError = console.error
    const logged: string[] = []
    console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '))
    try {
      await channel.pollAll()
      await channel.pollAll()
    } finally {
      console.error = realError
    }
    expect(gmail.tokenRequests).toBe(1)
    expect(logged.length).toBe(1)
    expect(logged[0]).toContain('gmail-login.ts')
  })
})

describe('gmail-auth', () => {
  it('caches the access token until a minute before it expires', async () => {
    let now = 0
    let requests = 0
    const source = new GmailTokenSource(
      { clientId: 'c', clientSecret: 's' },
      'refresh',
      async () => {
        requests++
        return new Response(JSON.stringify({ access_token: `t${requests}`, expires_in: 3600 }))
      },
      () => now
    )
    expect(await source.token()).toBe('t1')
    now = 3_500_000
    expect(await source.token()).toBe('t1')
    now = 3_545_000
    expect(await source.token()).toBe('t2')
    expect(await source.token(true)).toBe('t3')
  })

  it('reports a revoked sign-in as GmailAuthError', async () => {
    const source = new GmailTokenSource({ clientId: 'c', clientSecret: 's' }, 'refresh', async () =>
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }), { status: 400 })
    )
    await expect(source.token()).rejects.toBeInstanceOf(GmailAuthError)
  })

  it('builds a consent link for read-only access with PKCE', () => {
    const url = new URL(buildAuthUrl({ clientId: 'c', redirectUri: 'http://127.0.0.1:9/callback', state: 'st', codeChallenge: 'ch', loginHint: SELF }))
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('login_hint')).toBe(SELF)
  })

  it('reads both shapes of Google’s client file', () => {
    expect(parseClientSecretFile(JSON.stringify({ installed: { client_id: 'i', client_secret: 's' } }))).toEqual({ clientId: 'i', clientSecret: 's' })
    expect(parseClientSecretFile(JSON.stringify({ web: { client_id: 'w', client_secret: 's' } }))).toEqual({ clientId: 'w', clientSecret: 's' })
    expect(parseClientSecretFile('{"installed":{}}')).toBeNull()
    expect(parseClientSecretFile('not json')).toBeNull()
  })

  it('keeps mailboxes and tuning in a file only the owner can read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gmail-settings-'))
    const path = gmailSettingsFile(dir)
    expect(await loadGmailSettings(path)).toEqual({ client: null, accounts: [] })

    const client = { clientId: 'c', clientSecret: 's' }
    await saveGmailAccount(path, client, { email: 'First@Example.com', refreshToken: 'r1' })
    await saveGmailAccount(path, client, { email: 'second@example.com', refreshToken: 'r2' })
    await saveGmailAccount(path, client, { email: 'first@example.com', refreshToken: 'r1-new' })

    const settings = await loadGmailSettings(path)
    expect(settings.client).toEqual(client)
    expect(settings.accounts).toEqual([
      { email: 'second@example.com', refreshToken: 'r2' },
      { email: 'first@example.com', refreshToken: 'r1-new' },
    ])
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    // Tuning added by hand survives the next sign-in.
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await Bun.write(path, JSON.stringify({ ...raw, query: ' -label:news ', pollIntervalMs: 60000, backfillDays: -1 }))
    await saveGmailAccount(path, client, { email: 'third@example.com', refreshToken: 'r3' })
    const tuned = await loadGmailSettings(path)
    expect(tuned.query).toBe('-label:news')
    expect(tuned.pollIntervalMs).toBe(60000)
    expect(tuned.backfillDays).toBeUndefined()
    expect(tuned.accounts.length).toBe(3)
  })
})
