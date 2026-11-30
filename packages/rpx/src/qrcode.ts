/**
 * ASCII QR rendering for the `rpx dashboard` command. Wrapped behind one
 * function so the CLI stays testable and the terminal-style choice
 * (half-block glyphs, one-module quiet zone) lives in one place. The
 * generator is bundled into the compiled binaries like rpx's other deps.
 */
import qrcode from 'qrcode-terminal'

export function renderQrTerminal(text: string): string {
  // qrcode-terminal only returns the string through its completion callback;
  // without one it writes directly to stdout.
  let output = ''
  qrcode.generate(text, { small: true }, (rendered: string) => {
    output = rendered
  })
  return output
}
