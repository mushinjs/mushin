import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { defineConfig, type UserConfig } from 'tsdown'
import { listWorkspacePackages } from './scripts/workspace'

// Published packages ship JavaScript in dist/. Inside this repository they still point at src/
// (tsx runs it), and `publishConfig.exports` switches them to dist/ when pnpm packs them.
//
// Every file under src/ becomes one file under dist/ (unbundle), so paths built from
// import.meta.url, such as `../package.json`, mean the same thing in both.

/** Packages that are not plain Node packages: the dashboard is a Vite app, and ui ships Vue sources. */
const special = new Set(['@mushinjs/dashboard', '@mushinjs/ui'])

/** Extra entries a package needs besides src/index.ts. */
const extraEntries: Record<string, string[]> = {
  '@mushinjs/cli': ['src/cli.ts', 'src/supervisor.ts'],
  '@mushinjs/core': ['src/system.ts'],
  'create-mushin': ['src/cli.ts'],
}

const base = {
  format: 'esm',
  platform: 'node',
  target: 'node22.13',
  unbundle: true,
  dts: true,
  fixedExtension: false,
  sourcemap: true,
  clean: true,
  // Every bare import stays an import: dependencies are installed next to the package, and
  // optional ones (such as the PDF and Word readers of plugin-knowledge) are imported only when present.
  // The pattern is also tested against resolved paths, so it must not match `C:\...` on Windows:
  // only package names (optionally scoped, with a subpath) and `node:` builtins.
  deps: { neverBundle: [/^node:/, /^(@[\w-][\w.-]*\/)?[\w-][\w.-]*(\/.*)?$/] },
  logLevel: 'warn',
  // Declarations take most of each build; the timing report says nothing new.
  checks: { pluginTimings: false },
} satisfies UserConfig

const packages = listWorkspacePackages().filter((pkg) => !special.has(pkg.name) && existsSync(join(pkg.dir, 'src/index.ts')))

export default defineConfig([
  ...packages.map((pkg): UserConfig => ({
    ...base,
    name: pkg.name,
    cwd: pkg.relDir,
    entry: ['src/index.ts', ...(extraEntries[pkg.name] ?? [])],
    outDir: 'dist',
  })),
  {
    // A uno.config file imports the preset from Node, so it is the one part of ui that ships compiled.
    ...base,
    name: '@mushinjs/ui',
    cwd: 'packages/shared/ui',
    entry: ['src/preset.ts'],
    outDir: 'dist',
    platform: 'neutral',
  },
])
