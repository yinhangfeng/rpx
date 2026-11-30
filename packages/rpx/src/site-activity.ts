export interface RouteActivity {
  httpOpen: () => void
  httpClose: () => void
  websocketOpen: () => void
  websocketMessage: () => void
  websocketClose: () => void
}

export interface SiteActivitySnapshot {
  lastAccess: number
  activeHttp: number
  activeWebSockets: number
}

/** Idempotent activity accounting shared by HTTP, SSE and WebSocket paths. */
export class SiteActivity implements RouteActivity {
  private activeHttp = 0
  private activeWebSockets = 0
  private lastAccess: number

  constructor(private readonly now: () => number = Date.now) {
    this.lastAccess = now()
  }

  touch(): void { this.lastAccess = this.now() }
  httpOpen(): void { this.activeHttp++; this.touch() }
  httpClose(): void { this.activeHttp = Math.max(0, this.activeHttp - 1); this.touch() }
  websocketOpen(): void { this.activeWebSockets++; this.touch() }
  websocketMessage(): void { this.touch() }
  websocketClose(): void { this.activeWebSockets = Math.max(0, this.activeWebSockets - 1); this.touch() }
  hasActiveConnections(): boolean { return this.activeHttp > 0 || this.activeWebSockets > 0 }
  snapshot(): SiteActivitySnapshot {
    return { lastAccess: this.lastAccess, activeHttp: this.activeHttp, activeWebSockets: this.activeWebSockets }
  }
}
