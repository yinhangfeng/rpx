//! Dynamic values the pages interpolate at render time.
//!
//! The page bodies are static templates; everything below is a value that cannot
//! match between two runs *by construction* — a uid minted per install, a pid, a
//! wall-clock stamp, a byte counter, the daemon's own version. Each rule is
//! deliberately narrow: it names the exact context (JSON key, data field, header)
//! instead of replacing bare digits, so a port, a column width or a markup
//! difference can never be normalized away.
//!
//! Anything that is not listed here must match byte for byte. When a new
//! difference shows up, decide whether it is genuinely dynamic (add a rule,
//! justified) or a port defect (fix the Rust side) — never widen a rule to hide a
//! defect.

/**
 * `re` runs over the *text* of a response body; `to` is the placeholder.
 *
 * `why` documents why the value cannot be equal on both sides, and is what a
 * failure report shows when a rule fires.
 */
export const DYNAMIC = [
  {
    name: 'uid',
    why: 'the 32-hex service uid is minted per registration',
    re: /\b[0-9a-f]{32}\b/g,
    to: '<uid>',
  },
  {
    name: 'pid',
    why: 'each side spawns its own process, so the pid differs',
    // Valid JSON either way, so the bootstrap literal still parses.
    re: /("pid":)(\d+)/g,
    to: '$1"<pid>"',
  },
  {
    name: 'pid-field',
    why: 'each side spawns its own process, so the pid differs',
    re: /(data-field="pid"[^>]*>)(\d+)(<)/g,
    to: '$1<pid>$3',
  },
  {
    name: 'sandbox-side-path',
    why: 'each side runs in its own isolated HOME, so its state path names the side',
    re: /\/work\/[^/\s"]+\/(?:ts|rust)\//g,
    to: '/work/<scenario>/<side>/',
  },
  {
    name: 'instance-id',
    why: 'the daemon mints a fresh instance id on every boot',
    re: /("instanceId":)"[0-9a-f-]{36}"/g,
    to: '$1"<instance-id>"',
  },
  {
    name: 'iso-time',
    why: 'timestamps come from the wall clock',
    re: /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\b/g,
    to: '<ts>',
  },
  {
    name: 'version',
    why: 'the Rust build is 0.14.x while the pinned baseline is 0.13.x',
    re: /("(?:version|daemonVersion)":)"[^"]*"/g,
    to: '$1"<version>"',
  },
  {
    name: 'version-label',
    why: 'the Rust build is 0.14.x while the pinned baseline is 0.13.x',
    re: /rpx v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/g,
    to: 'rpx v<version>',
  },
  {
    name: 'last-access',
    why: 'activity.lastAccess is a wall-clock stamp of the last request',
    // A 13-digit epoch range, so a missing stamp (`0`) still shows up as a
    // difference instead of being folded into the placeholder.
    re: /("lastAccess":)1\d{12}/g,
    to: '$1"<ms>"',
  },
  {
    name: 'duration-ms',
    why: 'uptime / idle counters are measured from spawn time',
    re: /("(?:uptimeMs|idleMs|sinceMs|ageMs|durationMs)":)\d+/g,
    to: '$1"<ms>"',
  },
  {
    name: 'sampled-at',
    why: 'the resource sample is stamped when the request is answered',
    re: /("(?:sampledAt|collectedAt|at)":)\d+/g,
    to: '$1"<ms>"',
  },
  {
    name: 'byte-count',
    why: 'rss/read-write counters are sampled from the live process',
    re: /("(?:rss|cpu|memory|cpuPercent|rssBytes|conns|connections|requests)":)(?:\d+(?:\.\d+)?)/g,
    to: '$1"<sample>"',
  },
  {
    name: 'certificate',
    why: 'each install mints its own CA key material',
    re: /(-----BEGIN [A-Z ]+-----)[\s\S]*?(-----END [A-Z ]+-----)/g,
    to: '$1<certificate>$2',
  },
  {
    name: 'duration-text',
    why: 'uptime / idle cells render a relative duration',
    re: /(data-field="(?:uptime|idle)"[^>]*>)[^<]*(<)/g,
    to: '$1<duration>$2',
  },
  {
    name: 'resources-text',
    why: 'the resource cell renders sampled cpu / rss values',
    re: /(data-field="resources"[^>]*>)[^<]*(<)/g,
    to: '$1<resources>$2',
  },
]

