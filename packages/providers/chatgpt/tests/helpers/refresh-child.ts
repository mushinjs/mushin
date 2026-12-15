import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { pathOf, resolveDirs } from '@mushinjs/core'
import { ChatGptAuth, ChatGptStore } from '../../src'

const [dir, authBaseURL, apiBaseURL] = process.argv.slice(2)
const store = new ChatGptStore({ path: (key) => pathOf(resolveDirs(dir), key) })
const auth = new ChatGptAuth(store, { authBaseURL, apiBaseURL }, () => {})
const start = once(process, 'message')
process.send!('ready')
await start
const { session } = await auth.ensureFreshSession()
process.send!(createHash('sha256').update(session.accessToken).digest('hex'))
process.disconnect()
