/**
 * Web sign-ins from the host, for when Google Sign-In is not available or a
 * session has to be ended by hand. Run inside the gateway container:
 *
 *   docker exec ai-service bun run apps/ai-service/src/web-auth/cli.ts list
 *   docker exec ai-service bun run apps/ai-service/src/web-auth/cli.ts issue <email> [label]
 *   docker exec ai-service bun run apps/ai-service/src/web-auth/cli.ts revoke <session-id>
 *   docker exec ai-service bun run apps/ai-service/src/web-auth/cli.ts revoke-all
 *
 * `issue` prints a token once. In the browser, on the sign-in screen, open
 * "Войти по коду с сервера" and paste it. The token is a credential: do not
 * keep it anywhere.
 */
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { WebSessionStore } from './sessions'

const [command, ...args] = process.argv.slice(2)
const db = new Database(join((process.env.DATA_DIR ?? '/app/data').trim(), 'context.db'))
db.exec('PRAGMA busy_timeout = 30000')
const days = Number(process.env.WEB_AUTH_SESSION_DAYS ?? '')
const store = new WebSessionStore(db, { ttlDays: Number.isFinite(days) && days > 0 ? days : 90 })

switch (command) {
  case 'list': {
    const items = store.listActive()
    if (items.length === 0) console.log('no live sessions')
    for (const s of items) console.log(`${s.id}  ${s.email}  last used ${s.lastSeenAt}  until ${s.expiresAt}  ${s.label}`)
    break
  }
  case 'issue': {
    const email = args[0]
    if (!email) {
      console.error('usage: issue <email> [label]')
      process.exit(2)
    }
    const { token, session } = store.create(email, args.slice(1).join(' ') || 'issued from the host')
    console.log(`session ${session.id} for ${session.email}, until ${session.expiresAt}`)
    console.log(token)
    break
  }
  case 'revoke': {
    const id = args[0]
    if (!id) {
      console.error('usage: revoke <session-id>')
      process.exit(2)
    }
    console.log(store.revoke(id) ? 'revoked' : 'no live session with this id')
    break
  }
  case 'revoke-all':
    console.log(`revoked ${store.revokeAll()} session(s)`)
    break
  default:
    console.error('usage: list | issue <email> [label] | revoke <session-id> | revoke-all')
    process.exit(2)
}
db.close()
