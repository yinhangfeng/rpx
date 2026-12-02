/**
 * Deadline scaling for tests that boot a real daemon or spawn the CLI.
 *
 * The linux/arm64 CI job runs the suite inside QEMU emulation, where booting
 * Bun and importing the daemon module takes several times longer than natively.
 * The deadlines below are calibrated for native runs, so the emulated job sets
 * `RPX_TEST_TIMEOUT_SCALE` instead of the tests hard-coding a slower wait that
 * would also mask real regressions on native hardware.
 */
const rawScale = Number(process.env.RPX_TEST_TIMEOUT_SCALE ?? '1')
const scale = Number.isFinite(rawScale) && rawScale > 1 ? rawScale : 1

/** A timeout or poll interval in milliseconds, stretched for emulated runs. */
export function scaledTimeout(milliseconds: number): number {
  return Math.round(milliseconds * scale)
}

/** A `Date.now()` deadline that leaves `milliseconds` of scaled room. */
export function scaledDeadline(milliseconds: number): number {
  return Date.now() + scaledTimeout(milliseconds)
}
