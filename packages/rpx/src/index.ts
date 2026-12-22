import { startProxies as startProxiesFunc } from './start'

export { colors } from './colors'

export { config, config as defaultConfig, getConfig, loadConfigFile } from './config'

export {
  DEFAULT_DASHBOARD_SITE_PATH,
  DEFAULT_MANAGEMENT_HOST,
  DEFAULT_MANAGEMENT_PORT,
  DEFAULT_TAIL_LINES,
  defaultDashboardOptions,
  loadDashboardConfig,
  resolveDashboardConfig,
} from './dashboard-config'
export type { DashboardConfig, DashboardOptions, ManagementConfig } from './dashboard-config'

export {
  DAEMON_HTTP_PORT_DISABLED,
  DAEMON_HTTPS_PORT_DISABLED,
  DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
  DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS,
  DEFAULT_DISCOVERY_TLDS,
  defaultDaemonMachineConfig,
  defaultMachineConfig,
  loadMachineConfig,
  resolveDaemonMachineConfig,
} from './machine-config'
export type { DaemonMachineConfig, DaemonOnDemandConfig, MachineConfig } from './machine-config'

export { buildGlobalStatus, buildSiteStatus, isGlobalStatusDto, isSiteStatusDto } from './dashboard-status'
export type {
  BuildGlobalStatusInput,
  BuildSiteStatusInput,
  DashboardDaemonMeta,
  DashboardServiceState,
  GlobalStatusDto,
  SiteActivityDto,
  SiteCapabilities,
  SiteStatusDto,
} from './dashboard-status'

export {
  addHosts,
  checkHosts,
  dropStaleRpxHostsLines,
  filterRpxHostsEntries,
  findStaleRpxHosts,
  hostsLineMapsHost,
  parseHostsLine,
  removeHosts,
  removeStaleRpxHosts,
  RPX_HOSTS_MARKER,
} from './hosts'

export type { HostsFilterResult, HostsLine, StaleRpxHostsResult } from './hosts'

export {
  SHARED_DEV_HOST_CERT_PATH,
  buildRegistryTlsProxyOptions,
  checkExistingCertificates,
  cleanupCertificates,
  clearSslConfigCache,
  devSslToSniEntries,
  ensureRootCA,
  forceTrustCertificate,
  generateCertificate,
  getRootCAPaths,
  getSharedDaemonCertPaths,
  httpsConfig,
  isCertTrusted,
  loadSSLConfig,
  localMachineIps,
} from './https'

export {
  MACOS_CA_TRUST_FLAGS,
  MACOS_SYSTEM_KEYCHAIN,
  RPX_ROOT_CA_COMMON_NAME,
  getMacosLoginKeychainPath,
  getMacosTrustKeychains,
  isRootCaFingerprintInKeychains,
  isRootCaTrustedForSsl,
  listCertSha256HashesByCommonName,
  pruneStaleRootCas,
  trustRootCaForBrowsers,
} from './macos-trust'

export {
  certIncludesSanHostnames,
  certIncludesSanIps,
  normalizeSha256Fingerprint,
  parseSha256HashesFromSecurityListing,
  readCertCommonName,
  readCertSha256Fingerprint,
  verifyHttpsChain,
} from './cert-inspect'

export { DefaultPortManager, findAvailablePort, isPortClaimable, isPortInUse, portManager } from './port-manager'

export {
  createPersistentService,
  gcStaleEntries,
  getRegistryDir,
  isManagedEntry,
  isPidAlive,
  isRoutableEntry,
  isValidId,
  readAll,
  readEntry,
  replaceWithManagedEntry,
  replaceWithLegacyEntry,
  restoreRegistryEntry,
  removeManagedEntry,
  removeEntry,
  removePersistentService,
  replacePersistentService,
  updateManagedRuntime,
  updatePersistentRuntime,
  upsertManagedEntry,
  watchRegistry,
  writeEntry,
  withRegistryTransaction,
} from './registry'

export type { ListenerTarget, RegistryEntry, RegistryTransaction, RegistryTransactionOptions, ServiceRuntimeFields, WatchHandle, WatchOptions } from './registry'
export type { PersistentServiceRecord, ServiceLifecycleState, ServicePersistence, ServiceUid } from './service-identity'
export { mergeServiceViews, resolveServiceSelector } from './service-selector'
export type { DaemonServiceRuntime, DaemonStatusCompatibility, SelectorResolution, ServiceSelector, ServiceView } from './service-selector'

export {
  DNS_PORT,
  RPX_RESOLVER_MARKER,
  contentLooksLikeRpxResolver,
  isDnsServerRunning,
  reconcileStaleDevelopmentDns,
  removeLegacyTldResolvers,
  removeResolver,
  resolverFilePath,
  setupDevelopmentDns,
  setupResolver,
  startDnsServer,
  stopDnsServer,
  syncDevelopmentDnsFromRegistry,
  tearDownDevelopmentDns,
} from './dns'

