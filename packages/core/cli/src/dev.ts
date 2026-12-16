import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createServer } from 'vite'

const { values } = parseArgs({ strict: false, options: { port: { type: 'string', short: 'p' } } })
if (typeof values.port === 'string' && !process.env.MUSHIN_BACKEND) {
  process.env.MUSHIN_BACKEND = `http://127.0.0.1:${values.port}`
}

const vite = await createServer({ root: fileURLToPath(new URL('../../../shared/dashboard', import.meta.url)) })
await vite.listen()
vite.printUrls()

const url = vite.resolvedUrls?.local[0] ?? vite.resolvedUrls?.network[0]
if (!url) throw new Error('Vite did not resolve a dashboard URL')
process.env.MUSHIN_DEV_DASHBOARD = url.replace(/\/$/, '')
await import('./cli')
