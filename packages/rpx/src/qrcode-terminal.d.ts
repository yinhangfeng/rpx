declare module 'qrcode-terminal' {
  export interface GenerateOptions {
    small?: boolean
  }
  export function generate(input: string, opts?: GenerateOptions): void
  export function generate(input: string, cb: (qr: string) => void): void
  export function generate(input: string, opts: GenerateOptions, cb: (qr: string) => void): void
  const qrcode: { generate: typeof generate }
  export default qrcode
}
