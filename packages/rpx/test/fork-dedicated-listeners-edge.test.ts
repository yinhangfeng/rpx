import { describe, expect, it } from 'bun:test'
import { DedicatedListenerRegistry } from '../src/dedicated-listeners'

describe('fork edge cases: dedicated listener rollback failures', () => {
  it('drops the old listener handle when restoring a reused port fails', async () => {
    const registry = new DedicatedListenerRegistry()
    const oldTarget = { protocol: 'https' as const, address: '127.0.0.1', port: 9443, resolvedAddress: '127.0.0.1', resolvedPort: 9443 }
    let closed = 0
    const first = await registry.prepare('uid-1', { listen: { protocol: 'https', address: '127.0.0.1', port: 9443 } }, async () => ({
      target: oldTarget, close: () => { closed++ },
    }))
    first.commit()
    await registry.prepare('uid-1', { listen: { protocol: 'https', address: '127.0.0.2', port: 9443 } }, async target => {
      if (target.resolvedAddress === '127.0.0.2') throw new Error('new bind failed')
      throw new Error('restore bind failed')
    }).catch(error => { expect(String(error)).toContain('new bind failed') })
    expect(closed).toBe(1)
    expect(registry.get('uid-1')).toBeUndefined()
  })
})
