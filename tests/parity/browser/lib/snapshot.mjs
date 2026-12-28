//! Semantic DOM snapshots for side-to-side comparison.
//!
//! A snapshot is plain data: selectors, text and state markers only. No
//! computed styles, no pixel geometry, no digest of the full document. Every
//! volatile value is normalized by `dynamic.mjs` when the runner compares two
//! snapshots, so helpers here return the raw semantic state.

/** Text of an element, collapsed to single spaces and trimmed. */
function text(node) {
  return node ? node.textContent.replace(/\s+/g, ' ').trim() : null
}

/**
 * Global console: service rows and the meta line. The resource sample (CPU/RSS
 * line) is housekeeping that lands on whichever poll round the daemon answers
 * on, so it is excluded from the resting-state comparison, same as the
 * per-site panel's resource sample and log tail.
 */
export async function collectGlobal(page) {
  return page.evaluate(() => {
    const byId = id => document.getElementById(id)?.textContent.replace(/\s+/g, ' ').trim() ?? null
    const rows = [...document.querySelectorAll('#services-body tr.service-row')].map(row => ({
      id: row.querySelector('code')?.textContent.trim() ?? null,
      state: row.querySelector('.dot')?.className.replace('dot ', '') ?? null,
      actions: [...row.querySelectorAll('button[data-action]')].map(button => button.dataset.action),
    }))
    return {
      rowCount: rows.length,
      rows,
      meta: byId('global-status-meta'),
    }
  })
}

/**
 * Site panel: lifecycle fields, action buttons and dependency rows.
 *
 * The resource sample, the log tail and the transient action/dependency result
 * line are housekeeping that lands on whatever round the daemon answers on;
 * their timing differs under load, so they are not part of the resting state
 * comparison. The log stream is verified explicitly in the SSE spec, and the
 * resource/status poll kinds are checked through the recorded request sequence.
 */
export async function collectSite(page) {
  return page.evaluate(() => {
    const field = name => {
      const node = document.querySelector(`[data-field="${name}"]`)
      return node ? node.textContent.replace(/\s+/g, ' ').trim() : null
    }
    const log = document.querySelector('#log-region')
    return {
      title: field('title'),
      state: field('state-text'),
      stateError: field('state-error'),
      command: field('command'),
      cwd: field('cwd'),
      connections: field('connections'),
      actions: [...document.querySelectorAll('[data-region="actions"] button[data-action]')].map(b => b.dataset.action),
      deps: [...document.querySelectorAll('[data-region="dependencies"] [data-dep-row]')].map(el => el.dataset.depRow),
      hasAddDependency: !!document.querySelector('[data-dep-add]'),
      openEditors: document.querySelectorAll('[data-dep-rows] .deps-editor').length,
      logPresent: !!log,
    }
  })
}

/** Serialized outerHTML of one container, for an optional structural check. */
export async function containerHtml(page, selector) {
  return page.evaluate(sel => document.querySelector(sel)?.outerHTML ?? null, selector)
}
