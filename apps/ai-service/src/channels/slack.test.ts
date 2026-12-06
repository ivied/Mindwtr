import { describe, it, expect } from 'bun:test'
import { HistoryBudget, SlackChannel, SlackSendDisabledError, SlackWorkspace } from './slack'

describe('HistoryBudget', () => {
  it('allows up to perMin spends within a rolling minute', () => {
    const b = new HistoryBudget(1)
    const t0 = 1_000_000
    expect(b.canSpend(t0)).toBe(true)
    b.spend(t0)
    // Second spend in the same window is refused.
    expect(b.canSpend(t0 + 1_000)).toBe(false)
  })

  it('refills after the 60s window slides past the spend', () => {
    const b = new HistoryBudget(1)
    const t0 = 1_000_000
    b.spend(t0)
    expect(b.canSpend(t0 + 59_000)).toBe(false)
    // 60s+ later the old timestamp is pruned → budget available again.
    expect(b.canSpend(t0 + 60_001)).toBe(true)
  })

  it('honors a Retry-After penalty regardless of window', () => {
    const b = new HistoryBudget(5) // plenty of budget
    const t0 = 1_000_000
    expect(b.canSpend(t0)).toBe(true)
    b.penalize(30, t0)
    expect(b.canSpend(t0 + 29_000)).toBe(false)
    expect(b.canSpend(t0 + 30_001)).toBe(true)
  })

  it('keeps the longest penalty when penalized twice', () => {
    const b = new HistoryBudget(5)
    const t0 = 1_000_000
    b.penalize(10, t0)
    b.penalize(60, t0)
    // Shorter second penalty must not shorten the active block.
    expect(b.canSpend(t0 + 30_000)).toBe(false)
    expect(b.canSpend(t0 + 60_001)).toBe(true)
  })

  it('supports a higher budget (Marketplace/internal tier)', () => {
    const b = new HistoryBudget(3)
    const t0 = 1_000_000
    b.spend(t0)
    b.spend(t0 + 100)
    expect(b.canSpend(t0 + 200)).toBe(true)
    b.spend(t0 + 200)
    expect(b.canSpend(t0 + 300)).toBe(false)
  })
})

describe('a browser session standing in for an OAuth token', () => {
  const cursors = { get: async () => null, set: async () => {} }
  const slackError = (code: string) => Object.assign(new Error(code), { data: { error: code } })

  /** A channel whose workspaces never touch the network: init and poll are stubbed per instance. */
  function setup(sendTeams: string[] = []) {
    const channel = new SlackChannel({ workspaces: [{ token: 'xoxp-oauth' }], sendTeams: new Set(sendTeams) }, async () => {}, cursors)
    const internals = channel as unknown as { workspaces: SlackWorkspace[]; loop(): Promise<void>; scheduleLoop(ms: number): void }
    internals.scheduleLoop = () => {}
    const oauth = internals.workspaces[0]!
    Object.assign(oauth, { teamId: 'T0ACME0001', teamName: 'Acme Dev', canPost: false, poll: async () => {} })
    const original = SlackWorkspace.prototype.init
    const pushSession = async (pollFails: unknown = null) => {
      SlackWorkspace.prototype.init = async function (this: SlackWorkspace) {
        Object.assign(this, { teamId: 'T0ACME0001', teamName: 'Acme Dev', canPost: true })
        this.poll = async () => {
          if (pollFails) throw pollFails
        }
      }
      try {
        await channel.upsertSessionWorkspace('xoxc-session', 'xoxd-cookie')
      } finally {
        SlackWorkspace.prototype.init = original
      }
    }
    return { channel, internals, oauth, pushSession }
  }

  it('takes over reading and makes posting possible where it is switched on', async () => {
    const { channel, internals, oauth, pushSession } = setup(['T0ACME0001'])
    expect(channel.agentWorkspaces()).toEqual([
      { teamId: 'T0ACME0001', teamName: 'Acme Dev', send: false, sendBlocked: expect.stringContaining('chat:write') },
    ])
    await pushSession()
    expect(internals.workspaces).toHaveLength(1)
    expect(internals.workspaces[0]).not.toBe(oauth)
    expect(channel.agentWorkspaces()).toEqual([{ teamId: 'T0ACME0001', teamName: 'Acme Dev', send: true }])
  })

  it('hands reading back to the OAuth token when the session dies', async () => {
    const { channel, internals, oauth, pushSession } = setup(['T0ACME0001'])
    await pushSession(slackError('invalid_auth'))
    await internals.loop()
    expect(internals.workspaces).toEqual([oauth])
    // …and the workspace is honest again about not being able to post.
    expect(channel.agentWorkspaces()[0]).toMatchObject({ send: false })
    await expect(channel.send('T0ACME0001', 'C0DEV00001', 'hi')).rejects.toBeInstanceOf(SlackSendDisabledError)
  })

  it('keeps the session through an ordinary failure, and keeps a lone OAuth token whatever happens', async () => {
    const { internals, oauth, pushSession } = setup()
    oauth.poll = async () => {
      throw slackError('invalid_auth')
    }
    await internals.loop()
    expect(internals.workspaces).toEqual([oauth])

    await pushSession(slackError('ratelimited'))
    await internals.loop()
    expect(internals.workspaces[0]).not.toBe(oauth)
  })

  it('refuses to post in a workspace that is not listed for it', async () => {
    const { channel, pushSession } = setup([])
    await pushSession()
    expect(channel.agentWorkspaces()[0]).toEqual({ teamId: 'T0ACME0001', teamName: 'Acme Dev', send: false })
    await expect(channel.send('T0ACME0001', 'C0DEV00001', 'hi')).rejects.toBeInstanceOf(SlackSendDisabledError)
  })
})
