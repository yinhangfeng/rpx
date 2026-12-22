import { describe, expect, it } from 'bun:test'

describe('fork edge cases: project view client top-level bootstrap', () => {
  it('mounts from a valid bootstrap payload and reports bad payloads', async () => {
    const originalDocument = (globalThis as any).document
    try {
      const notice = { hidden: true, textContent: '' }
      ;(globalThis as any).document = {
        documentElement: { lang: 'zh' },
        getElementById: (id: string) => id === 'project-view'
          ? { dataset: { bootstrap: 'not-base64!!' } }
          : id === 'project-notice' ? notice : null,
      }
      // @ts-ignore Bun query-suffix import
      const first = await import('../src/project-view-client.ts?boot=bad')
      expect(typeof first.mountProjectView).toBe('function')
      expect(notice.hidden).toBe(false)
      expect(notice.textContent).toContain('无法打开项目')

      const mountedNotice = { hidden: true, textContent: '' }
      ;(globalThis as any).document = {
        documentElement: { lang: 'en' },
        getElementById: (id: string) => id === 'project-view'
          ? { dataset: { bootstrap: Buffer.from('{}').toString('base64') }, querySelector: () => { throw new Error('stop mount') } }
          : id === 'project-notice' ? mountedNotice : null,
      }
      // @ts-ignore Bun query-suffix import
      const second = await import('../src/project-view-client.ts?boot=badjson')
      expect(typeof second.mountProjectView).toBe('function')
      expect(mountedNotice.hidden).toBe(false)
      expect(mountedNotice.textContent).toContain('Could not open the project')
    }
    finally {
      ;(globalThis as any).document = originalDocument
    }
  })
})
