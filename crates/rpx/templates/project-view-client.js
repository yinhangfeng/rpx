<!--
  Generated from the pinned TS baseline; do not edit by hand.
  source: packages/rpx/src/project-view-client.ts · Bun.Transpiler({ loader: ts, target: browser })
  regenerate: node tests/parity/tools/extract-templates.mjs
-->
const messages = {
  zh: {
    start: "启动",
    stop: "停止",
    restart: "重启",
    starting: "启动中",
    stopping: "停止中",
    restarting: "重启中",
    unregistered: "未登记",
    unknown: "未知",
    sleeping: "休眠",
    running: "运行中",
    failed: "失败",
    active: "可访问",
    stopped: "已停止",
    refresh: "刷新",
    refreshing: "刷新中",
    loading: "正在加载服务…",
    empty: "此项目还没有服务，请检查项目配置后刷新。",
    synced: "实时更新",
    connecting: "连接中",
    count: "个服务",
    preview: "预览服务",
    panel: "服务面板",
    open: "固定链接",
    confirmStop: "停止此服务？",
    confirmRestart: "重启此服务？",
    cancel: "取消",
    expired: "项目链接已过期，请从项目重新打开。",
    unavailable: "暂时无法获取状态，将自动重试。",
    config: "项目配置读取失败，当前显示已有状态。请检查配置后刷新。",
    timeout: "请求超时，请查看当前状态。",
    failure: "操作未完成，请查看当前状态。",
    busy: "另一项操作正在进行，请稍后重试。",
    invalid: "服务状态响应无效，将自动重试。",
    outside: "此服务不在项目范围内",
    missing: "服务已变化，请刷新后重试。"
  },
  en: {
    start: "Start",
    stop: "Stop",
    restart: "Restart",
    starting: "Starting",
    stopping: "Stopping",
    restarting: "Restarting",
    unregistered: "Unregistered",
    unknown: "Unknown",
    sleeping: "Sleeping",
    running: "Running",
    failed: "Failed",
    active: "Available",
    stopped: "Stopped",
    refresh: "Refresh",
    refreshing: "Refreshing",
    loading: "Loading services…",
    empty: "No project services. Check project configuration, then refresh.",
    synced: "Live updates",
    connecting: "Connecting",
    count: "services",
    preview: "Preview service",
    panel: "Service panel",
    open: "Stable link",
    confirmStop: "Stop this service?",
    confirmRestart: "Restart this service?",
    cancel: "Cancel",
    expired: "This project link has expired. Open it again from the project.",
    unavailable: "State is unavailable. Retrying automatically.",
    config: "Project configuration could not be loaded. Showing known state. Check configuration, then refresh.",
    timeout: "Request timed out. Check the current state.",
    failure: "Action did not complete. Check the current state.",
    busy: "Another action is in progress. Try again shortly.",
    invalid: "Invalid state response. Retrying automatically.",
    outside: "This service is outside the project",
    missing: "The service has changed. Refresh and try again."
  }
};
export function projectRowIdentity(row) {
  return row.ref !== null ? `ref:${row.ref}` : `key:${row.key}`;
}
export function projectOpenLink(openPath, configPath, ref, target, preferLocal = false) {
  if (!openPath.startsWith("/") || openPath.startsWith("//") || /[\u0000-\u0020\\#?]/.test(openPath))
    return null;
  if (!configPath.startsWith("/") || configPath.startsWith("//") || !ref || /[\u0000-\u0020\\#?]/.test(ref))
    return null;
  if (target !== undefined && (!target.startsWith("/") || target.startsWith("//") || target.startsWith("/\\") || /[\u0000-\u001f\u007f]/.test(target)))
    return null;
  const url = new URL(openPath, "http://rpx.invalid");
  url.searchParams.set("path", configPath);
  url.searchParams.set("ref", ref);
  if (target !== undefined)
    url.searchParams.set("target", target);
  if (preferLocal)
    url.searchParams.set("local", "1");
  return `${url.pathname}${url.search}`;
}
export function safeProjectLink(value) {
  if (!value || /[\u0000-\u0020\\]/.test(value))
    return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
export const DEFAULT_PANEL_PATH = "/__rpx__/";
export function projectEntryConfig(apiBase) {
  if (!apiBase.startsWith("/") || apiBase.startsWith("//") || /[\u0000-\u0020\\#]/.test(apiBase))
    return null;
  let value;
  try {
    value = new URL(apiBase, "http://rpx.invalid").searchParams.get("path");
  } catch {
    return null;
  }
  return value !== null && value.startsWith("/") && !value.startsWith("//") && !/[\u0000-\u0020\\#?]/.test(value) ? value : null;
}
export function prefersLocalOrigin(hostname) {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "[::1]" || host === "0.0.0.0" || host === "::" || host === "[::]" || host.startsWith("127.");
}
export function projectRowLinks(row, project, openPath, panelPath = DEFAULT_PANEL_PATH, preferLocal = false) {
  const open = row.ref !== null && project !== null ? projectOpenLink(openPath, project.config, row.ref, undefined, preferLocal) : null;
  const panelEntry = row.ref !== null && project !== null ? projectOpenLink(openPath, project.config, row.ref, panelPath, preferLocal) : null;
  const site = preferLocal ? safeProjectLink(row.localUrl) ?? safeProjectLink(row.publicUrl) : safeProjectLink(row.publicUrl);
  const panel = preferLocal ? safeProjectLink(row.localDashboardUrl) ?? safeProjectLink(row.dashboardUrl) : safeProjectLink(row.dashboardUrl);
  return { preview: site ?? open, panel: panel ?? panelEntry, open };
}
function validState(value) {
  if (!value || typeof value !== "object")
    return false;
  const state = value;
  if (state.schemaVersion !== 1 || !Array.isArray(state.services) || !state.services.every((row) => row && typeof row === "object" && typeof row.key === "string" && typeof row.name === "string" && typeof row.directory === "string" && (row.ref === null || typeof row.ref === "string") && (row.uid === null || typeof row.uid === "string") && ["unregistered", "unknown", "sleeping", "starting", "running", "failed", "active", "stopped"].includes(row.state) && (row.publicUrl === null || typeof row.publicUrl === "string") && (row.dashboardUrl === null || typeof row.dashboardUrl === "string") && (row.localUrl === undefined || row.localUrl === null || typeof row.localUrl === "string") && (row.localDashboardUrl === undefined || row.localDashboardUrl === null || typeof row.localDashboardUrl === "string") && Array.isArray(row.actions) && row.actions.every((action) => ["start", "stop", "restart"].includes(action))))
    return false;
  return new Set(state.services.map(projectRowIdentity)).size === state.services.length;
}
export function projectViewEndpoint(apiBase, endpoint, refresh = false) {
  if (!apiBase.startsWith("/") || apiBase.startsWith("//") || /[\u0000-\u0020\\#]/.test(apiBase))
    throw new Error("Project API base must be a same-origin path");
  const url = new URL(apiBase, "http://rpx.invalid");
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${endpoint}`;
  if (refresh)
    url.searchParams.set("refresh", "1");
  else if (url.searchParams.has("refresh"))
    url.searchParams.delete("refresh");
  return `${url.pathname}${url.search}`;
}
export function createProjectViewSession(bootstrap, options) {
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? setTimeout;
  const clearTimer = options.clearTimer ?? clearTimeout;
  const snapshot = { state: null, loading: true, refreshing: false, expired: false, notice: null, busy: null, confirmation: null, errors: new Map };
  let closed = false;
  let started = false;
  let epoch = 0;
  let pollTimer;
  let expiryTimer;
  let controller;
  const requestTimers = new Set;
  const clearRequestTimers = () => {
    for (const timer of requestTimers)
      clearTimer(timer);
    requestTimers.clear();
  };
  const emit = () => {
    if (!closed)
      options.onChange(snapshot);
  };
  const cancelPoll = () => {
    if (pollTimer !== undefined)
      clearTimer(pollTimer);
    pollTimer = undefined;
  };
  const expire = () => {
    if (bootstrap.expiresAt === null)
      return;
    snapshot.expired = true;
    snapshot.loading = false;
    snapshot.refreshing = false;
    snapshot.confirmation = null;
    snapshot.busy = null;
    snapshot.notice = "expired";
    epoch++;
    cancelPoll();
    controller?.abort();
    clearRequestTimers();
    if (expiryTimer !== undefined)
      clearTimer(expiryTimer);
    emit();
  };
  const usable = () => {
    if (closed || snapshot.expired)
      return false;
    if (bootstrap.expiresAt !== null && now() >= bootstrap.expiresAt) {
      expire();
      return false;
    }
    return true;
  };
  const apply = (value) => {
    if (!validState(value))
      throw new Error("invalid-output");
    snapshot.state = value;
    snapshot.notice = value.configError ?? null;
    const confirmation = snapshot.confirmation;
    if (confirmation && !value.services.some((row) => projectRowIdentity(row) === confirmation.key && !row.outsideProject && row.actions.includes(confirmation.action)))
      snapshot.confirmation = null;
  };
  const schedule = () => {
    cancelPoll();
    if (usable())
      pollTimer = setTimer(() => {
        poll(false);
      }, 2000);
  };
  async function send(endpoint, init, timeout, refresh = false) {
    const active = new AbortController;
    controller = active;
    let timedOut = false;
    const timeoutTimer = setTimer(() => {
      timedOut = true;
      active.abort();
    }, timeout);
    requestTimers.add(timeoutTimer);
    try {
      const response = await request(projectViewEndpoint(bootstrap.apiBase, endpoint, refresh), { ...init, signal: active.signal, cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer" });
      const payload = await response.json().catch(() => null);
      const failure = payload && typeof payload === "object" && "reason" in payload ? payload.reason : null;
      if (response.status === 410 || failure === "expired") {
        if (bootstrap.expiresAt === null)
          throw new Error("unavailable");
        expire();
        throw new Error("expired");
      }
      if (!response.ok && !(init.method === "POST" && payload && typeof payload === "object" && ("ok" in payload)))
        throw new Error(typeof failure === "string" ? failure : "unavailable");
      return payload;
    } catch (error) {
      if (timedOut)
        throw new Error("timeout");
      throw error;
    } finally {
      clearTimer(timeoutTimer);
      requestTimers.delete(timeoutTimer);
      if (controller === active)
        controller = undefined;
    }
  }
  const reason = (error) => {
    const value = error instanceof Error ? error.message : "";
    return ["invalid-request", "expired", "unavailable", "invalid-config", "unknown-service", "outside-project", "busy", "timeout", "failed", "invalid-output"].includes(value) ? value : "unavailable";
  };
  async function poll(refresh) {
    if (!usable() || controller || snapshot.busy)
      return;
    cancelPoll();
    const current = ++epoch;
    snapshot.refreshing = refresh;
    emit();
    try {
      const state = await send("state", {}, refresh ? 35000 : 8000, refresh);
      if (current === epoch && !closed)
        apply(state);
    } catch (error) {
      if (current === epoch && !closed)
        snapshot.notice = reason(error);
    } finally {
      if (current === epoch && !closed) {
        snapshot.loading = false;
        snapshot.refreshing = false;
        emit();
        schedule();
      }
    }
  }
  async function act(row, action) {
    const key = projectRowIdentity(row);
    if (!usable() || snapshot.busy || row.outsideProject || !row.actions.includes(action))
      return;
    const latest = snapshot.state?.services.find((service) => projectRowIdentity(service) === key) ?? row;
    if (latest.outsideProject || !latest.actions.includes(action))
      return;
    if (action !== "start" && (snapshot.confirmation?.key !== key || snapshot.confirmation.action !== action))
      return;
    cancelPoll();
    controller?.abort();
    const current = ++epoch;
    snapshot.refreshing = false;
    snapshot.confirmation = null;
    snapshot.busy = { key, action };
    snapshot.errors.delete(key);
    emit();
    const target = latest.uid ? { uid: latest.uid } : latest.ref !== null ? { ref: latest.ref } : null;
    try {
      if (!target)
        throw new Error("invalid-output");
      const result = await send("action", {
        method: "POST",
        headers: { "content-type": "application/json", "x-rpx-action": "1" },
        body: JSON.stringify({ action, ...target })
      }, 35000);
      if (current !== epoch || closed)
        return;
      if (!result || typeof result.ok !== "boolean")
        throw new Error("invalid-output");
      if (result.state)
        apply(result.state);
      if (!result.ok)
        snapshot.errors.set(key, result.reason || "failed");
      else if (!result.state)
        throw new Error("invalid-output");
    } catch (error) {
      if (current === epoch && !closed)
        snapshot.errors.set(key, reason(error));
    } finally {
      if (current === epoch && !closed) {
        snapshot.busy = null;
        snapshot.loading = false;
        emit();
        schedule();
      }
    }
  }
  const armExpiry = () => {
    if (bootstrap.expiresAt === null)
      return;
    const remaining = bootstrap.expiresAt - now();
    if (remaining <= 0)
      expire();
    else
      expiryTimer = setTimer(armExpiry, Math.min(2147483647, remaining));
  };
  return {
    snapshot,
    start() {
      if (started || closed)
        return;
      started = true;
      if (!usable())
        return;
      if (bootstrap.expiresAt !== null)
        armExpiry();
      poll(false);
    },
    stop() {
      closed = true;
      epoch++;
      cancelPoll();
      if (expiryTimer !== undefined)
        clearTimer(expiryTimer);
      controller?.abort();
      clearRequestTimers();
    },
    async refresh() {
      if (snapshot.busy)
        return;
      epoch++;
      controller?.abort();
      controller = undefined;
      await poll(true);
    },
    confirm(row, action) {
      if (!usable() || snapshot.busy || row.outsideProject || !row.actions.includes(action))
        return;
      snapshot.confirmation = { key: projectRowIdentity(row), action };
      emit();
    },
    cancelConfirmation() {
      snapshot.confirmation = null;
      emit();
    },
    act
  };
}
function errorText(reason, text) {
  if (reason === "expired")
    return text.expired;
  if (reason === "timeout")
    return text.timeout;
  if (reason === "busy")
    return text.busy;
  if (reason === "outside-project")
    return text.outside;
  if (reason === "unknown-service")
    return text.missing;
  if (reason === "invalid-output")
    return text.invalid;
  if (reason === "invalid-config")
    return text.config;
  if (reason === "unavailable")
    return text.unavailable;
  return text.failure;
}
const previewIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9"/><path d="M10 4H4v16h16v-6"/></svg>';
const panelIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>';
const openIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>';
export function mountProjectView(root, bootstrap) {
  const doc = root.ownerDocument;
  const text = messages[bootstrap.locale === "en" ? "en" : "zh"];
  const get = (id) => doc.getElementById(id);
  const body = get("services-body");
  const refresh = get("refresh-config");
  const notice = get("project-notice");
  const list = get("service-list");
  const placeholder = get("list-placeholder");
  const entryConfig = projectEntryConfig(bootstrap.apiBase);
  const rows = new Map;
  let sequence = 0;
  const setText = (element, value) => {
    if (element.textContent !== value)
      element.textContent = value;
  };
  const session = createProjectViewSession(bootstrap, { onChange: render });
  function render(snapshot) {
    const active = root.contains(doc.activeElement) ? doc.activeElement : null;
    const configError = snapshot.state?.configError;
    const noticeText = configError && snapshot.notice === configError ? configError === "timeout" ? text.timeout : text.config : snapshot.notice ? errorText(snapshot.notice, text) : "";
    list.setAttribute("aria-busy", String(snapshot.loading || snapshot.refreshing));
    refresh.disabled = snapshot.expired || snapshot.refreshing || !!snapshot.busy;
    setText(get("refresh-label"), snapshot.refreshing ? text.refreshing : text.refresh);
    refresh.classList.toggle("is-loading", snapshot.refreshing);
    notice.hidden = !snapshot.notice;
    if (snapshot.notice)
      setText(notice, noticeText);
    setText(get("sync-status"), snapshot.expired ? text.expired : snapshot.notice ? bootstrap.locale === "en" ? "State unavailable" : "状态暂不可用" : snapshot.loading ? text.connecting : "");
    const services = snapshot.state?.services ?? [];
    setText(get("service-count"), snapshot.loading ? text.loading : `${services.length} ${text.count}`);
    placeholder.hidden = services.length > 0;
    setText(placeholder.cells[0], snapshot.loading ? text.loading : snapshot.expired ? text.expired : snapshot.notice ? noticeText : text.empty);
    const live = new Set(services.map(projectRowIdentity));
    for (const [key, item] of rows) {
      if (!live.has(key)) {
        if (item.element.contains(doc.activeElement)) {
          if (!refresh.disabled)
            refresh.focus({ preventScroll: true });
          else
            list.focus({ preventScroll: true });
        }
        item.element.remove();
        rows.delete(key);
      }
    }
    for (const [index, row] of services.entries()) {
      const key = projectRowIdentity(row);
      let item = rows.get(key);
      if (!item) {
        const element = doc.createElement("tr");
        element.className = "service-row";
        element.tabIndex = -1;
        element.innerHTML = '<th scope="row"><span class="service-name"></span><span class="mobile-directory"></span></th><td class="directory-cell"><span class="directory-text"></span></td><td><span class="service-state" role="status" aria-live="polite"></span></td><td class="row-actions"><div class="action-controls"><span class="service-links"></span><button type="button" data-action="start"></button><button type="button" data-action="stop"></button><button type="button" data-action="restart"></button></div><div class="row-confirmation" role="group" hidden><span class="confirmation-question"></span><button type="button" data-confirm></button><button type="button" data-cancel></button></div><p class="row-error" role="status" hidden></p></td>';
        item = { element, row };
        rows.set(key, item);
        const id = `rpx-row-${++sequence}`;
        element.querySelector(".service-name").id = id;
        element.querySelector(".row-error").id = `${id}-error`;
        for (const button of element.querySelectorAll("[data-action]")) {
          const action = button.dataset.action;
          button.textContent = text[action];
          button.addEventListener("click", () => {
            const current = rows.get(key).row;
            if (action === "start")
              session.act(current, action);
            else {
              session.confirm(current, action);
              element.querySelector("[data-confirm]").focus();
            }
          });
        }
        element.querySelector("[data-confirm]").addEventListener("click", () => {
          const action = session.snapshot.confirmation?.action;
          if (action)
            session.act(rows.get(key).row, action);
        });
        const cancel = element.querySelector("[data-cancel]");
        cancel.textContent = text.cancel;
        const cancelAndFocus = () => {
          const action = session.snapshot.confirmation?.action;
          session.cancelConfirmation();
          element.querySelector(`[data-action="${action}"]`)?.focus();
        };
        cancel.addEventListener("click", cancelAndFocus);
        element.addEventListener("keydown", (event) => {
          if (event.key === "Escape" && session.snapshot.confirmation?.key === key) {
            event.preventDefault();
            cancelAndFocus();
          }
        });
      }
      item.row = row;
      const element = item.element;
      const position = Array.from(body.children).filter((child) => child !== placeholder)[index];
      if (position !== element)
        body.insertBefore(element, position ?? null);
      const query = (selector) => element.querySelector(selector);
      setText(query(".service-name"), row.name);
      const directory = /^(?:\/|[A-Za-z]:[\\/])/.test(row.directory) ? "—" : row.directory || ".";
      setText(query(".directory-text"), directory);
      setText(query(".mobile-directory"), directory);
      const busy = snapshot.busy?.key === key ? snapshot.busy.action : null;
      const stateLabel = busy ? text[busy === "start" ? "starting" : busy === "stop" ? "stopping" : "restarting"] : text[row.state] ?? text.unknown;
      setText(query(".service-state"), stateLabel);
      query(".service-state").dataset.state = busy ? "starting" : row.state;
      const error = row.outsideProject ? "outside-project" : snapshot.errors.get(key);
      const errorElement = query(".row-error");
      errorElement.hidden = !error;
      if (error)
        setText(errorElement, errorText(error, text));
      for (const button of element.querySelectorAll("[data-action]")) {
        const action = button.dataset.action;
        button.hidden = !row.actions.includes(action) || !!row.outsideProject;
        button.disabled = snapshot.expired || !!snapshot.busy || row.state === "starting";
        button.setAttribute("aria-label", `${text[action]} ${row.name}`);
        button.setAttribute("aria-describedby", error ? errorElement.id : query(".service-name").id);
      }
      const confirmation = snapshot.confirmation?.key === key ? snapshot.confirmation.action : null;
      const confirmationElement = query(".row-confirmation");
      if (!confirmation && confirmationElement.contains(doc.activeElement)) {
        const fallback = element.querySelector("[data-action]:not([hidden]):not(:disabled)");
        if (fallback)
          fallback.focus({ preventScroll: true });
        else
          list.focus({ preventScroll: true });
      }
      confirmationElement.hidden = !confirmation;
      if (confirmation) {
        setText(query(".confirmation-question"), confirmation === "stop" ? text.confirmStop : text.confirmRestart);
        confirmationElement.setAttribute("aria-label", `${text[confirmation]} ${row.name}`);
        setText(query("[data-confirm]"), text[confirmation]);
      }
      const links = query(".service-links");
      const hrefs = projectRowLinks(row, entryConfig === null ? null : { config: entryConfig }, bootstrap.openPath ?? "/open", bootstrap.panelPath ?? DEFAULT_PANEL_PATH, prefersLocalOrigin(location.hostname));
      for (const [kind, href, label, icon] of [
        ["preview", hrefs.preview, text.preview, previewIcon],
        ["panel", hrefs.panel, text.panel, panelIcon],
        ["open", hrefs.open, text.open, openIcon]
      ]) {
        let link = links.querySelector(`[data-link="${kind}"]`);
        if (!href) {
          if (link?.contains(doc.activeElement))
            element.focus({ preventScroll: true });
          link?.remove();
          continue;
        }
        if (!link) {
          link = doc.createElement("a");
          link.dataset.link = kind;
          link.className = "icon-link";
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.referrerPolicy = "no-referrer";
          link.innerHTML = icon;
          const tooltip = doc.createElement("span");
          tooltip.className = "link-tooltip";
          tooltip.setAttribute("role", "tooltip");
          tooltip.id = `rpx-tooltip-${++sequence}`;
          tooltip.textContent = label;
          link.setAttribute("aria-describedby", tooltip.id);
          link.append(tooltip);
          links.append(link);
        }
        if (link.getAttribute("href") !== href)
          link.href = href;
        link.setAttribute("aria-label", `${label} ${row.name}`);
      }
      if (active && element.contains(active) && (active.closest("[hidden]") || active.matches(":disabled")) && (doc.activeElement === active || !root.contains(doc.activeElement)))
        element.focus({ preventScroll: true });
    }
    if (active?.isConnected && doc.activeElement !== active && !active.closest("[hidden]") && !active.matches(":disabled"))
      active.focus({ preventScroll: true });
  }
  const refreshClick = () => {
    session.refresh();
  };
  refresh.addEventListener("click", refreshClick);
  const view = doc.defaultView;
  const cleanup = () => {
    session.stop();
    refresh.removeEventListener("click", refreshClick);
    view?.removeEventListener("pagehide", cleanup);
    view?.removeEventListener("beforeunload", cleanup);
  };
  view?.addEventListener("pagehide", cleanup);
  view?.addEventListener("beforeunload", cleanup);
  session.start();
  return cleanup;
}
if (typeof document !== "undefined") {
  const root = document.getElementById("project-view");
  if (root?.dataset.bootstrap) {
    try {
      const bytes = Uint8Array.from(atob(root.dataset.bootstrap), (character) => character.charCodeAt(0));
      const bootstrap = JSON.parse(new TextDecoder().decode(bytes));
      mountProjectView(root, bootstrap);
    } catch {
      const notice = document.getElementById("project-notice");
      if (notice) {
        notice.hidden = false;
        notice.textContent = document.documentElement.lang === "en" ? "Could not open the project. Open this link again." : "无法打开项目，请重新打开此链接。";
      }
    }
  }
}
