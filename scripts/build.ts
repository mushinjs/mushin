// Builds every published package into its dist/ folder.
//
// Usage: tsx scripts/build.ts [package names...]
//
// Declaration files come from the TypeScript compiler, which keeps memory between builds in one process,
// so each package builds in a process of its own, a few at a time.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'tsdown'
import configs from '../tsdown.config'

const [flag, ...args] = process.argv.slice(2)

if (flag === '--embed-dashboard') {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const src = join(root, 'packages', 'shared', 'dashboard', 'dist')
  const dst = join(root, 'packages', 'plugins', 'console', 'dist', 'dashboard')
  if (!existsSync(join(src, 'index.html'))) {
    throw new Error(`Dashboard build not found at ${src}. Build @mushinjs/dashboard first.`)
  }
  rmSync(dst, { recursive: true, force: true })
  cpSync(src, dst, { recursive: true })
  console.log(`embedded dashboard -> packages/plugins/console/dist/dashboard`)
} else if (flag === '--one') {
  const config = configs.find((item) => item.name === args[0])
  if (!config) throw new Error(`No build config for ${args[0]}`)
  await build({ ...config, config: false })
  // A relative import must name a .js file that exists in dist/. A source path that slipped through as an
  // "external" (it happened on Windows, where `C:\...` looked like a package name) fails here, not after publishing.
  const dist = join(config.cwd!, config.outDir!)
  for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.js')) continue
    for (const [, specifier] of readFileSync(join(dist, file), 'utf8').matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      if (/^[a-z]:[\\/]|^\//i.test(specifier!)) throw new Error(`${config.name}: dist/${file} imports an absolute path: ${specifier}`)
      if (specifier!.startsWith('.') && !existsSync(join(dist, dirname(file), specifier!))) {
        throw new Error(`${config.name}: dist/${file} imports ${specifier}, which is not in dist/`)
      }
    }
  }
} else {
  const only = new Set([flag, ...args].filter(Boolean))
  const queue = configs.filter((config) => !only.size || only.has(config.name!))
  const script = fileURLToPath(import.meta.url)
  let failed = false
  const worker = async () => {
    for (let config = queue.shift(); config; config = queue.shift()) {
      const started = Date.now()
      const code = await new Promise<number>((resolve) => {
        spawn(process.execPath, [...process.execArgv, script, '--one', config.name!], { stdio: 'inherit' })
          .on('exit', (code) => resolve(code ?? 1))
      })
      if (code) failed = true
      console.log(`${code ? 'FAILED' : 'built '} ${config.name} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(4, availableParallelism() - 1)) }, worker))
  if (failed) process.exit(1)
}