/** One `{name: count}` map, so a report can say which rules fired where. */
export function normalize(text) {
  const hits = {}
  let out = text
  for (const rule of DYNAMIC) {
    out = out.replace(rule.re, (...args) => {
      hits[rule.name] = (hits[rule.name] ?? 0) + 1
      // Support `$1`-style back-references the way String.replace does.
      return rule.to.replace(/\$(\d)/g, (_, index) => args[Number(index)] ?? '')
    })
  }
  return { text: out, hits }
}

/**
 * The bootstrap JSON, which is compared structurally rather than byte for byte.
 *
 * A server-rendered page embeds `window.__RPX__ = {...}`; the object is data, not
 * markup, so a key order difference is reported as such instead of being mixed
 * into a byte diff. The field set still has to match exactly: a missing or extra
 * key changes what the panel script reads.
 */
const BOOTSTRAP_RE = /window\.__RPX__ = (\{[\s\S]*?\})\n<\/script>/

/** Split a page body into the parts around its bootstrap JSON literal. */
export function splitBootstrap(text) {
  const match = BOOTSTRAP_RE.exec(text)
  if (!match)
    return null
  return {
    before: text.slice(0, match.index),
    json: match[1],
    after: text.slice(match.index + match[0].length),
  }
}

/** Structural comparison of two JSON literals; key order is recorded, not fatal. */
export function compareJson(left, right) {
  let a
  let b
  try {
    a = JSON.parse(left)
  }
  catch (error) {
    return { ok: false, reason: `left bootstrap JSON does not parse: ${error.message}` }
  }
  try {
    b = JSON.parse(right)
  }
  catch (error) {
    return { ok: false, reason: `right bootstrap JSON does not parse: ${error.message}` }
  }
  return compareValues(a, b, '')
}

function compareValues(a, b, path) {
  const kind = value => (Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value)
  if (kind(a) !== kind(b))
    return { ok: false, reason: `${path || '<root>'}: kind ${kind(a)} vs ${kind(b)}` }
  if (Array.isArray(a)) {
    if (a.length !== b.length)
      return { ok: false, reason: `${path}: length ${a.length} vs ${b.length}` }
    for (let i = 0; i < a.length; i += 1) {
      const nested = compareValues(a[i], b[i], `${path}[${i}]`)
      if (!nested.ok)
        return nested
    }
    return { ok: true }
  }
  if (a !== null && typeof a === 'object') {
    const leftKeys = Object.keys(a)
    const rightKeys = Object.keys(b)
    const missing = leftKeys.filter(key => !rightKeys.includes(key))
    const extra = rightKeys.filter(key => !leftKeys.includes(key))
    if (missing.length > 0 || extra.length > 0)
      return { ok: false, reason: `${path || '<root>'}: keys differ (missing ${JSON.stringify(missing)}, extra ${JSON.stringify(extra)})` }
    // Field *set* is identical; a different order is cosmetic for data but still
    // worth reporting, because the baseline writes insertion order.
    const ordered = leftKeys.join(',') === rightKeys.join(',')
    for (const key of leftKeys) {
      const nested = compareValues(a[key], b[key], `${path}.${key}`)
      if (!nested.ok)
        return nested
    }
    return { ok: true, ordered }
  }
  if (a !== b)
    return { ok: false, reason: `${path || '<root>'}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}` }
  return { ok: true, ordered: true }
}