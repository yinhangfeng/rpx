import type { ServiceSelector, ServiceView } from './service-selector'

/**
 * Version of the `rpx inspect --json` envelope. External tools (DevKit) pin
 * this value; bump it only for an incompatible change to the shape below.
 */
export const INSPECT_SCHEMA_VERSION = 1 as const

/**
 * The stable per-service record of the inspect contract. Field semantics are
 * the ones `sites --json` already publishes (see `serviceRows` in the CLI), so
 * both commands can never disagree about a service.
 *
 * `state` reuses the serviceRows normalization: the daemon's internal `ready`
 * becomes `running`, and a service without a live runtime projection is
 * `null` (never a fabricated state). The public lifecycle set is
 * `sleeping` | `starting` | `running` | `failed` | `active`, or `null`.
 */
export interface InspectServiceDto {
  uid: string
  id: string | null
  cwd: string | null
  cwdKey: string | null
  kind: string
  persistence: string
  state: string | null
  to: string | null
  publicUrl: string | null
  /** Loopback URL a browser on this machine can open (plain HTTP for LAN listeners). */
  localUrl: string | null
  pid: number | null
  idleTimeoutMs: number | null
  activeConnections: number | null
}

export interface InspectDaemonDto {
  /** True when `daemon.pid` points at a live process. */
  running: boolean
  /** The live daemon pid, or `null` when the daemon is not running. */
  pid: number | null
}

/** The `rpx inspect --json` contract. Stable for a given `schemaVersion`. */
export interface InspectReport {
  schemaVersion: typeof INSPECT_SCHEMA_VERSION
  daemon: InspectDaemonDto
  services: InspectServiceDto[]
  /** Why live runtime state is missing; copied verbatim from the snapshot. */
  unavailable?: string
}

/** The subset of a `sites --json` row the inspect contract publishes. */
export interface InspectRow {
  uid: string
  id: string | null
  cwdKey: string | null
  kind: string
  persistence: string
  state: string | null
  cwd: string | null
  to: string | null
  publicUrl: string | null
  /** Loopback URL a browser on this machine can open (plain HTTP for LAN listeners). */
  localUrl: string | null
  pid: number | null
  idleTimeoutMs: number | null
  activeConnections: number | null
}

/** The read-only snapshot shape `inspect` consumes. */
export interface InspectViewLike {
  services: ServiceView[]
  unavailable?: string
}

export interface InspectDeps<TView extends InspectViewLike, TRow extends InspectRow> {
  /**
   * The read-only snapshot reader. `collectInspectReport` always calls it with
   * `autoUpgrade === false`: inspect never upgrades, restarts, or spawns the
   * daemon.
   */
  snapshot: (autoUpgrade: boolean) => Promise<TView>
  /** Projects a snapshot into `sites --json` rows (the CLI's `serviceRows`). */
  rows: (view: TView) => TRow[]
  /** Resolves one selector exactly like `sites` does, including its errors. */
  resolve: (services: ServiceView[], selector: ServiceSelector) => ServiceView
  /** Reads daemon liveness from the pid file only; never touches the daemon. */
  daemon: () => Promise<InspectDaemonDto>
}

export interface InspectResult<TView extends InspectViewLike, TRow extends InspectRow> {
  report: InspectReport
  /** Rows after selector filtering, still in `sites --json` shape. */
  rows: TRow[]
  view: TView
}

/** Projects one `sites --json` row into the stable inspect record. */
export function inspectServiceRow(row: InspectRow): InspectServiceDto {
  return {
    uid: row.uid,
    id: row.id,
    cwd: row.cwd,
    cwdKey: row.cwdKey,
    kind: row.kind,
    persistence: row.persistence,
    state: row.state,
    to: row.to,
    publicUrl: row.publicUrl,
    localUrl: row.localUrl,
    pid: row.pid,
    idleTimeoutMs: row.idleTimeoutMs,
    activeConnections: row.activeConnections,
  }
}

/** Builds the inspect envelope. `unavailable` is omitted when unknown. */
export function buildInspectReport(input: { daemon: InspectDaemonDto, rows: readonly InspectRow[], unavailable?: string }): InspectReport {
  const report: InspectReport = {
    schemaVersion: INSPECT_SCHEMA_VERSION,
    daemon: { running: input.daemon.running, pid: input.daemon.pid },
    services: input.rows.map(inspectServiceRow),
  }
  if (input.unavailable !== undefined) report.unavailable = input.unavailable
  return report
}

/**
 * Reads live state for `rpx inspect` without any daemon lifecycle side effect:
 * the snapshot is always requested with auto-upgrade disabled, and daemon
 * liveness comes from the pid file.
 */
export async function collectInspectReport<TView extends InspectViewLike, TRow extends InspectRow>(
  selector: ServiceSelector | undefined,
  deps: InspectDeps<TView, TRow>,
): Promise<InspectResult<TView, TRow>> {
  const view = await deps.snapshot(false)
  const all = deps.rows(view)
  const selected = selector ? deps.resolve(view.services, selector) : undefined
  const rows = selected ? all.filter(row => row.uid === selected.uid) : all
  const report = buildInspectReport({ daemon: await deps.daemon(), rows, unavailable: view.unavailable })
  return { report, rows, view }
}
