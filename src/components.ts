// =============================================================================
// External libraries
// =============================================================================
import { createFolderBasedFileSystemContentStorage, createFsComponent } from '@dcl/catalyst-storage'
import type { L1Network } from '@dcl/catalyst-contracts'
import { createServerComponent, instrumentHttpServerWithPromClientRegistry } from '@dcl/http-server'
import { createJobComponent } from '@dcl/job-component'
import { createInMemoryCacheComponent } from '@dcl/memory-cache-component'
import { createMetricsComponent } from '@dcl/metrics'
import { canonicalizeIpAddress, createRateLimiterComponent } from '@dcl/rate-limiter-component'
import { EthAddress } from '@dcl/schemas'
import { createJobQueue, createSynchronizer } from '@dcl/snapshots-fetcher'
import { createTracedFetcherComponent } from '@dcl/traced-fetch-component'
import { createFetchComponent } from '@dcl/fetch-component'
import { toCoreFetcher } from './logic/to-core-fetcher'
import { createHttpTracerComponent } from '@dcl/http-tracer-component'
import { START_COMPONENT, STOP_COMPONENT } from '@well-known-components/interfaces'
import { createLogComponent } from '@well-known-components/logger'
import { createTracerComponent } from '@well-known-components/tracer-component'
import { HTTPProvider } from 'eth-connect'
import ms from 'ms'
import path from 'path'

// =============================================================================
// Infrastructure / config
// =============================================================================
import { CURRENT_COMMIT_HASH, CURRENT_VERSION, Environment, EnvironmentConfig } from './Environment'
import { metricsDeclaration } from './metrics'
import { createMigrationExecutor } from './migrations/migration-executor'

// =============================================================================
// Adapters — repositories (per-domain SQL)
// =============================================================================
import { createActiveEntitiesRepository } from './adapters/active-entities-repository'
import { createContentFilesRepository } from './adapters/content-files-repository'
import { createDeploymentsRepository } from './adapters/deployments-repository'
import { createPointersRepository } from './adapters/pointers-repository'
import { createSnapshotsRepository } from './adapters/snapshots-repository'

// =============================================================================
// Adapters — external integrations & primitives
// =============================================================================
import { createContentValidator } from './adapters/content-validator'
import { createDatabaseComponent } from './adapters/database'
import { createContentLocks } from './adapters/content-locks'
import { createUploadBudget } from './adapters/upload-budget'
import { createUploadSpool } from './adapters/upload-spool'
import { createSourceUploadLimits } from './adapters/source-upload-limits'
import { createDeploymentQuota } from './logic/deployment-quota'
import { createDenylist } from './adapters/denylist'
import { createDeployedEntitiesBloomFilter } from './adapters/deployed-entities-bloom-filter'
import { createFailedDeployments } from './adapters/failed-deployments'
import { createSnapshotStorage } from './adapters/snapshot-storage'
import { createSystemProperties } from './adapters/system-properties'

// =============================================================================
// Logic components
// =============================================================================
import { createActiveEntitiesComponent } from './logic/active-entities'
import { createBatchDeployerComponent } from './logic/batch-deployer'
import { splitByCommaTrimAndRemoveEmptyElements } from './logic/config-helpers'
import { createCrypto } from './logic/crypto'
import { createContentCluster, createCustomDAOSource, createDAOSource } from './logic/peer-cluster'
import { createDeploymentsComponent, retryFailedDeploymentExecution } from './logic/deployments'
import { createDeploymentService } from './logic/deployment-service'
import { createPartialDeployments } from './logic/partial-deployments'
import { createDeploymentExemptions } from './logic/deployment-exemptions'
import { createPendingDeploymentsRepository } from './adapters/pending-deployments-repository'
import { createEntities } from './logic/entities'
import { createGarbageCollectionComponent } from './logic/garbage-collection'
import { createQueryParams } from './logic/query-params'
import { createSequentialTaskExecutor } from './logic/sequential-task-executor'
import { createSnapshots } from './logic/snapshots'
import { createSyncOrchestrator } from './logic/sync-orchestrator'