export type { DevelopmentDnsOptions } from './dns'

export {
  DNS_STATE_VERSION,
  LEGACY_TLD_RESOLVER_LABELS,
  devDomainsFromHosts,
  normalizeDevDomain,
  resolverBasenameForDomain,
  resolverBasenamesForDomains,
} from './dns-state'

export {
  acquireDaemonLock,
  defaultDaemonSpawnCommand,
  defaultOnDemandDaemonSpawnCommand,
  ensureDaemonRunning,
  getDaemonPidPath,
  getDaemonRpxDir,
  isDaemonRunning,
  readDaemonPid,
  reconcileDevelopmentDnsOnIdle,
  releaseDaemonLock,
  runDaemon,
  stopDaemon,
} from './daemon'

export type {
  DaemonHandle,
  DaemonOptions,
  EnsureDaemonOptions,
  EnsureDaemonResult,
  StopDaemonOptions,
  StopDaemonResult,
} from './daemon'

export {
  LINUX_USER_DAEMON_UNIT,
  isLinuxUserDaemonManaged,
  linuxUserDaemonUnitPath,
  parseLinuxUserDaemonStatus,
  renderLinuxUserDaemonUnit,
} from './linux-user-systemd'

export type { LinuxUserDaemonStatus } from './linux-user-systemd'

export { applyImgxTransform, hasImgxParams, parseImgxParams, resolveImgx } from './imgx'
export {
  createZavdSocketScanner,
  DEFAULT_SCAN_CONTENT_TYPES,
  DEFAULT_SCAN_MAX_BYTES,
  extractMultipartBoundary,
  getScanMetrics,
  parseInstreamReply,
  parseMultipartParts,
  resetScanMetrics,
  resolveScan,
  scanRequestBody,
  shouldInspectContentType,
} from './scan'
export type {
  BodyScanner,
  MultipartPart,
  ResolvedScanOptions,
  ScanMetrics,
  ScanOptions,
  ScanRequestOutcome,
  ScanVerdict,
  ScanVerdictKind,
  StreamingScanSession,
} from './scan'
export type { ImgxTransform, ResolvedImgxOptions } from './imgx'

export { createProxyFetchHandler, createProxyWebSocketHandler, stripBasePath } from './proxy-handler'
export type { GetRoute, NoRouteOutcome, OnNoRoute, ProxyFetchHandler, ProxyRoute, ProxyServer } from './proxy-handler'

export {
  createUpstreamPool,
  markFailure,
  markSuccess,
  primaryUpstreamUrl,
  selectUpstream,
  startHealthChecks,
  stopHealthChecks,
} from './load-balancer'
export type { UpstreamPool, UpstreamState } from './load-balancer'

export { buildRedirectLocation, resolveRedirect } from './redirect'
export type { RedirectRouteConfig, ResolvedRedirect } from './redirect'
export { ACME_CHALLENGE_PREFIX, readAcmeChallenge, readAcmeChallengeAsync } from './acme-challenge'

export { isWildcardPattern, matchesWildcard, matchHost } from './host-match'

export { createOriginGuard } from './origin-guard'
export type { OriginGuard, OriginGuardOptions } from './origin-guard'

export { enforceBasicAuth, enforceBasicAuthAsync, parseHtpasswd, resolveAuth } from './auth'
export type { ResolvedAuth } from './auth'

export {
  buildHostRoutes,
  matchHostList,
  matchHostRoute,
  normalizePathPrefix,
  pathPrefixMatches,
} from './host-routes'
export type { HostRoutes, PathRoute } from './host-routes'

export {
  cleanUrl,
  contentTypeFor,
  resolveStaticFile,
  resolveStaticRoute,
  safeRelativePath,
  serveStaticFile,
} from './static-files'
export type { ResolvedStaticRoute, StaticRequestContext, StaticResolution } from './static-files'

export { buildListenerTls, buildSniTlsConfig, capTlsContexts, deepWildcardAliases, DEFAULT_MAX_TLS_CONTEXTS, FALLBACK_TLS_COMMON_NAME, fallbackTlsContext, serverNameFromCertFilename, withLowMemoryTls } from './sni'
export type { DefaultTlsContext, SniTlsEntry } from './sni'

