//! What a page is: structure, computed style, geometry and pixels.
//!
//! Three layers, because each catches a class of difference the others miss:
//!
//! * **DOM digest** — every element, its id/class/data-*/aria-* attributes and
//!   its text, as one indented string. Catches a missing node, a renamed class,
//!   a button that never got rendered, copy that drifted.
//! * **computed style** — a fixed property list on a fixed selector list.
//!   Catches a different colour, font, spacing, radius or layout mode on a node
//!   that exists on both sides.
//! * **pixels** — a full-page screenshot. Catches everything the first two
//!   cannot see, e.g. a rule that changes where a box lands.

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { DROP_LINE_PATTERNS, NEUTRALIZERS, maskBootstrap, maskScript, maskText } from './mask.mjs'

/**
 * Rewrite volatile values in the live DOM before anything is observed.
 *
 * Doing it in the page (rather than only in the digest) is what makes the
 * *pixels* comparable: a port that differs between the two daemons would
 * otherwise shift glyphs, and a longer version string would widen the header.
 * Script and style bodies are left alone — a different app script must fail.
 */
export async function neutralize(page) {
  await page.evaluate(({ rules, dropLines }) => {
    const dropLine = dropLines.map(pattern => new RegExp(pattern))
    const compiled = rules.map(rule => ({ ...rule, regex: new RegExp(rule.pattern, rule.flags) }))
    const mask = (match, rule) => {
      if (rule.how === 'literal')
        return rule.value
      if (rule.how === 'digits')
        return match.replace(/\d/g, '0')
      // `fill`: every character becomes the rule's value, width preserved. For
      // values whose glyphs differ (a hex uid: `a` is narrower than `4`) zeroing
      // the digits would still move pixels.
      if (rule.how === 'fill')
        return rule.value.repeat(match.length / rule.value.length)
      // `zeroPad`: zero every digit and pad the integer run to a fixed width.
      // A live memory sample is a different number on each side (and on each
      // run), so its *width* is noise while its unit is signal.
      if (rule.how === 'zeroPad')
        return match.replace(/\d+(\.\d+)?/, (run) => {
          const dot = run.indexOf('.')
          const whole = dot < 0 ? run : run.slice(0, dot)
          const width = Math.max(whole.length, rule.value)
          const padded = '0'.repeat(width)
          return dot < 0 ? padded : `${padded}.${'0'.repeat(run.length - dot - 1)}`
        })
      // `address`: keep the four groups and the port, zero every digit.
      const colon = match.lastIndexOf(':')
      return `000.000.000.000:${'0'.repeat(match.length - colon - 1)}`
    }
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT)
    const nodes = []
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement?.tagName
      if (parent === 'SCRIPT' || parent === 'STYLE')
        continue
      nodes.push(walker.currentNode)
    }
    for (const node of nodes) {
      let text = node.nodeValue ?? ''
      if (text.includes('\n') && dropLine.some(regex => regex.test(text)))
        text = text.split('\n').filter(line => !dropLine.some(regex => regex.test(line))).join('\n')
      for (const rule of compiled)
        text = text.replace(rule.regex, match => mask(match, rule))
      if (text !== node.nodeValue)
        node.nodeValue = text
    }
  }, { rules: NEUTRALIZERS, dropLines: DROP_LINE_PATTERNS })
}

/** Properties compared for every selector a spec names. */
export const STYLE_PROPERTIES = [
  'display',
  'position',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'color',
  'background-color',
  'border-top-width',
  'border-top-color',
  'border-radius',
  'box-shadow',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'gap',
  'flex-direction',
  'align-items',
  'justify-content',
  'grid-template-columns',
  'table-layout',
  'white-space',
  'text-overflow',
  'overflow-x',
  'max-width',
  'opacity',
  'text-transform',
  'letter-spacing',
]

/**
 * Structural digest of the current document.
 *
 * A script/style body is not inlined (the app script alone is hundreds of
 * lines) but its length is recorded, so a page that ships a different script
 * still fails. Whitespace inside text is collapsed and every volatile value is
 * masked, which is what makes the digest comparable across two daemons.
 */
/** Marks a digest line whose payload is a script body (masked differently). */
const SCRIPT_MARK = '<script:text> '
/** Marks the digest line that carries the bootstrap JSON. */
const BOOTSTRAP_MARK = '<bootstrap:text> '

