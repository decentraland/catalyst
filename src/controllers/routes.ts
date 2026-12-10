import { Router, createBodySizeLimitMiddleware } from '@dcl/http-server'
import { createSchemaValidatorComponent } from '@dcl/schema-validator-component'
import { EnvironmentConfig } from '../Environment'
import { multipartParserWrapper } from './multipart'
import { createContentGetRateLimitMiddleware } from './content-get-rate-limit'
import { createDeploymentQuotaAdmission, withDeploymentQuota } from './deployment-quota'
import { createSourceUploadAdmission } from './source-upload-admission'
import { withClientIpExemption } from './client-ip-exemption'
import { createDeploymentMemoryAdmission } from './deployment-memory-admission'
import { stampRequestArrival, withRequestArrival } from './request-arrival'
import { GlobalContext } from '../types'
import { activeEntitiesBodySchema, getActiveEntitiesHandler } from './handlers/active-entities-handler'
import { createEntity } from './handlers/create-entity-handler'
import { createErrorHandler, preventExecutionIfBoostrapping } from './middlewares'
import { getFailedDeploymentsHandler } from './handlers/failed-deployments-handler'
import { getEntitiesByCollectionPointerPrefixHandler } from './handlers/filter-by-urn-handler'
import { getEntityAuditInformationHandler } from './handlers/get-audit-handler'
import { getAvailableContentHandler } from './handlers/get-available-content-handler'
import { getPointerChangesHandler } from './handlers/pointer-changes-handler'
import { getStatusHandler } from './handlers/status-handler'
import { getSnapshotsHandler } from './handlers/get-snapshots-handler'
import { getEntitiesHandler } from './handlers/get-entities-handler'
import { getContentHandler } from './handlers/get-content-handler'
import { getEntityThumbnailHandler } from './handlers/get-entity-thumbnail-handler'
import { getEntityImageHandler } from './handlers/get-entity-image-handler'
import { getERC721EntityHandler } from './handlers/get-erc721-entity-handler'
import { getDeploymentsHandler } from './handlers/get-deployments-handler'
import { getChallengeHandler } from './handlers/get-challenge-handler'
import { getActiveEntityIdsByDeploymentHashHandler } from './handlers/get-active-entities-by-deployment-hash-handler'