// =============================================================================
// Types
// =============================================================================
import { AppComponents, GlobalContext } from './types'

/**
 * Wires up every component the content server needs. The order below is also
 * the rough dependency order: each block depends only on what came before it.
 *
 * Sections:
 *   1. Bootstrap primitives (config, metrics, tracer, logs, fetch, fs)
 *   2. Static config + filesystem layout (denylist, content/tmp folders)
 *   3. Blockchain providers (L1/L2)
 *   4. Database + per-domain repositories
 *   5. Stateful adapters (sequential executor, system properties, challenge supervisor)
 *   6. Storage + DAO client + authenticator
 *   7. Domain logic (cluster, pointer manager, validators, active entities, ...)
 *   8. Deploy pipeline (deployment-service + lock manager + bloom filter)
 *   9. Background workers (GC, batch deployer, snapshot generator, retry)
 *   10. Synchronizer + sync state
 *   11. HTTP server
 *   12. Rate limiting
 */

// Bounds how many distinct clients are tracked at once. Overflow evicts by LRU, which fails open.
const RATE_LIMITER_CACHE_MAX_KEYS = 50_000

export async function initComponentsWithEnv(env: Environment): Promise<AppComponents> {
  // ---------------------------------------------------------------------------
  // 1. Bootstrap primitives
  // ---------------------------------------------------------------------------
  const config = env
  const metrics = await createMetricsComponent(metricsDeclaration, { config })
  const tracer = createTracerComponent()
  const logs = await createLogComponent({ config, tracer })

  const baseFetcher = createFetchComponent({
    defaultHeaders: {
      'User-Agent': `content-server/${CURRENT_COMMIT_HASH} (+https://github.com/decentraland/catalyst)`,
      Origin: env.getConfig<string>(EnvironmentConfig.CONTENT_SERVER_ADDRESS)
    },
    defaultFetcherOptions: { timeout: ms(env.getConfig<string>(EnvironmentConfig.FETCH_REQUEST_TIMEOUT)) }
  })
  // `@dcl/fetch-component`/`@dcl/traced-fetch-component` type the fetcher via `@dcl/core-commons`'
  // IFetchComponent, while the rest of the app — and the external libs we hand the fetcher to
  // (block-indexer, snapshots-fetcher, thegraph) — are typed against `@well-known-components/interfaces`'
  // IFetchComponent. The two are structurally identical (a `{ fetch }` returning a native Response) and
  // differ only in nominal Request/Response type identities, so we assert the WKC type once at this
  // boundary instead of threading the core-commons type through the whole component graph.
  const fetcher = (await createTracedFetcherComponent({
    tracer,
    fetchComponent: baseFetcher
  })) as unknown as AppComponents['fetcher']

  const fs = createFsComponent()

  // ---------------------------------------------------------------------------
  // 2. Static config + filesystem layout
  // ---------------------------------------------------------------------------
  const denylist = await createDenylist({ env, logs, fs, fetcher })
  await denylist.reload()

  const denylistReloadJob = createJobComponent({ logs }, denylist.reload, 120_000, {
    startupDelay: 120_000
  })

  const contentStorageFolder = path.join(env.getConfig(EnvironmentConfig.STORAGE_ROOT_FOLDER), 'contents')
  const tmpDownloadFolder = path.join(contentStorageFolder, '_tmp')
  await fs.mkdir(tmpDownloadFolder, { recursive: true })
  // Per-request spools of POST /entities bodies, in a node-local folder this process owns.
  const uploadSpool = await createUploadSpool({ env, metrics })
  const staticConfigs = {
    contentStorageFolder,
    tmpDownloadFolder
  }

  // ---------------------------------------------------------------------------
  // 3. Blockchain providers
  // ---------------------------------------------------------------------------
  const ethNetwork: string = env.getConfig(EnvironmentConfig.ETH_NETWORK)
  const l1HttpProviderUrl: string = env.getConfig(EnvironmentConfig.L1_HTTP_PROVIDER_URL)
  const l2HttpProviderUrl: string = env.getConfig(EnvironmentConfig.L2_HTTP_PROVIDER_URL)
  const l2Network = ethNetwork === 'mainnet' ? 'polygon' : 'amoy'

  const l1Provider = new HTTPProvider(
    l1HttpProviderUrl || `https://rpc.decentraland.org/${encodeURIComponent(ethNetwork)}?project=catalyst-content`,
    { fetch: fetcher.fetch }
  )
  const l2Provider = new HTTPProvider(
    l2HttpProviderUrl || `https://rpc.decentraland.org/${encodeURIComponent(l2Network)}?project=catalyst-content`,
    { fetch: fetcher.fetch }
  )

  // ---------------------------------------------------------------------------
  // 4. Database + per-domain repositories
  // ---------------------------------------------------------------------------
  const database = await createDatabaseComponent({ logs, env, metrics })
  const contentLocks = createContentLocks({ logs, env, metrics })

  const activeEntitiesRepository = createActiveEntitiesRepository()
  const contentFilesRepository = createContentFilesRepository()
  const deploymentsRepository = createDeploymentsRepository()
  const pendingDeploymentsRepository = createPendingDeploymentsRepository()
  const pointersRepository = createPointersRepository()
  const snapshotsRepository = createSnapshotsRepository()

  // ---------------------------------------------------------------------------
  // 5. Stateful adapters
  // ---------------------------------------------------------------------------
  const sequentialExecutor = createSequentialTaskExecutor(
    { metrics, logs },
    { concurrency: env.getConfig<number>(EnvironmentConfig.SEQUENTIAL_TASK_CONCURRENCY) }
  )
  const systemProperties = createSystemProperties({ database })

  // ---------------------------------------------------------------------------
  // 6. Storage + DAO client + authenticator
  // ---------------------------------------------------------------------------
  const contentFolder = path.join(env.getConfig(EnvironmentConfig.STORAGE_ROOT_FOLDER), 'contents')
  const storage = await createFolderBasedFileSystemContentStorage({ fs, logs }, contentFolder, {
    decompressCacheTTL: env.getConfig(EnvironmentConfig.STORAGE_DECOMPRESS_CACHE_TTL),
    decompressCacheMaxSize: env.getConfig(EnvironmentConfig.STORAGE_DECOMPRESS_CACHE_MAX_SIZE),
    decompressCacheEvictionInterval: env.getConfig(EnvironmentConfig.STORAGE_DECOMPRESS_CACHE_EVICTION_INTERVAL),
    decompressMaxFileSize: env.getConfig(EnvironmentConfig.STORAGE_DECOMPRESS_MAX_FILE_SIZE)
  })

  const customDAO: string = env.getConfig(EnvironmentConfig.CUSTOM_DAO) ?? ''
  const daoSource =
    customDAO.trim().length === 0
      ? await createDAOSource({ l1Provider }, ethNetwork as L1Network)
      : createCustomDAOSource(customDAO)

  const decentralandAddresses = !!env.getConfig(EnvironmentConfig.ADDITIONAL_DECENTRALAND_ADDRESS)
    ? [
        env.getConfig(EnvironmentConfig.DECENTRALAND_ADDRESS),
        env.getConfig(EnvironmentConfig.ADDITIONAL_DECENTRALAND_ADDRESS)
      ]
    : [env.getConfig(EnvironmentConfig.DECENTRALAND_ADDRESS)]
  const crypto = createCrypto(l1Provider, decentralandAddresses as EthAddress[])

  // ---------------------------------------------------------------------------
  // 7. Domain logic
  // ---------------------------------------------------------------------------
  // Stateless helpers — pure factories with no setup, declared first so any logic below can inject them.
  const queryParams = createQueryParams()
  const entities = createEntities({ env })

  const contentCluster = createContentCluster(
    { logs, env },
    daoSource,
    env.getConfig(EnvironmentConfig.UPDATE_FROM_DAO_INTERVAL)
  )

  const failedDeployments = await createFailedDeployments({ metrics, database })

  const validator = await createContentValidator({
    storage,
    crypto,
    env,
    logs,
    metrics,
    config,
    fetcher,
    l1Provider,
    l2Provider
  })

  const deployedEntitiesBloomFilter = createDeployedEntitiesBloomFilter({ database, logs, deploymentsRepository, env })
  const deployments = createDeploymentsComponent({ database, logs })
  const activeEntities = createActiveEntitiesComponent({
    database,
    env,
    logs,
    metrics,
    denylist,
    deployments,
    pointersRepository,
    activeEntitiesRepository,
    contentFilesRepository
  })

  // ---------------------------------------------------------------------------
  // 8. Deploy pipeline
  // ---------------------------------------------------------------------------
  // Trusted client IPs and signer wallets exempt from the POST /entities deployment limits.
  const deploymentExemptions = createDeploymentExemptions({ env, logs })
  const deployer = createDeploymentService({
    metrics,
    storage,
    failedDeployments,
    validator,
    env,
    logs,
    crypto,
    database,
    deployedEntitiesBloomFilter,
    activeEntities,
    denylist,
    deploymentsRepository,
    contentFilesRepository,
    pendingDeploymentsRepository,
    entities,
    deploymentExemptions
  })

  // Bounds regular deployments' files and partial batches' entity files read into memory.
  const deploymentMemoryBudget = createUploadBudget({ env, metrics }, 'memory')
  const partialDeployments = createPartialDeployments({
    logs,
    metrics,
    env,
    crypto,
    storage,
    database,
    validator,
    deployer,
    entities,
    deploymentsRepository,
    pendingDeploymentsRepository,
    contentFilesRepository,
    contentLocks,
    deploymentMemoryBudget,
    deploymentExemptions
  })

  // ---------------------------------------------------------------------------
  // 9. Background workers
  // ---------------------------------------------------------------------------
  const garbageCollectionManager = createGarbageCollectionComponent(
    {
      database,
      metrics,
      logs,
      storage,
      systemProperties,
      activeEntities,
      contentFilesRepository,
      deploymentsRepository,
      pendingDeploymentsRepository,
      snapshotsRepository,
      contentLocks
    },
    env.getConfig(EnvironmentConfig.GARBAGE_COLLECTION),
    env.getConfig(EnvironmentConfig.PROFILE_DURATION),
    env.getConfig(EnvironmentConfig.PENDING_DEPLOYMENT_TTL)
  )

  const garbageCollectionJob = createJobComponent(
    { logs },
    garbageCollectionManager.performSweep,
    env.getConfig(EnvironmentConfig.GARBAGE_COLLECTION_INTERVAL),
    {
      onError: (err) => logs.getLogger('GarbageCollectionJob').error(err as Error)
    }
  )

  // Expiry of stale partial (pending) deployments. Kept separate from the GC sweep, which short-circuits
  // when GARBAGE_COLLECTION is disabled — expiry must run on every node so staged uploads can't linger.
  // The runner waits the interval after each run ends, so an unbounded run never overlaps the next.
  const pendingDeploymentsCleanupJob = createJobComponent(
    { logs },
    partialDeployments.cleanupExpired,
    env.getConfig(EnvironmentConfig.PENDING_DEPLOYMENTS_CLEANUP_INTERVAL),
    {
      onError: (err) => logs.getLogger('PendingDeploymentsCleanupJob').error(err as Error)
    }
  )

  const downloadQueue = createJobQueue({
    autoStart: true,
    concurrency: env.getConfig<number>(EnvironmentConfig.SYNC_DOWNLOAD_CONCURRENCY),
    timeout: 60000
  })

  const ignoredTypes = splitByCommaTrimAndRemoveEmptyElements(
    env.getConfig<string>(EnvironmentConfig.SYNC_IGNORED_ENTITY_TYPES)
  )

  const batchDeployer = createBatchDeployerComponent(
    {
      logs,
      downloadQueue,
      fetcher,
      database,
      metrics,
      deployer,
      staticConfigs,
      deployedEntitiesBloomFilter,
      storage,
      failedDeployments,
      deploymentsRepository,
      contentLocks
    },
    {
      ignoredTypes: new Set(ignoredTypes),
      queueOptions: {
        autoStart: true,
        concurrency: env.getConfig<number>(EnvironmentConfig.SYNC_DEPLOY_CONCURRENCY),
        timeout: 100000
      },
      profileDuration: env.getConfig(EnvironmentConfig.PROFILE_DURATION)
    }
  )

  const snapshotStorage = createSnapshotStorage({ database, logs, snapshotsRepository })

  const materializedViewUpdateJob = createJobComponent(
    { logs },
    deployments.updateMaterializedViews,
    1000 * 60 * 60 * 24, // 24 hours
    { startupDelay: 10 * 60 * 1000 /* 10 minutes */ }
  )

  // ---------------------------------------------------------------------------
  // 10. Synchronizer + sync state
  // ---------------------------------------------------------------------------
  const synchronizer = await createSynchronizer(
    {
      logs,
      downloadQueue,
      // snapshots-fetcher@11 types its fetcher via @dcl/core-commons; `fetcher` is the same native
      // runtime value stored under the WKC type, so assert the core-commons type at this boundary.
      fetcher: toCoreFetcher(fetcher),
      metrics,
      deployer: batchDeployer,
      storage,
      processedSnapshotStorage: snapshotStorage,
      snapshotStorage
    },
    {
      // reconnection options
      bootstrapReconnection: {
        reconnectTime: 5000 /* five second */,
        reconnectRetryTimeExponent: 1.5,
        maxReconnectionTime: 3_600_000 /* one hour */
      },
      syncingReconnection: {
        reconnectTime: 1000 /* one second */,
        reconnectRetryTimeExponent: 1.2,
        maxReconnectionTime: 3_600_000 /* one hour */
      },

      // snapshot stream options
      tmpDownloadFolder: staticConfigs.tmpDownloadFolder,
      // download entities retry
      requestMaxRetries: 10,
      requestRetryWaitTime: 5000,

      // pointer chagnes stream options
      // time between every poll to /pointer-changes
      pointerChangesWaitTime: 5000
    }
  )

  // Built but intentionally NOT included in the returned components map: the WKC
  // framework auto-starts every IJobComponent it finds there. The scheduler below
  // owns this job and starts it manually after sync bootstrap finishes.
  const retryFailedDeploymentsJob = createJobComponent(
    { logs },
    async () => {
      await retryFailedDeploymentExecution(
        {
          metrics,
          staticConfigs,
          fetcher,
          downloadQueue,
          logs,
          deployer,
          contentCluster,
          failedDeployments,
          storage,
          batchDeployer,
          env
        },
        logs.getLogger('RetryFailedDeployments')
      )
    },
    env.getConfig<number>(EnvironmentConfig.RETRY_FAILED_DEPLOYMENTS_DELAY_TIME),
    {
      onError: (err) => logs.getLogger('RetryFailedDeploymentsJob').error(err as Error)
    }
  )

  const syncOrchestrator = createSyncOrchestrator(
    {
      logs,
      contentCluster,
      downloadQueue,
      batchDeployer,
      metrics,
      synchronizer
    },
    retryFailedDeploymentsJob
  )

  const snapshots = createSnapshots({
    logs,
    fs,
    metrics,
    staticConfigs,
    storage,
    database,
    denylist,
    snapshotsRepository
  })

  const snapshotGenerationJob = createJobComponent({ logs }, snapshots.runScheduledGeneration, ms('6h'), {
    startupDelay: 0,
    onError: (err) => logs.getLogger('SnapshotGenerationJob').error(err as Error)
  })

  const migrationManager = createMigrationExecutor({ logs, env })

  env.logConfigValues(logs.getLogger('Environment'))

  // ---------------------------------------------------------------------------
  // 11. HTTP server
  // ---------------------------------------------------------------------------
  const _server = await createServerComponent<GlobalContext>(
    { config, logs },
    {
      cors: {
        // Requests are authenticated by signature (auth-chain), not cookies/sessions, so credentialed
        // CORS is unnecessary — and `*` + `credentials: true` is the wildcard-with-credentials pattern
        // that would let any site ride a user's credentials the moment cookie auth is added.
        origin: '*',
        methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
        // No `allowedHeaders` on purpose: the preflight reflects whatever was requested. ADR-44 sends
        // `X-Identity-Auth-Chain-<N>` for an open-ended N, so any fixed list has to guess a chain depth.
        //
        // Without this a browser can read only the six CORS-safelisted response headers, so `ETag`
        // (conditional requests), `Retry-After` and the `RateLimit-*` triplet (a throttled deployer
        // pacing itself) are all invisible to JS even though we send them. `*` avoids a list that has
        // to be extended every time a response grows a header. It works because this API is
        // signature-authenticated rather than cookie-authenticated: the wildcard is ignored for a
        // credentialed request, so enabling `credentials` would silently hide these again.
        exposedHeaders: ['*'],
        maxAge: 600
      }
    }
  )

  // Guard against a stop-before-start: if another component's START throws mid-startup, the WKC
  // lifecycle calls STOP on every component, and terminating a server that never listened throws.
  // The lifecycle drives components through the symbol-keyed methods, so the guard must override
  // those (overriding only the string `start`/`stop` would be dead code the lifecycle never calls).
  let started = false
  const startServer = async (options: any) => {
    started = true
    await _server[START_COMPONENT]?.(options)
  }
  const stopServer = async () => {
    if (started) {
      return _server[STOP_COMPONENT]?.()
    }
  }
  const server = {
    ..._server,
    start: startServer,
    stop: stopServer,
    [START_COMPONENT]: startServer,
    [STOP_COMPONENT]: stopServer
  }

  // ---------------------------------------------------------------------------
  // 12. Rate limiting
  // ---------------------------------------------------------------------------
  // Its own cache instance: counter churn would evict whatever else shared the LRU. It has no
  // lifecycle (no start/stop), so there is nothing to register for shutdown. Process-local, like the
  // one content server per Catalyst node; a fleet sharing a limiter would swap in a shared store here,
  // and the daily quota's exhausted-source markers follow it.
  const rateLimitStore = createInMemoryCacheComponent({ max: RATE_LIMITER_CACHE_MAX_KEYS })
  const trustedClientIpHeader = env.getConfig<string | undefined>(EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER)
  const rateLimiterLogger = logs.getLogger('rate-limiter')
  const rateLimiter = createRateLimiterComponent<GlobalContext>(
    { cache: rateLimitStore, logs, metrics },
    {
      // Process-level only. A budget set here would become the default for every mount and for
      // `consume()`, so the endpoint's own lives at its mount in `controllers/routes.ts`.
      keyPrefix: 'catalyst-content:rl',
      trustedClientIpHeader,
      // Only to match this server's error shape: everything else returns `{ error }` while the
      // component's built-in 429 is `{ ok, message }`. It still adds `Retry-After` to a custom body.
      buildLimitExceededResponse: () => ({ status: 429, body: { error: 'Too many requests' } })
    }
  )

  const deploymentQuota = createDeploymentQuota({ env, logs, rateLimiter, rateLimitStore })

  // Bound POST /entities bodies spooled to disk.
  const uploadBudget = createUploadBudget({ env, metrics }, 'disk')
  // One client source's share of the uploads in flight, taken before the body is read.
  const sourceUploadLimits = createSourceUploadLimits({ env, metrics })

  // Warn at startup rather than per request: any client can send a forwarding header, so its
  // presence proves nothing and would let an outsider raise this.
  if (!trustedClientIpHeader) {
    rateLimiterLogger.warn(
      'TRUSTED_CLIENT_IP_HEADER is not set, so POST /entities and GET/HEAD /contents rate limits and per-source upload limits key ' +
        'on the socket address. That is correct only if this process is reached directly; behind a proxy ' +
        'every client shares one budget. Watch the key_source label on rate_limiter_requests_total to tell ' +
        'which is happening.'
    )
  }

  // DAO sync-peer exemption for the GET/HEAD /contents rate limit (mounted in controllers/routes.ts).
  // Parsed and validated once at startup rather than per request. Invalid entries are dropped with a
  // loud warning rather than failing boot: a typo'd exemption should not take the whole node down,
  // but it must not fail silently either, since a dropped entry means that peer's next sync gets
  // throttled instead of exempted.
  const trustedSyncPeerIps: ReadonlySet<string> = (() => {
    const raw = splitByCommaTrimAndRemoveEmptyElements(env.getConfig<string>(EnvironmentConfig.TRUSTED_SYNC_PEER_IPS))
    const canonical = new Set<string>()
    for (const entry of raw) {
      const ip = canonicalizeIpAddress(entry)
      if (ip === null) {
        rateLimiterLogger.warn(`Ignoring invalid entry in TRUSTED_SYNC_PEER_IPS: "${entry}" is not an IP address`)
        continue
      }
      canonical.add(ip)
    }
    return canonical
  })()

  const buildInfo = {
    version: CURRENT_VERSION,
    commitHash: CURRENT_COMMIT_HASH,
    ethNetwork: env.getConfig(EnvironmentConfig.ETH_NETWORK) as string
  }
  metrics.observe('dcl_content_server_build_info', buildInfo, 1)

  // Registers tracing middleware as a side effect (wraps each request in a trace span).
  // Registered before metrics so trace context is available to the metrics layer.
  // `@dcl/http-tracer-component` shares the native-fetch `IHttpServerComponent` from
  // `@dcl/core-commons`, so the v2 `server` is accepted directly (no cast needed).
  createHttpTracerComponent({ server, tracer })

  await instrumentHttpServerWithPromClientRegistry({ server, metrics, config, registry: metrics.registry! })

  // ---------------------------------------------------------------------------
  // Return
  // ---------------------------------------------------------------------------
  return {
    contentLocks,
    activeEntities,
    activeEntitiesRepository,
    batchDeployer,
    config,
    contentCluster,
    contentFilesRepository,
    crypto,
    database,
    denylist,
    denylistReloadJob,
    deployedEntitiesBloomFilter,
    deployer,
    partialDeployments,
    deployments,
    deploymentsRepository,
    pendingDeploymentsRepository,
    pendingDeploymentsCleanupJob,
    downloadQueue,
    env,
    failedDeployments,
    fetcher,
    fs,
    garbageCollectionJob,
    garbageCollectionManager,
    l1Provider,
    logs,
    materializedViewUpdateJob,
    metrics,
    migrationManager,
    pointersRepository,
    rateLimiter,
    rateLimitStore,
    deploymentQuota,
    deploymentExemptions,
    trustedSyncPeerIps,
    sequentialExecutor,
    // Stopped after the server: stop runs in reverse key order.
    uploadSpool,
    server,
    snapshotGenerationJob,
    snapshotsRepository,
    snapshotStorage,
    staticConfigs,
    storage,
    synchronizer,
    syncOrchestrator,
    systemProperties,
    tracer,
    uploadBudget,
    deploymentMemoryBudget,
    sourceUploadLimits,
    validator,
    queryParams,
    entities,
    snapshots
  }
}