export async function domDigest(page, { masks = [] } = {}) {
  const raw = await page.evaluate(({ scriptMark, bootstrapMark }) => {
    const SCRIPT_MARK = scriptMark
    const BOOTSTRAP_MARK = bootstrapMark
    const lines = []
    const walk = (element, depth) => {
      const pad = '  '.repeat(depth)
      const tag = element.tagName.toLowerCase()
      const classes = (element.getAttribute('class') ?? '').split(/\s+/).filter(Boolean).sort()
      const attributes = [...element.attributes]
        .filter(attribute => attribute.name !== 'class' && attribute.name !== 'style')
        .filter(attribute => !attribute.name.startsWith('on'))
        .map(attribute => `${attribute.name}=${JSON.stringify(attribute.value)}`)
      const open = `<${tag}${classes.length > 0 ? `.${classes.join('.')}` : ''}${attributes.length > 0 ? ` ${attributes.join(' ')}` : ''}>`
      lines.push(`${pad}${open}`)
      if (tag === 'script') {
        // The page's whole behaviour lives here, so it is compared as text: a
        // drifted escape (`'\\n'` for `'\n'`) is a behaviour difference that a
        // pixel diff would only surface later, somewhere else.
        const body = (element.textContent ?? '').trim()
        const boot = /^window\.__RPX__\s*=\s*([\s\S]*)$/.exec(body)
        if (boot) {
          try {
            // Key order is not part of the contract; the payload is.
            const canonical = (value) => {
              if (Array.isArray(value))
                return value.map(canonical)
              if (value && typeof value === 'object')
                return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
              return value
            }
            lines.push(`${pad}  ${BOOTSTRAP_MARK}${JSON.stringify(canonical(JSON.parse(boot[1])))}`)
            return
          }
          catch {
            // Not valid JSON: fall through and compare the raw body.
          }
        }
        // One digest line per script: the marker decides the mask set, so a
        // body split over many lines would mask its code with the wrong rules.
        lines.push(`${pad}  ${SCRIPT_MARK}${JSON.stringify(body)}`)
        return
      }
      if (tag === 'style' || tag === 'title') {
        lines.push(`${pad}  #${(element.textContent ?? '').length} chars`)
        return
      }
      for (const node of element.childNodes) {
        if (node.nodeType === 3) {
          const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim()
          if (text)
            lines.push(`${pad}  "${text}"`)
        }
        else if (node.nodeType === 1) {
          walk(node, depth + 1)
        }
        else if (node.nodeType === 8) {
          lines.push(`${pad}  <!-- ${(node.textContent ?? '').trim()} -->`)
        }
      }
    }
    if (document.documentElement)
      walk(document.documentElement, 0)
    return lines.join('\n')
  }, { scriptMark: SCRIPT_MARK, bootstrapMark: BOOTSTRAP_MARK })
  return raw
    .split('\n')
    .map((line) => {
      for (const [marker, mask] of [[BOOTSTRAP_MARK, maskBootstrap], [SCRIPT_MARK, maskScript]]) {
        const at = line.indexOf(marker)
        if (at >= 0)
          return line.slice(0, at + marker.length) + mask(line.slice(at + marker.length), masks)
      }
      return maskText(line, masks)
    })
    .join('\n')
}

/**
 * Computed style plus border box for each selector.
 *
 * A selector that matches nothing yields `null` for that entry — a missing node
 * is a difference, not a skipped comparison.
 */
export async function styleSnapshot(page, selectors, { masks = [] } = {}) {
  const snapshot = await page.evaluate(({ selectors, properties }) => {
    const visibleText = (root) => {
      const chunks = []
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const tag = walker.currentNode.parentElement?.tagName
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TITLE')
          continue
        const text = (walker.currentNode.nodeValue ?? '').replace(/\s+/g, ' ').trim()
        if (text)
          chunks.push(text)
      }
      return chunks.join(' ')
    }
    const result = {}
    for (const selector of selectors) {
      const element = document.querySelector(selector)
      if (!element) {
        result[selector] = null
        continue
      }
      const computed = getComputedStyle(element)
      const style = {}
      for (const property of properties)
        style[property] = computed.getPropertyValue(property)
      const box = element.getBoundingClientRect()
      result[selector] = {
        style,
        box: {
          x: Math.round(box.x),
          y: Math.round(box.y),
          width: Math.round(box.width),
          height: Math.round(box.height),
        },
        // Visible text only: `textContent` would inline the bootstrap JSON and
        // the whole app script, which is where the per-side sandbox paths live.
        text: visibleText(element),
      }
    }
    return result
  }, { selectors, properties: STYLE_PROPERTIES })
  // Only the text of a node can hold a volatile value; masking the serialised
  // map would rewrite numbers (`"width":1440` looks like a `:port`).
  for (const entry of Object.values(snapshot)) {
    if (entry && typeof entry.text === 'string')
      entry.text = maskText(entry.text, masks)
  }
  return snapshot
}

/** Full-page screenshot with animations and carets out of the way. */
export async function screenshot(page) {
  return page.screenshot({ fullPage: true, animations: 'disabled', caret: 'hide', scale: 'css' })
}

/** Persist one artifact, creating parents as needed. */
export function saveArtifact(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data)
  return path
}

/**
 * Wait until the page stops changing.
 *
 * The console paints from its bootstrap document and then patches itself from
 * `fetch` calls; how many of those land before a screenshot is a race, not a
 * behaviour. Two identical digests in a row mean the page reached its resting
 * state, so the comparison sees the same amount of work on both sides.
 */
export async function settle(page, { masks = [], attempts = 40, intervalMs = 75 } = {}) {
  // The console patches itself from `fetch` calls fired at load; comparing
  // before they land would compare "still loading" against "loaded". Wait for
  // the network to go quiet first, then for the DOM to stop changing.
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
  await neutralize(page)
  let previous = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await domDigest(page, { masks })
    if (current === previous)
      return current
    previous = current
    await page.waitForTimeout(intervalMs)
  }
  return previous
}

/**
 * Everything a static page comparison needs, in one call.
 *
 * Specs that drive an interaction collect the same three layers after each
 * step, so a difference points at the step that caused it.
 */
export async function observe(page, { selectors = [], masks = [] } = {}) {
  const dom = await settle(page, { masks })
  return {
    dom,
    styles: selectors.length > 0 ? await styleSnapshot(page, selectors, { masks }) : null,
    shot: await screenshot(page),
  }
}