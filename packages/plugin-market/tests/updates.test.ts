import { describe, expect, it } from 'vitest'
import { autoCheckOffByEnv, nextCheckAt } from '../src/index'

const HOUR = 60 * 60_000

describe('when to check again', () => {
  it('checks every six hours, and sooner after a check that reached no registry', () => {
    expect(nextCheckAt(undefined, 0)).toBe(0)
    expect(nextCheckAt({ checkedAt: 1000, mode: 'app', plugins: [], mushin: { current: '1.0.0', channel: 'latest', packages: [], notesUrl: '' } }, 0)).toBe(1000 + 6 * HOUR)
    const failed = { checkedAt: 1000, mode: 'app' as const, plugins: [], error: 'offline' }
    expect(nextCheckAt(failed, 0)).toBe(1000 + 5 * 60_000)
    expect(nextCheckAt(failed, 1)).toBe(1000 + 5 * 60_000)
    expect(nextCheckAt(failed, 2)).toBe(1000 + 15 * 60_000)
    expect(nextCheckAt(failed, 3)).toBe(1000 + HOUR)
    expect(nextCheckAt(failed, 9)).toBe(1000 + HOUR)
  })

  it('turns automatic checks off with MUSHIN_UPDATE_CHECK', () => {
    expect(autoCheckOffByEnv({ MUSHIN_UPDATE_CHECK: '0' })).toBe(true)
    expect(autoCheckOffByEnv({ MUSHIN_UPDATE_CHECK: 'off' })).toBe(true)
    expect(autoCheckOffByEnv({ MUSHIN_UPDATE_CHECK: '1' })).toBe(false)
    expect(autoCheckOffByEnv({})).toBe(false)
  })
})
