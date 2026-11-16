import { expect, test } from 'bun:test'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { indexChats, openChatIndex, searchChats } from './chat-index'

const rec = (o: Record<string, unknown>) => JSON.stringify({ sessionId: 's1', cwd: '/work', timestamp: '2026-01-01T00:00:00Z', ...o }) + '\n'
const user = (uuid: string, content: unknown, extra = {}) => rec({ type: 'user', uuid, message: { role: 'user', content }, ...extra })
const bot = (uuid: string, content: unknown[], stop: string, extra = {}) => rec({ type: 'assistant', uuid, message: { role: 'assistant', content, stop_reason: stop }, ...extra })

test('keeps typed text and final answers only, and picks up appended lines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chat-index-'))
  mkdirSync(join(root, 'proj'))
  const file = join(root, 'proj', 's1.jsonl')
  writeFileSync(
    file,
    user('u1', 'first question\nsecond line') +
      bot('a1', [{ type: 'thinking', thinking: 'hmm' }], 'tool_use') +
      bot('a2', [{ type: 'text', text: 'let me look' }], 'tool_use') +
      bot('a3', [{ type: 'tool_use', name: 'Bash', input: {} }], 'tool_use') +
      user('u2', [{ type: 'tool_result', content: 'output' }]) +
      bot('a4', [{ type: 'text', text: 'the answer' }], 'end_turn') +
      user('u3', '<system-reminder>injected</system-reminder>') +
      user('u4', 'meta', { isMeta: true }) +
      user('u5', 'inside a subagent', { isSidechain: true }) +
      bot('a5', [{ type: 'text', text: 'subagent answer' }], 'end_turn', { isSidechain: true }) +
      user('u6', 'headless', { entrypoint: 'sdk-ts' }) +
      user('u7', 'half a li'
  ).slice(0, -1)
  )
  const db = openChatIndex(':memory:')
  expect(await indexChats(db, [root])).toEqual({ files: 1, added: 2 })
  expect(db.query('SELECT uuid, role, text FROM messages ORDER BY uuid').all()).toEqual([
    { uuid: 'a4', role: 'assistant', text: 'the answer' },
    { uuid: 'u1', role: 'user', text: 'first question\nsecond line' },
  ])
  expect((await indexChats(db, [root])).files).toBe(0)

  // The cut line is completed, one more turn follows.
  writeFileSync(file, '')
  appendFileSync(file, user('u1', 'first question\nsecond line') + user('u8', 'next question') + bot('a6', [{ type: 'text', text: 'next answer' }], 'end_turn'))
  expect((await indexChats(db, [root])).added).toBe(2)
  expect(searchChats(db, ['next']).map((hit) => hit.text).sort()).toEqual(['next answer', 'next question'])
  expect(searchChats(db, ['100%'])).toEqual([])
})
