import type { ProjectPageBootstrap } from './project-view-types'
import { DEFAULT_DASHBOARD_SITE_PATH } from './dashboard-config'
import { DASHBOARD_ICON } from './dashboard-icon'
import { renderProjectTemplate } from './project-view-stx.js'
// @ts-expect-error Bun's text loader embeds this STX asset in the compiled executable.
import template from './project-view.stx' with { type: 'text' }
// @ts-expect-error Bun's text loader embeds generated CSS; no runtime checkout is needed.
import style from './project-view.css' with { type: 'text' }
// @ts-expect-error The text import intentionally loads source, not the controller's exports.
import clientSource from './project-view-client.ts' with { type: 'text' }

const copy = {
  zh: {
    title: 'RPX 服务', management: '管理控制台', contextLabel: '当前项目',
    refresh: '刷新', refreshLabel: '重新读取项目配置并刷新服务状态',
    listLabel: '项目服务', service: '服务', directory: '相对目录', status: '状态', actions: '操作',
    loading: '正在加载服务…', connecting: '连接中', javascriptRequired: '请启用 JavaScript 以查看并管理服务。',
  },
  en: {
    title: 'RPX services', management: 'Management console', contextLabel: 'Current project',
    refresh: 'Refresh', refreshLabel: 'Reload project configuration and refresh service state',
    listLabel: 'Project services', service: 'Service', directory: 'Relative directory', status: 'Status', actions: 'Actions',
    loading: 'Loading services…', connecting: 'Connecting', javascriptRequired: 'Enable JavaScript to view and manage services.',
  },
} as const

/** Encode directive characters too: STX passes must never re-evaluate project text. */
function templateText(value: string): string {
  const entities: Record<string, string> = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;', [String.fromCharCode(34)]: '&quot;', [String.fromCharCode(39)]: '&#39;',
    '{': '&#123;', '}': '&#125;', '@': '&#64;',
  }
  return value.replace(/[&<>"'{}@]/g, character => entities[character])
}

function managementLink(value: string): string {
  if (/[\u0000-\u0020\\]/.test(value))
    return ''
  if (value.startsWith('/') && !value.startsWith('//'))
  return value
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : ''
  }
  catch {
    return ''
  }
}

let browserScript: string | undefined

/** Same-origin asset endpoint; compile source once without any runtime filesystem access. */
export function projectViewClientResponse(): Response {
  browserScript ??= new Bun.Transpiler({ loader: 'ts', target: 'browser' }).transformSync(clientSource)
  return new Response(browserScript, { headers: {
    'content-type': 'text/javascript; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  } })
}

export function projectViewStyleResponse(): Response {
  return new Response(style, { headers: {
    'content-type': 'text/css; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  } })
}

/** Render only safe display metadata; services, commands, env and absolute cwd are never bootstrapped. */
export function renderProjectViewPage(input: ProjectPageBootstrap): Response {
  if (!input.apiBase.startsWith('/') || input.apiBase.startsWith('//') || /[\u0000-\u0020\\#]/.test(input.apiBase))
    throw new Error('Project API base must be a same-origin path')
  const apiUrl = new URL(input.apiBase, 'http://rpx.invalid')
  const assetBase = apiUrl.pathname.replace(/\/$/, '')
  // Keep configuration/root query context intact; assets need only the static path.
  const apiBase = `${assetBase}${apiUrl.search}`
  const locale = input.locale === 'en' ? 'en' : 'zh'
  const theme = input.theme === 'dark' || input.theme === 'system' ? input.theme : 'light'
  // 跳转入口只接受同源路径；调用方没给或给了别的东西都退回默认 /open。
  const requestedOpen = input.openPath
  const openPath = typeof requestedOpen === 'string' && requestedOpen.startsWith('/') && !requestedOpen.startsWith('//')
    && !/[\u0000-\u0020\\#?]/.test(requestedOpen) ? requestedOpen : '/open'
  // 服务面板同样是站点内的同源路径，只接受站点内路径；缺省用 dashboard 的默认 sitePath。
  const requestedPanel = input.panelPath
  const panelPath = typeof requestedPanel === 'string' && requestedPanel.startsWith('/') && !requestedPanel.startsWith('//')
    && !/[\u0000-\u0020\\#?]/.test(requestedPanel) ? requestedPanel : `${DEFAULT_DASHBOARD_SITE_PATH}/`
  // Explicit allowlist is intentional, even when a caller structurally supplies extra fields.
  const bootstrap: ProjectPageBootstrap = {
    apiBase, openPath, panelPath, managementUrl: managementLink(input.managementUrl), name: input.name,
    branch: input.branch, embed: input.embed === true, theme, locale, expiresAt: input.expiresAt,
  }
  const context = {
    ...copy[locale], locale, theme, embed: bootstrap.embed ? '1' : '0', standalone: !bootstrap.embed,
    name: templateText(bootstrap.name), branch: bootstrap.branch ? templateText(bootstrap.branch) : '',
    managementUrl: templateText(bootstrap.managementUrl),
    styleUrl: templateText(`${assetBase}/style.css`),
    icon: templateText(DASHBOARD_ICON),
    // STX protects whole <script> tags (including attributes), so insert this trusted
    // tag via a raw expression; the only variable is already attribute-escaped.
    clientScriptTag: `<script type="module" src="${templateText(`${assetBase}/client.js`)}"></script>`,
    bootstrapBase64: Buffer.from(JSON.stringify(bootstrap), 'utf8').toString('base64'),
  }
  const html = renderProjectTemplate(template, context)
  return new Response(html, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'`,
  } })
}
