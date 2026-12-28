//! Pure dynamic-value normalization, centralized in the browser harness.
//!
//! The two sides run in isolated installs, so they mint different uids/pids,
//! bind different ports, boot at different instants and carry different build
//! versions. Those values can never match by construction; everything else in
//! an observation must match exactly. Rules are deliberately narrow: they
//! name the volatile kind rather than replacing bare digits, so a real
//! difference can never be normalized away.
//!
//! The harness applies these rules to request bodies, request paths and DOM
//! snapshots. Specs must not add their own per-case masking.

/**
 * Rule: `re` runs over text, `to` keeps `$1`-style back-references.
 * `name` is what a failure report shows when the rule fires.
 */
const RULES = [
  // 32-hex service uid, minted per registration.
  { name: 'uid', re: /\b[0-9a-f]{32}\b/g, to: '<uid>' },
  // 8-hex uid shorthand shown in a label.
  { name: 'uid8', re: /\b[0-9a-f]{8}\b/g, to: '<uid8>' },
  // PID inside a JSON payload (`"pid":12345`).
  { name: 'pid', re: /("pid":)\d+/g, to: '$1"<pid>"' },
  // Resource sample: `CPU 12.3% · RSS 45.6 MiB · 2 processes` — the sample is
  // taken at each side's own instant, only the unit and shape are signal.
  {
    name: 'resources-text',
    re: /CPU \d+(?:\.\d+)?% · RSS \d+(?:\.\d+)? (?:[KMGT]i?B|B) · \d+ processes/g,
    to: '<resources>',
  },
  // `host:port`, IPv4:port, `[::1]:port`, `localhost:port`.
  {
    name: 'host-port',
    re: /\b((?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|localhost|[\w-]+\.[\w-]+):\d{2,5}\b/g,
    to: '<host-port>',
  },
  // Bare `:port` in a href or log line.
  { name: 'bare-port', re: /:\d{4,5}\b/g, to: ':<port>' },
  // ISO 8601 wall-clock instant, with or without milliseconds / offset.
  {
    name: 'iso-time',
    re: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g,
    to: '<ts>',
  },
  // `toLocaleString()` output: `12/23/2026, 0:00:52 PM`.
  {
    name: 'locale-time',
    re: /\b\d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2}:\d{2} (?:AM|PM)\b/g,
    to: '<ts>',
  },
  // Human duration: `3s`, `1.2s`, `850ms`, `2m`, `1h`, `4d`.
  { name: 'duration', re: /\b\d+(?:\.\d+)?\s?(?:ms|s|m|h|d)\b/g, to: '<duration>' },
  // Daemon version label, e.g. `rpx v0.14.0-alpha.2`.
  { name: 'version-label', re: /rpx v\d+\.\d+\.\d+(?:-[\w.]+)?/g, to: 'rpx v<version>' },
  // Version fields inside a JSON payload.
  { name: 'version-field', re: /("(?:version|daemonVersion)":)"[^"]*"/g, to: '$1"<version>"' },
  // A sandbox path embeds the side (`.../ts/home/...` vs `.../rust/home/...`).
  { name: 'work-path', re: /[^"'\s]*\/target\/parity\/(?:browser\/)?work\/[^"'\s]*/g, to: '<work>' },
  // Remaining long digit run: live pid, byte sample, sample counter. Single-
  // digit counts (HTTP/WS connections, service count) stay untouched.
  { name: 'number', re: /\b\d{4,}\b/g, to: '<n>' },
]

/** Apply every rule to `text` and return the normalized string. */
export function normalizeText(text) {
  if (text == null)
    return text
  let out = String(text)
  for (const rule of RULES)
    out = out.replace(rule.re, rule.to)
  return out
}

/** Replace a service uid (full or shorthand) inside a request path. */
function normalizePath(path) {
  return path
    .replace(/\b[0-9a-f]{32}\b/g, '<uid>')
    .replace(/\b[0-9a-f]{8}\b/g, '<uid8>')
}

/** Deep-normalize a parsed JSON body: sort keys, mask volatile values. */
function canonical(value) {
  if (typeof value === 'string')
    return normalizeText(value)
  if (Array.isArray(value))
    return value.map(canonical)
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort().map(key => [key, canonical(value[key])])
    return Object.fromEntries(entries)
  }
  return value
}

/** Normalize a raw request body: JSON is parsed and canonicalized, else masked as text. */
function normalizeBody(raw) {
  let parsed
 try {
    parsed = JSON.parse(raw)
  }
  catch {
    return normalizeText(raw)
  }
  return canonical(parsed)
}

/**
 * Normalize one tracked request for side-to-side comparison.
 *
 * The record keeps method, path, query, body and the action header — the parts
 * that are part of the interaction contract. Timestamps and ports are masked.
 */
export function normalizeRequest(request) {
  const record = { method: request.method, path: normalizePath(request.path) }
  if (request.query)
    record.query = normalizeText(request.query)
  if (request.body != null && request.body !== '')
    record.body = normalizeBody(request.body)
  if (request.actionHeader != null)
    record.actionHeader = request.actionHeader
  return record
}

/**
 * Normalize an arbitrary observed value (DOM snapshot object, array or string).
 * Object keys are sorted so key order is never a comparison difference.
 */
export function normalizeValue(value) {
  if (typeof value === 'string')
    return normalizeText(value)
  if (Array.isArray(value))
    return value.map(normalizeValue)
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort().map(key => [key, normalizeValue(value[key])])
    return Object.fromEntries(entries)
  }
  return value
}
