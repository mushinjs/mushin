// Publishes every package, and create-mushin only once all the others are on npm.
//
// Usage: tsx scripts/publish.ts [--tag next]
//
// create-mushin writes its own version into the apps it makes, so it must never reach npm at a version that
// @mushinjs/cli and the rest do not have. It used to: a new package (plugin-browser) could not be published
// through Trusted Publishing, changesets then skipped everything that depends on it (the CLI among them), and
// create-mushin, which depends on nothing, went out anyway. So this script:
//   1. stops before publishing anything when a package is not on npm yet. Trusted Publishing cannot create a
//      package: its first version is published by hand, and the package then names this workflow as its
//      trusted publisher on npmjs.com;
//   2. publishes every package except create-mushin with `changeset publish`;
//   3. checks that npm has every package at the version just published;
//   4. publishes create-mushin.
import { spawn } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const REGISTRY = 'https://registry.npmjs.org/'
const CREATE = 'create-mushin'

const tagIndex = process.argv.indexOf('--tag')
const tag = tagIndex === -1 ? undefined : process.argv[tagIndex + 1]

type Pkg = { name: string; version: string; dir: string }

function publicPackages(): Pkg[] {
  const dir = join(root, 'packages')
  return readdirSync(dir).flatMap((entry) => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, entry, 'package.json'), 'utf8'))
      return pkg.private ? [] : [{ name: pkg.name as string, version: pkg.version as string, dir: join(dir, entry) }]
    } catch {
      return []
    }
  })
}

function run(command: string, args: string[], cwd = root) {
  return new Promise<void>((done, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => (code ? reject(new Error(`${command} ${args.join(' ')} exited with ${code}`)) : done()))
  })
}

const packageUrl = (name: string, version?: string) => `${REGISTRY}${name.replace('/', '%2F')}${version ? `/${version}` : ''}`

/** Whether npm has the package (at the version, when given). Retries anything but a plain answer. */
async function onNpm(name: string, version?: string) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(packageUrl(name, version), {
        headers: { accept: 'application/vnd.npm.install-v1+json', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(20_000),
      })
      if (response.ok) return true
      if (response.status === 404) return false
      throw new Error(`npm answered ${response.status}`)
    } catch (error) {
      if (attempt >= 3) throw new Error(`Could not ask npm about ${name}: ${(error as Error).message}`)
      await new Promise((done) => setTimeout(done, 3_000))
    }
  }
}

/** Waits for npm to list a version just published, which can take a little while. */
async function waitForVersion(name: string, version: string) {
  for (let attempt = 1; attempt <= 20; attempt++) {
    if (await onNpm(name, version)) return true
    await new Promise((done) => setTimeout(done, 6_000))
  }
  return false
}

const packages = publicPackages()
const create = packages.find((pkg) => pkg.name === CREATE)
if (!create) throw new Error(`${CREATE} was not found in packages/`)

// 1. Every package must already exist on npm.
const missing: string[] = []
for (const pkg of packages) if (!(await onNpm(pkg.name))) missing.push(pkg.name)
if (missing.length) {
  console.error([
    'These packages are not on npm yet, and Trusted Publishing cannot create a package:',
    ...missing.map((name) => `  ${name}`),
    '',
    'Publish a first version of each by hand (npm publish --access public in its folder, signed in to npm), then add',
    'this repository and release.yml as its trusted publisher on npmjs.com (package Settings → Trusted Publisher).',
    'Nothing was published, so every package stays on the same version.',
  ].join('\n'))
  process.exit(1)
}

// 2. Everything but create-mushin. changesets skips private packages, so create-mushin is private for this step.
const manifest = join(create.dir, 'package.json')
const original = readFileSync(manifest, 'utf8')
writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), private: true }, null, 2) + '\n')
try {
  await run('pnpm', ['changeset', 'publish', ...(tag ? ['--tag', tag, '--no-git-tag'] : [])])
} finally {
  writeFileSync(manifest, original)
}

// 3. npm must have every package at its version before an app can be made from it.
const absent: string[] = []
for (const pkg of packages) {
  if (pkg === create) continue
  if (!(await waitForVersion(pkg.name, pkg.version))) absent.push(`${pkg.name}@${pkg.version}`)
}
if (absent.length) {
  console.error(['npm does not have these versions, so create-mushin was not published:', ...absent.map((id) => `  ${id}`)].join('\n'))
  process.exit(1)
}

// 4. create-mushin, unless this version is already out.
if (await onNpm(create.name, create.version)) {
  console.log(`${create.name}@${create.version} is already on npm.`)
} else {
  await run('pnpm', ['publish', '--tag', tag ?? 'latest', '--access', 'public', '--no-git-checks'], create.dir)
  if (!tag) {
    // changesets tags what it publishes; create-mushin went out on its own, so it gets its tag here.
    await run('git', ['tag', `${create.name}@${create.version}`])
    console.log(`New tag: ${create.name}@${create.version}`)
  }
}
