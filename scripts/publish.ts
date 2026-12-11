// Publishes only packages whose current version is not on npm yet, and publishes create-mushin last
// if it is part of the release.
//
// Usage: tsx scripts/publish.ts
//
// 1. Finds public workspace packages whose current version is not on npm yet (`pending`).
// 2. Stops before publishing anything if any pending package does not exist on npm at all
//    (Trusted Publishing cannot create a new package; publish its first version once by hand).
// 3. Publishes all pending packages except create-mushin with `changeset publish`.
// 4. If create-mushin is pending, waits for npm to list the newly published packages, then publishes
//    and tags create-mushin.
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { listWorkspacePackages, REPO_ROOT } from './workspace'

const REGISTRY = 'https://registry.npmjs.org/'
const CREATE = 'create-mushin'

function run(command: string, args: string[], cwd = REPO_ROOT) {
  return new Promise<void>((done, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' })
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

const packages = listWorkspacePackages().filter((pkg) => !pkg.private)
const create = packages.find((pkg) => pkg.name === CREATE)

// 1. Only packages whose current version is not on npm yet need publishing.
const pending = []
for (const pkg of packages) {
  if (!(await onNpm(pkg.name, pkg.version))) pending.push(pkg)
}
if (!pending.length) {
  console.log('Every public package version is already on npm.')
  process.exit(0)
}
console.log(`Pending publish (${pending.length}): ${pending.map((pkg) => `${pkg.name}@${pkg.version}`).join(', ')}`)

// 2. Every pending package must already exist on npm (Trusted Publishing cannot create a package).
const missing: string[] = []
for (const pkg of pending) if (!(await onNpm(pkg.name))) missing.push(pkg.name)
if (missing.length) {
  console.error([
    'These packages are not on npm yet, and Trusted Publishing cannot create a package:',
    ...missing.map((name) => `  ${name}`),
    '',
    'Publish a first version of each by hand (npm publish --access public in its folder, signed in to npm), then add',
    'this repository and release.yml as its trusted publisher on npmjs.com (package Settings → Trusted Publisher).',
    'Nothing was published.',
  ].join('\n'))
  process.exit(1)
}

const pendingOthers = pending.filter((pkg) => pkg.name !== CREATE)
const pendingCreate = pending.find((pkg) => pkg.name === CREATE)

// 3. Everything pending except create-mushin. Temporarily mark create-mushin private if it is pending.
if (pendingOthers.length) {
  const manifest = create ? join(create.dir, 'package.json') : undefined
  const original = manifest && pendingCreate ? readFileSync(manifest, 'utf8') : undefined
  if (manifest && original) {
    writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), private: true }, null, 2) + '\n')
  }
  try {
    await run('pnpm', ['changeset', 'publish'])
  } finally {
    if (manifest && original) writeFileSync(manifest, original)
  }
}

// 4. If create-mushin is pending, wait for npm to list the other newly published packages first.
if (pendingCreate) {
  const absent: string[] = []
  for (const pkg of pendingOthers) {
    if (!(await waitForVersion(pkg.name, pkg.version))) absent.push(`${pkg.name}@${pkg.version}`)
  }
  if (absent.length) {
    console.error(['npm does not have these versions, so create-mushin was not published:', ...absent.map((id) => `  ${id}`)].join('\n'))
    process.exit(1)
  }
  await run('pnpm', ['publish', '--tag', 'latest', '--access', 'public', '--no-git-checks'], pendingCreate.dir)
  await run('git', ['tag', `${pendingCreate.name}@${pendingCreate.version}`])
  console.log(`New tag: ${pendingCreate.name}@${pendingCreate.version}`)
}
