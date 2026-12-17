import { randomUUID } from 'node:crypto'
import { mkdir, open, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export function buildIsolatedPolicy(opts?: { allowScopedMcp?: boolean; extraDeny?: string[] }) {
  return {
    // agy treats the empty string as standard mode and rejects the literal "default" here.
    agentMode: '',
    enableTerminalSandbox: true,
    permissions: {
      deny: [
        'command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)',
        ...(opts?.allowScopedMcp ? [] : ['mcp(*)']),
        ...(opts?.extraDeny ?? []),
      ],
    },
  }
}

export async function writePolicyFile(dir: string, policy: Record<string, unknown>) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const path = join(resolve(dir), 'policy-' + randomUUID() + '.json')
  const cleanup = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await rm(path, { force: true })
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (attempt >= 3 || (code !== 'EBUSY' && code !== 'EPERM')) throw error
        await delay(50 * (attempt + 1))
      }
    }
  }
  const file = await open(path, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify(policy))
      if (process.platform !== 'win32') await file.chmod(0o600).catch(() => {})
    } finally {
      await file.close()
    }
  } catch (error) {
    await cleanup()
    throw error
  }
  return { path, cleanup }
}