export {
  DEFAULT_LOCAL_CA_RENEW_BEFORE_DAYS,
  DEFAULT_LOCAL_CA_VALIDITY_DAYS,
  ensureLocalCa,
  installLocalCaTrust,
  leafRenewalReason,
  LOCAL_CA_COMMON_NAME,
  LOCAL_CA_LEAF_CERT_FILENAME,
  LOCAL_CA_LEAF_KEY_FILENAME,
  localCaPaths,
  parseSanNames,
  resolveLocalCaConfig,
} from './local-ca'
export type { EnsureLocalCaOptions, LocalCaMaterial, LocalCaPaths, ResolvedLocalCaConfig } from './local-ca'

export {
  DEFAULT_GATEWAY_CERTS_DIR,
  DEFAULT_GATEWAY_SITES_DIR,
  mergeGatewayFragments,
  readGatewayFragments,
  resolveGatewayOptions,
  startGateway,
} from './gateway'
export type { GatewayFragment, GatewayFragmentFile, GatewayOptions, GatewayRoute, MergeGatewayOptions } from './gateway'

export { isLikelyHostname, matchesAllowedSuffix, OnDemandCertManager } from './on-demand'
export type { CertIssuer, OnDemandCertManagerOptions } from './on-demand'

export {
  createSiteResolver,
  createManagedSiteResolver,
  detectProjectPreset,
  expandHome,
  listDiscoverableSites,
  projectNameFromHost,
  readSiteManifest,
  resolvedSiteFromRegistry,
  siteIdForHost,
} from './site-resolver'
export type {
  ManagedSiteResolver,
  ResolvedSite,
  ResolverProbes,
  SiteDetector,
  SiteManifest,
  SitePreset,
  SiteResolver,
  SiteResolverDeps,
} from './site-resolver'

export { SiteSupervisor } from './site-supervisor'
export type {
  AutoStartGate,
  SiteLauncher,
  SiteProcessHandle,
  SiteRequestStatus,
  SiteSnapshot,
  SiteSupervisorOptions,
} from './site-supervisor'

export { escapeHtml, renderAutoStartPausedPage, renderFailedPage, renderStartingPage } from './site-splash'
export { SiteActivity } from './site-activity'
export type { RouteActivity, SiteActivitySnapshot } from './site-activity'
export { assertNoDedicatedListenerConflicts, assertSameNumberUpstreamIsLoopback, DedicatedListenerRegistry, normalizeListenerTarget, selectLanIPv4 } from './dedicated-listeners'
export type { DedicatedListenerHandle, DedicatedListenerSnapshot } from './dedicated-listeners'
export { discoverChildHttpPorts } from './socket-discovery'
export { chownToInvokingUser, invokingUser } from './file-owner'

export { runViaDaemon } from './daemon-runner'
export type { DaemonRunnerOptions, DaemonRunnerProxy, DaemonRunnerService } from './daemon-runner'

export {
  ackControlRequest,
  applyControlRequest,
  claimControlRequestExecution,
  completeControlRequestExecution,
  daemonStatePath,
  listControlRequests,
  readDaemonState,
  readControlRequest,
  readControlResult,
  readEphemeralClaims,
  removeControlRequest,
  recoverControlRequestsForOtherDaemonInstances,
  removeControlRequestsForService,
  removeControlRequestsForOtherDaemonInstances,
  removeDaemonState,
  removeEphemeralClaims,
  waitForControlResult,
  writeDaemonState,
  writeControlRequest,
  writeEphemeralClaims,
  throwIfControlRequestRejected,
} from './daemon-control'
export type { ControlRequestExecution, DaemonControlRequest, DaemonControlRequestV2, DaemonControlResult, DaemonControlResultV2, DaemonRuntimeStatus, DaemonState, EphemeralClaimSnapshot } from './daemon-control'

export {
  expandConfigServiceInputs,
  loadConfigManagedSites,
  materializeManagedSiteConfigs,
  normalizeManagedServiceInput,
  validateManagedSiteConflicts,
  validateAgainstRegistry,
} from './managed-site'
export type {
  ExpandConfigServiceInputsDeps,
  ManagedServiceInput,
  ManagedServiceInputDeps,
  NormalizedConfigManagedSite,
  NormalizedManagedServiceInput,
} from './managed-site'

export { commitManagedConfigBatch, executeConfigBatch, executeDefinitionCommand } from './service-commands'
export type { ConfigBatchResult, DefinitionCommand, DefinitionCommandResult, ManagedBatchCommitItem, ManagedBatchCommitOptions, NormalizedStaticServiceInput, ServiceCommandDeps, ServiceCommandSnapshot } from './service-commands'

export { planConfigBatch, validateConfigBatchSelectorAssumptions } from './config-batch'
export type { ConfigBatchPlan, ConfigBatchPlanItem, ConfigBatchSelectorAssumption, PlanConfigBatchOptions } from './config-batch'

export { cleanup } from './start'

export { startProxies, startProxy, startServer } from './start'

export * from './types'

export * from './utils'

export * from './service-identity'

export default startProxiesFunc