// We return the entire router because it will be easier to test than a whole server
export async function setupRouter({ components }: GlobalContext): Promise<Router<GlobalContext>> {
  const router = new Router<GlobalContext>()
  router.use(createErrorHandler({ logs: components.logs }))

  const env = components.env
  const logger = components.logs.getLogger('router')

  // Request-body validation via the shared @dcl/schema-validator-component (used as middleware).
  // `ensureJsonContentType: false` preserves the previous lenient behavior (validate the parsed
  // body regardless of the Content-Type header).
  const schemaValidator = createSchemaValidatorComponent<GlobalContext>({ ensureJsonContentType: false })

  if (env.getConfig(EnvironmentConfig.READ_ONLY)) {
    logger.info(`Content Server running on read-only mode. POST /entities endpoint will not be exposed`)
  } else {
    // Separate `name`s so they count in independent buckets. Trusted deployer IPs skip every per-source limit.
    const burstLimit = withClientIpExemption(
      components.rateLimiter.withRateLimitMiddleware({
        name: '/entities burst',
        max: env.getConfig<number>(EnvironmentConfig.POST_ENTITIES_RATE_LIMIT_MAX),
        windowSeconds: env.getConfig<number>(EnvironmentConfig.POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS)
      }),
      components.deploymentExemptions.isTrustedSource,
      env.getConfig<string | undefined>(EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER)
    )
    // The daily quota counts regular deployments after parsing; a source that has spent it is turned
    // away before its body is read unless the request declares itself partial with `?partial=true`.
    // A partial upload counts once, when its first batch creates it, as do batches rejected before joining
    // their upload; a spent source may only resume its own uploads. Every body,
    // counted or not, holds a share of its source's in-flight uploads until the request ends.
    // A regular deployment whose declared size can't fit the memory its files are read into is shed unread.
    router.post(
      '/entities',
      stampRequestArrival(),
      burstLimit,
      preventExecutionIfBoostrapping({ syncOrchestrator: components.syncOrchestrator }),
      createDeploymentQuotaAdmission(components),
      createDeploymentMemoryAdmission(components),
      createSourceUploadAdmission(components),
      multipartParserWrapper(
        withDeploymentQuota(components, withRequestArrival(createEntity)),
        {
          maxFileSize: env.getConfig<number>(EnvironmentConfig.MAX_UPLOAD_FILE_SIZE),
          maxFiles: env.getConfig<number>(EnvironmentConfig.MAX_UPLOAD_FILE_COUNT),
          maxFields: env.getConfig<number>(EnvironmentConfig.MAX_UPLOAD_FIELD_COUNT),
          maxFieldSize: env.getConfig<number>(EnvironmentConfig.MAX_UPLOAD_FIELD_SIZE),
          maxTotalSize: env.getConfig<number>(EnvironmentConfig.MAX_UPLOAD_TOTAL_SIZE),
          uploadTimeoutMs: env.getConfig<number>(EnvironmentConfig.MULTIPART_UPLOAD_TIMEOUT_MS)
        },
        {
          spool: components.uploadSpool,
          uploadBudget: components.uploadBudget,
          metrics: components.metrics,
          logs: components.logs
        }
      )
    )
  }

  router.get('/entities/:type', getEntitiesHandler) // TODO: Deprecate
  router.get('/entities/active/collections/:collectionUrn', getEntitiesByCollectionPointerPrefixHandler)
  router.post(
    '/entities/active',
    // Cap the body before the schema validator or handler buffer it into memory: JSON parsing
    // happens before schema validation, so the schema's `maxItems` can't prevent an OOM on its own.
    createBodySizeLimitMiddleware(env.getConfig<number>(EnvironmentConfig.MAX_ACTIVE_ENTITIES_BODY_SIZE)),
    schemaValidator.withSchemaValidatorMiddleware(activeEntitiesBodySchema),
    getActiveEntitiesHandler
  )
  // Per-client budget on individual content-file downloads: a per-minute burst limit plus hourly and
  // daily quotas — see DEFAULT_CONTENT_GET_RATE_LIMIT_MAX and DEFAULT_CONTENT_GET_HOURLY_QUOTA_MAX for
  // why each exists. Reads the same TRUSTED_CLIENT_IP_HEADER as the POST /entities limiter above, so
  // both agree on which client a request came from. Known DAO sync peers (TRUSTED_SYNC_PEER_IPS, by
  // real egress IP) bypass all three so a full resync/bootstrap is never throttled.
  const contentGetRateLimitMiddleware = createContentGetRateLimitMiddleware(
    components.rateLimiter,
    components.trustedSyncPeerIps,
    env.getConfig<string | undefined>(EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER),
    {
      burstMax: env.getConfig<number>(EnvironmentConfig.CONTENT_GET_RATE_LIMIT_MAX),
      burstWindowSeconds: env.getConfig<number>(EnvironmentConfig.CONTENT_GET_RATE_LIMIT_WINDOW_SECONDS),
      hourlyMax: env.getConfig<number>(EnvironmentConfig.CONTENT_GET_HOURLY_QUOTA_MAX),
      dailyMax: env.getConfig<number>(EnvironmentConfig.CONTENT_GET_DAILY_QUOTA_MAX),
      ipv6PrefixLength: env.getConfig<number>(EnvironmentConfig.CONTENT_GET_RATE_LIMIT_IPV6_PREFIX_LENGTH)
    }
  )
  router.head('/contents/:hashId', contentGetRateLimitMiddleware, getContentHandler)
  router.get('/contents/:hashId', contentGetRateLimitMiddleware, getContentHandler)
  router.get('/available-content', getAvailableContentHandler)
  router.get('/audit/:type/:entityId', getEntityAuditInformationHandler)
  router.get('/deployments', getDeploymentsHandler)
  router.get('/contents/:hashId/active-entities', getActiveEntityIdsByDeploymentHashHandler)
  router.get('/status', getStatusHandler)
  router.get('/failed-deployments', getFailedDeploymentsHandler)
  router.get('/challenge', getChallengeHandler)
  router.get('/pointer-changes', getPointerChangesHandler)
  router.get('/snapshots', getSnapshotsHandler)

  // queries: these endpoints are not part of the content replication protocol
  router.head('/queries/items/:pointer/thumbnail', getEntityThumbnailHandler)
  router.get('/queries/items/:pointer/thumbnail', getEntityThumbnailHandler)
  router.head('/queries/items/:pointer/image', getEntityImageHandler)
  router.get('/queries/items/:pointer/image', getEntityImageHandler)
  router.get('/queries/erc721/:chainId/:contract/:option/:emission?', getERC721EntityHandler)

  return router
}
