import { describe, expect, it } from 'bun:test'
import { renderQrTerminal } from '../src/qrcode'

describe('renderQrTerminal', () => {
  it('renders a half-block ASCII grid with a quiet zone', () => {
    const code = renderQrTerminal('https://192.168.1.20:7777')
    const lines = code.split('\n')
    expect(lines.length).toBeGreaterThan(10)
    // Half-block glyphs (the small renderer draws two modules per row);
    // all rows are grid glyphs, borders are solid runs.
    expect(code).toMatch(/[▀▄█ ]/)
    expect(lines[0]).toMatch(/^[▄█]+$/)
    expect(lines.filter(Boolean).every(line => /^[▀▄█ ]+$/.test(line))).toBe(true)
    // Different input changes the grid content.
    const other = renderQrTerminal('https://example.test/a-different-path')
    expect(other).not.toBe(code)
  })

  it('is deterministic for the same input', () => {
    expect(renderQrTerminal('rpx-dashboard')).toBe(renderQrTerminal('rpx-dashboard'))
  })
})
