//! Volatile values, masked before any comparison.
//!
//! Both sides are rendered in the same browser, so anything that differs
//! between them is either a real difference or a value that is *supposed* to
//! differ: the port each daemon was given, the uid/pid it generated, the clock,
//! the host name, the version banner. Masking is centralised here — a spec that
//! needs an extra mask adds it to its own `masks` option instead of growing a
//! private regex.

/** Ports, sockets, uids, pids, timestamps, durations, hashes, versions. */
const RULES = [
  // Inline `data:` payloads (the favicon SVG) are compared on their own; in a
  // DOM digest their percent-encoding noise would drown everything else.
  [/(data:[a-z/+.-]+;?[a-z0-9=.-]*,)[^"'<>\s]*/gi, '<DATA_URI>'],
  // `127.0.0.1:41234`, `[::1]:41234`, `localhost:41234`
  [/\b((?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|localhost):\d{2,5}\b/gi, '<ADDR>'],
  // A bare `:port` inside an href or a log line.
  [/:\d{4,5}\b/g, ':<PORT>'],
  // `http://web.test:41234/__rpx__/api/...`
  [/\bhttps?:\/\/[^\s"'<>]*/gi, url => maskUrl(url)],
  // 32-hex service uid, and its 8-character dashboard shorthand.
  [/\b\d{9,10}\b/g, '<PID>'],
  [/\b[0-9a-f]{32}\b/g, '<UID>'],
  [/\b[0-9a-f]{8}(?=\b)/g, '<UID8>'],
  // ISO timestamps, in either the `Z` or the `+08:00` spelling.
  [/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g, '<TIMESTAMP>'],
  [/\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?\b/g, '<TIMESTAMP>'],
  // Human durations: `3s`, `1.2s`, `850ms`, `2m`, `1h`, `4d`.
  [/\b\d+(?:\.\d+)?\s?(?:ms|s|m|h|d)\b/g, '<DURATION>'],
  // `sleepingSinceAt` is DIV-002: the baseline only clears it on the daemon's
  // publish path, the Rust port also clears it when a record's runtime is
  // updated, so the same scenario can show the field on one side only. The
  // field is dropped here (registered in `divergences.json`) rather than letting
  // one lifecycle difference fail every panel comparison.
  [/,\s*"sleepingSinceAt":\s*"[^"]*"/g, ''],
  // The same field inside an HTML attribute, where the quotes arrive escaped;
  // this single rule covers the plain and the escaped spelling.
  [/,\\*"?sleepingSinceAt\\*"?\s*:\s*\\*"[^"\\]*\\*"/g, ''],
  // Request lines a managed server prints (`[24/Dec/2026 00:00:16]`): the
  // method, path and status are signal, the instant is not.
  [/\[\d{1,2}\/[A-Za-z]{3}\/\d{4} \d{2}:\d{2}:\d{2}\]/g, '[<TIMESTAMP>]'],
  // A sandbox path, alone or inside an attribute value / a compacted cell.
  [/[^"'\s]*\/target\/parity\/(?:browser\/)?work\/[^"'\s]*/g, '<WORK>'],
  // `createdAt` is rendered with `toLocaleString()`: `12/23/2026, 0:00:52 PM`.
  [/\b\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2} (?:AM|PM)\b/g, '<TIMESTAMP>'],
  // Package version in the header banner.
  [/@vuact\/rpx@\d+\.\d+\.\d+(?:-[\w.]+)?/g, '@vuact/rpx@<VERSION>'],
  [/\bv\d+\.\d+\.\d+(?:-[\w.]+)?\b/g, 'v<VERSION>'],
  // Any remaining long digit run is a live value: a pid, an allocated port, a
  // sample counter. Specific rules above keep the ones whose shape is signal.
  [/\b\d{4,}\b/g, '<N>'],
]

/** Mask a URL, keeping the path so a wrong route still fails the comparison. */
function maskUrl(value) {
  try {
    const url = new URL(value)
    const port = url.port ? ':<PORT>' : ''
    return `${url.protocol}//${url.hostname}${port}${url.pathname}${url.search}`
  }
  catch {
    return '<URL>'
  }
}

/**
 * Mask every volatile value in `text`.
 *
 * `extra` rules are applied first so a spec can mask something this list would
 * otherwise split (`web.test` in a log line, an app-specific token).
 */
export function maskText(text, extra = []) {
  let out = String(text)
  for (const rule of [...extra, ...RULES]) {
    out = typeof rule[1] === 'function' ? out.replace(rule[0], rule[1]) : out.replace(rule[0], rule[1])
  }
  return out
}

/**
 * Values replaced *inside the live page* before it is observed.
 *
 * Each rule says *how* to mask, not just what to match, because the replacement
 * has to run inside the browser (a function cannot be serialised into
 * `page.evaluate`). Digit-preserving on purpose: zeroing a port or a uid keeps
 * the glyph count, so a masked value cannot change layout and two sides that
 * render the same structure still line up pixel for pixel. The version is the
 * exception — it legitimately differs (`0.13.0` vs `0.14.0-alpha.2`) and its
 * width would shift the header, so it collapses to one fixed string.
 */
export const NEUTRALIZERS = [
  // `rpx v0.14.0-alpha.2` -> `rpx v0.0.0` on both sides.
  { pattern: 'rpx v\\d+\\.\\d+\\.\\d+(?:-[\\w.]+)?', flags: 'g', how: 'literal', value: 'rpx v0.0.0' },
  // IPv4 address with port: keep the length, zero the digits.
  { pattern: '(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3}):(\\d+)', flags: 'g', how: 'address' },
  // `localhost:45116`, `web.test:44012`: the port is allocated per run, and it
  // leaks into the *pixels* (the trust page prints the console URL), so it has
  // to be neutralised in the DOM rather than only masked in the text.
  { pattern: '(?:[\\w-]+\\.)*[\\w-]+:\\d{2,5}\\b', flags: 'g', how: 'digits' },
  // `toLocaleString()` output in a table cell: shape and width must match, the
  // value is the registration instant and differs by a second between sides.
  { pattern: '\\b\\d{1,2}/\\d{1,2}/\\d{4}, \\d{1,2}:\\d{2}:\\d{2} (?:AM|PM)\\b', flags: 'g', how: 'digits' },
  // ISO timestamps keep their shape, digits become zeroes.
  { pattern: '\\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z', flags: 'g', how: 'digits' },
  // Human durations (`12s`, `850ms`, `3m`).
  { pattern: '\\b\\d+(?:\\.\\d+)?(?:ms|s|m|h|d)\\b', flags: 'g', how: 'digits' },
  // 32-hex service uids: every glyph is replaced, because the letters are as
  // visible as the digits (`a` and `4` do not share a width in a proportional
  // font) and the Registration block prints the whole value.
  { pattern: '\\b[0-9a-f]{32}\\b', flags: 'g', how: 'fill', value: '0' },
  // Live resource sample: `CPU 0.0% · RSS 17.6 MiB · 1 processes`.
  // The sample itself is live: each side samples its own process at its own
  // instant, so the *number* can never be equal, only the unit and the shape.
  { pattern: 'CPU \\d+(?:\\.\\d+)?%', flags: 'g', how: 'zeroPad', value: 1 },
  { pattern: 'RSS \\d+(?:\\.\\d+)? (?:[KMGT]i?B|B)', flags: 'g', how: 'zeroPad', value: 2 },
  { pattern: '\\b\\d+ processes?\\b', flags: 'g', how: 'digits' },
  // The shared gateway port list in `<n> services · <port>`: keep the count,
  // which is real signal, and zero the ports, which are allocated per run.
  { pattern: '(?<=\\d+ services? · )\\d+(?:, \\d+)*', flags: 'g', how: 'digits' },
  // Live long numbers in a cell (pid, allocated port): zeroed last so the shape
  // and width survive while the value stops being a difference between runs.
  { pattern: '\\b\\d{4,}\\b', flags: 'g', how: 'digits' },
  // A sandbox path embeds the side (`.../ts/home/...` vs `.../rust/home/...`).
  { pattern: '[^"\\s]*/target/parity/(?:browser/)?work/[^"\\s]*', flags: 'g', how: 'literal', value: '<WORK>' },
]

/**
 * Whole lines to drop from the page before it is observed.
 *
 * `sleepingSinceAt` is DIV-002: the two ports keep the field for different
 * lengths of time, so the panel's JSON dump has one line more or less. Masking
 * the value is not enough — a missing line shifts every line below it, which is
 * a pixel difference, not a text one.
 */
export const DROP_LINE_PATTERNS = [/"sleepingSinceAt":/]

/**
 * Masks applied to an inline script body.
 *
 * A script is compared as text — it decides every later pixel, so a drifted
 * escape has to fail here rather than show up as a mystery repaint. That means
 * this list must be *narrower* than `RULES`: zeroing every number would erase
 * the code itself. Only the volatile payload of the bootstrap document is
 * rewritten, plus the sandbox path.
 */
const SCRIPT_RULES = [
  [/[^"'\s]*\/target\/parity\/(?:browser\/)?work\/[^"'\s]*/g, '<WORK>'],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<INSTANCE>'],
  [/\b[0-9a-f]{32}\b/g, '<UID>'],
  [/"version":"[^"]*"/g, '"version":"<VERSION>"'],
  // The site panel bootstrap inlines the daemon version for its header span.
  [/"daemonVersion":"[^"]*"/g, '"daemonVersion":"<VERSION>"'],
  [/"pid":\d+/g, '"pid":<PID>'],
  [/"uptimeMs":\d+/g, '"uptimeMs":<MS>'],
  // `http://localhost:45116` in the bootstrap's management URLs.
  [/(?:[\w-]+\.)*[\w-]+:\d{2,5}\b/g, match => match.replace(/:\d{2,5}$/, m => m.replace(/\d/g, '0'))],
  // Volatile millisecond counters: age of the last request, its wall-clock.
  [/"idleMs":\d+/g, '"idleMs":<MS>'],
  [/"lastAccess":\d+/g, '"lastAccess":<MS>'],
  // `sleepingSinceAt` presence depends on which path woke the service (CLI wake
  // vs daemon-side publish); the instant itself is already masked, the field is
  // dropped here and tracked as DIV-002 instead of papered over per scenario.
  [/,"sleepingSinceAt":"[^"]*"/g, ''],
  // `\\u2026` is fine in a string; this keeps the rule list together.
  [/"sharedPorts":\[[^\]]*\]/g, match => `"sharedPorts":[${'0'.repeat((match.match(/\d/g) ?? []).length)}]`],
  [/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '<TIMESTAMP>'],
]

/**
 * Masks for the bootstrap JSON only.
 *
 * The payload is *data*, so a long digit run in it is a port or a byte count;
 * the app script next to it keeps its own numbers (a changed constant there is
 * a real difference, and `maskScript` must not erase it).
 */
const BOOTSTRAP_RULES = [
  ...SCRIPT_RULES,
  [/\b\d{4,}\b/g, '<N>'],
]

/** Mask the bootstrap JSON: `maskScript` plus the data-only rules. */
export function maskBootstrap(text, extra = []) {
  let out = String(text)
  for (const [pattern, replacement] of [...extra, ...BOOTSTRAP_RULES])
    out = out.replace(pattern, replacement)
  return out
}

/** Mask a script body: same idea as `maskText`, different rule set. */
export function maskScript(text, extra = []) {
  let out = String(text)
  for (const [pattern, replacement] of [...extra, ...SCRIPT_RULES])
    out = out.replace(pattern, replacement)
  return out
}

/** Normalise whitespace so indentation and wrapping are not compared. */
export function collapse(text) {
  return maskText(text).replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').trim()
}