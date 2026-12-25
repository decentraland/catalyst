import { Entity, EntityType } from '@dcl/schemas'
import { parseUrn } from '@dcl/urn-resolver'
import LRU from 'lru-cache'
import { DEFAULT_ENTITIES_CACHE_MAX_SIZE_BYTES, EnvironmentConfig } from '../../Environment'
import { DatabaseClient } from '../../adapters/database'
import { AppComponents } from '../../types'
import { getDeploymentsForActiveEntities, mapDeploymentsToEntities } from '../deployments'
import { ActiveEntities, isEntityPresent, isPointingToEntity, NotActiveEntity } from './types'

// Bounds for the collection/third-party prefix caches (each entry is an array of entity ids):
// cap total cached ids (memory) and, secondarily, the number of distinct cached URNs.
const PREFIX_CACHE_MAX_TOTAL_IDS = 1_000_000
const PREFIX_CACHE_MAX_ENTRIES = 10_000

// Nominal size (bytes) charged to the 'NOT_ACTIVE_ENTITY' sentinel so negative-cache entries still
// count toward the byte budget without being free.
const NOT_ACTIVE_ENTITY_CACHE_SIZE = 1

/**
 * Approximate the retained size of a value cached in the active-entities cache, for the LRU's byte
 * budget. The 'NOT_ACTIVE_ENTITY' sentinel is charged a flat nominal size; a present entity is
 * proxied by the serialized length of its JSON, which the metadata dominates — and metadata is the
 * field the per-pointer size check never bounds (the entity file is not counted), so it is what can
 * grow without limit. This is serialized size, a proxy for retained heap, not heap itself: real heap
 * is a small multiple of it (roughly 2x for profile-shaped data, more for structure-heavy metadata),
 * which the ENTITIES_CACHE_MAX_SIZE_BYTES default accounts for. Cheap for normal KB-sized entities;
 * O(n) only for the pathological large ones we specifically want to bound, and only once per insert.
 */
function estimateCachedEntitySize(value: Entity | NotActiveEntity): number {
  if (!isEntityPresent(value)) return NOT_ACTIVE_ENTITY_CACHE_SIZE
  try {
    return Math.max(1, JSON.stringify(value).length)
  } catch {
    // The realistic throw here is "Invalid string length" on an enormous value — precisely the entity
    // we must NOT cache. Charge the maximum so it routes to the "too large to cache" branch instead of
    // failing open at a nominal size and caching the single largest value.
    return Number.MAX_SAFE_INTEGER
  }
}

/**
 * This component is in charge of:
 *  - retrieve active entities by ids or pointers
 *  - caching entities by id
 *  - keep the relation between pointers and the active entity ids
 */
export function createActiveEntitiesComponent(
  components: Pick<
    AppComponents,
    | 'database'
    | 'env'
    | 'logs'
    | 'metrics'
    | 'denylist'
    | 'deployments'
    | 'pointersRepository'
    | 'activeEntitiesRepository'
    | 'contentFilesRepository'
  >
): ActiveEntities {
  const logger = components.logs.getLogger('ActiveEntities')
  // Byte budget for the entity cache. Bounding only by entry count (`max`) let a few entities with
  // oversized metadata retain gigabytes of heap (the per-pointer size check never counts the entity
  // file, so metadata is unbounded at this layer). Bound total retained bytes via maxSize +
  // sizeCalculation, exactly as the prefix caches below do; the entry cap stays as a secondary guard.
  // Fall back to the default when unset or non-positive (e.g. a test env that only registers
  // ENTITIES_CACHE_SIZE): a missing/zero budget would make lru-cache reject construction and make the
  // guard in updateInCache reject every entity, silently disabling the cache.
  const configuredEntitiesCacheMaxSizeBytes: number = components.env.getConfig(
    EnvironmentConfig.ENTITIES_CACHE_MAX_SIZE_BYTES
  )
  const entitiesCacheMaxSizeBytes =
    configuredEntitiesCacheMaxSizeBytes > 0
      ? configuredEntitiesCacheMaxSizeBytes
      : DEFAULT_ENTITIES_CACHE_MAX_SIZE_BYTES
  const cache = new LRU<string, Entity | NotActiveEntity>({
    max: components.env.getConfig(EnvironmentConfig.ENTITIES_CACHE_SIZE),
    maxSize: entitiesCacheMaxSizeBytes,
    sizeCalculation: estimateCachedEntitySize
  })

  // These prefix caches map a collection/third-party URN to an ARRAY of matching entity ids, so bounding
  // them by entry count (previously ENTITIES_CACHE_SIZE = 150k entries) allowed hundreds of MB. Bound by
  // total cached ids via maxSize + sizeCalculation instead; the entry cap is a secondary guard.
  const collectionItemsEntityIdsByPrefixCache = new LRU<string, string[]>({
    ttl: 1000 * 60 * 60 * 24, // 24 hours
    max: PREFIX_CACHE_MAX_ENTRIES,
    maxSize: PREFIX_CACHE_MAX_TOTAL_IDS,
    sizeCalculation: (entityIds) => Math.max(1, entityIds?.length ?? 0),
    fetchMethod: async (collectionUrn: string) =>
      components.pointersRepository.getItemEntitiesIdsThatMatchCollectionUrnPrefix(
        components.database,
        collectionUrn.toLowerCase()
      )
  })

  const thirdPartyItemsEntityIdsByPrefixCache = new LRU<string, string[]>({
    ttl: 1000 * 60 * 60 * 24, // 24 hours
    max: PREFIX_CACHE_MAX_ENTRIES,
    maxSize: PREFIX_CACHE_MAX_TOTAL_IDS,
    sizeCalculation: (entityIds) => Math.max(1, entityIds?.length ?? 0),
    fetchMethod: async (thirdPartyUrn: string) =>
      components.pointersRepository.getThirdPartyCollectionItemsEntityIdsThatMatchUrnPrefix(
        components.database,
        thirdPartyUrn.toLowerCase()
      )
  })

  const normalizePointerCacheKey = (pointer: string) => pointer.toLowerCase()

  type PointersCache = {
    get(pointer: string): string | NotActiveEntity | undefined
    set(pointer: string, entity: string | NotActiveEntity): void
    clear(): void
  }

  const createEntityByPointersCache = (): PointersCache => {
    // LRU instead of an unbounded Map: this cache grows with every distinct pointer ever looked up,
    // so cap it (to ENTITIES_CACHE_SIZE) to avoid unbounded memory growth under pointer churn.
    const entityIdByPointers = new LRU<string, string | NotActiveEntity>({
      max: components.env.getConfig(EnvironmentConfig.ENTITIES_CACHE_SIZE)
    })
    return {
      get(pointer: string) {
        return entityIdByPointers.get(normalizePointerCacheKey(pointer))
      },
      set(pointer: string, entity: string | NotActiveEntity) {
        entityIdByPointers.set(normalizePointerCacheKey(pointer), entity)
      },
      clear() {
        entityIdByPointers.clear()
      }
    }
  }

  const entityIdByPointers = createEntityByPointersCache()

  // init gauge metrics
  components.metrics.observe('dcl_entities_cache_storage_max_size', {}, cache.max)
  Object.values(EntityType).forEach((entityType) => {
    components.metrics.observe('dcl_entities_cache_storage_size', { entity_type: entityType }, 0)
  })

  function reportCacheAccess(entityType: EntityType, result: 'hit' | 'miss') {
    components.metrics.increment('dcl_entities_cache_accesses_total', {
      entity_type: entityType,
      result
    })
  }

  function setPreviousEntityAsNone(pointer: string): void {
    // Single get() instead of has()+get(): one lookup, and it refreshes the entry's LRU recency
    // (lru-cache's has() does not). Cached values are never undefined, so undefined means absent.
    const entityId = entityIdByPointers.get(pointer)
    if (entityId !== undefined) {
      // pointer now have a different active entity, let's update the old one
      if (isPointingToEntity(entityId)) {
        const entity = cache.get(entityId) // it should be present
        if (isEntityPresent(entity)) {
          cache.set(entityId, 'NOT_ACTIVE_ENTITY')
          for (const pointer of entity.pointers) {
            entityIdByPointers.set(pointer, 'NOT_ACTIVE_ENTITY')
          }
        }
      }
    }
  }

  function clear(database: DatabaseClient, pointers: string[]) {
    return update(database, pointers, 'NOT_ACTIVE_ENTITY')
  }

  /**
   * Mutate only the in-memory cache for the given pointers/entity. Split out from the DB write so a
   * caller inside a transaction can persist `active_pointers` atomically and update the cache *after*
   * the transaction commits — mutating the shared cache inside the transaction would leave it serving
   * a phantom entity (no matching deployment row) if the transaction later rolled back.
   */
  function updateInCache(pointers: string[], entity: Entity | NotActiveEntity): void {
    for (const pointer of pointers) {
      setPreviousEntityAsNone(pointer)
      entityIdByPointers.set(pointer, isEntityPresent(entity) ? entity.id : entity)
    }
    if (isEntityPresent(entity)) {
      // Charge the entity's estimated bytes against the cache budget. An entity whose own metadata
      // exceeds the whole budget is served from the DB on every request and never cached: this both
      // avoids lru-cache throwing on a set larger than maxSize (which would break the read path) and
      // stops one oversized entity from evicting every other cached entity.
      const size = estimateCachedEntitySize(entity)
      // Delete any existing entry under this id first — commonly a NOT_ACTIVE_ENTITY sentinel stored
      // when the id was queried before this deployment landed. Two reasons: (1) growing a key already
      // in the cache under lru-cache 7.8.2's maxSize can evict the very entry being updated and leave
      // the byte accounting inconsistent; delete + insert sidesteps that path. (2) When the entity is
      // over budget we skip the insert below, and a leftover sentinel would make withIds/withPointers
      // report the now-active entity as absent without hitting the DB. A fresh delete fixes both.
      cache.delete(entity.id)
      if (size <= entitiesCacheMaxSizeBytes) {
        cache.set(entity.id, entity, { size })
        components.metrics.increment('dcl_entities_cache_storage_size', { entity_type: entity.type })
      } else {
        logger.warn('Entity too large to cache; serving from storage', {
          entityId: entity.id,
          entityType: entity.type,
          size,
          maxSize: entitiesCacheMaxSizeBytes
        })
      }
    }
  }

  /**
   * Persist the `active_pointers` rows for the given pointers/entity. Takes the DB client so a
   * transaction can thread its own client through and commit this write atomically with the deployment.
   */
  async function updateInDatabase(
    database: DatabaseClient,
    pointers: string[],
    entity: Entity | NotActiveEntity
  ): Promise<void> {
    if (isEntityPresent(entity)) {
      await components.activeEntitiesRepository.updateActiveDeployments(database, pointers, entity.id)
    } else {
      await components.activeEntitiesRepository.removeActiveDeployments(database, pointers)
    }
  }

  /**
   * Save entityId for given pointer and store the entity in the cache,
   * useful to retrieve entities by pointers
   */
  async function update(database: DatabaseClient, pointers: string[], entity: Entity | NotActiveEntity): Promise<void> {
    updateInCache(pointers, entity)
    await updateInDatabase(database, pointers, entity)
  }

  /**
   * Drop any cached collection/third-party prefix listing that the given entity belongs to. The
   * prefix caches have a 24h TTL and are otherwise only cleared on reset, so without this a freshly
   * deployed wearable/emote is missing from `/entities/active/collections/:urn` until the TTL expires.
   * A cached key is invalidated when it is a prefix of one of the entity's pointers.
   */
  function invalidatePrefixCaches(entity: Entity, clearedPointers: string[] = []): void {
    // Only item entities can appear in these listings; skip the work for scenes/profiles/etc.
    if (entity.type !== EntityType.WEARABLE && entity.type !== EntityType.EMOTE) return
    // Only the collection-items prefix cache is invalidated: it is backed by the live `active_pointers`
    // table, so re-querying after invalidation returns fresh results. The third-party prefix cache is
    // backed by a materialized view that only refreshes on a schedule (materializedViewUpdateJob), so
    // invalidating it would just force an expensive re-query that still returns stale data until the
    // next refresh — the MV, not the cache TTL, is the freshness bound there.
    // Invalidate for the entity's own pointers (a newly deployed item must appear) and the pointers
    // this deploy cleared (a removed/overwritten-off item must disappear).
    const affectedPointers = [...entity.pointers, ...clearedPointers].map((pointer) => pointer.toLowerCase())
    for (const key of [...collectionItemsEntityIdsByPrefixCache.keys()]) {
      if (affectedPointers.some((pointer) => pointer.startsWith(key.toLowerCase()))) {
        collectionItemsEntityIdsByPrefixCache.delete(key)
      }
    }
  }

  function updateEntitiesCache(entities: Entity[], entityIds: string[]): void {
    const entityIdsWithoutActiveEntity = entityIds.filter(
      (entityId) => !entities.some((entity) => entity.id === entityId)
    )

    for (const entityId of entityIdsWithoutActiveEntity) {
      cache.set(entityId, 'NOT_ACTIVE_ENTITY')
      logger.debug('entityId has no active entity', { entityId })
    }
  }

  function updateCache(
    entities: Entity[],
    { pointers, entityIds }: { pointers?: string[]; entityIds?: string[] }
  ): void {
    // In-memory cache only — the read path does NOT write `active_pointers`. That table is a
    // denormalized (active pointer → entity_id) index: it is backfilled at migration time and
    // maintained transactionally by the deploy/sync write path, so re-writing it here was redundant
    // and its fire-and-forget nature could clobber a concurrent deploy's fresh mapping with a stale
    // one. Reads just refresh the in-process cache.
    for (const entity of entities) {
      updateInCache(entity.pointers, entity)
    }

    // Check which pointers or ids doesn't have an active entity and set as NONE
    if (pointers) {
      // Precompute a Set of active pointers so the lookup below is O(1) per pointer, avoiding an
      // O(pointers × entities) scan on large /entities/active requests.
      const activePointerKeys = new Set(entities.flatMap((entity) => entity.pointers.map(normalizePointerCacheKey)))
      const pointersWithoutActiveEntity = pointers.filter(
        (pointer) => !activePointerKeys.has(normalizePointerCacheKey(pointer))
      )

      for (const pointer of pointersWithoutActiveEntity) {
        entityIdByPointers.set(pointer, 'NOT_ACTIVE_ENTITY')
        logger.debug('pointer has no active entity', { pointer })
      }
    } else if (entityIds) {
      updateEntitiesCache(entities, entityIds)
    }
  }

  /**
   * Queries DB to retrieve deployments using the given ids/pointers as filter and return them as entities.
   * It also updates the cache and reports miss access
   */
  async function findEntities(
    database: DatabaseClient,
    {
      entityIds,
      pointers
    }: {
      entityIds?: string[]
      pointers?: string[]
    }
  ): Promise<Entity[]> {
    const deployments = await getDeploymentsForActiveEntities(components, database, entityIds, pointers)
    for (const deployment of deployments) {
      reportCacheAccess(deployment.entityType, 'miss')
    }

    const entities = mapDeploymentsToEntities(deployments)
    // Refresh the in-process cache only; the deploy/sync path owns `active_pointers` (see updateCache).
    // This is synchronous and DB-free, so the read neither blocks on nor can fail from a cache write.
    updateCache(entities, { pointers, entityIds })

    return entities
  }

  async function findThirdPartyItemsEntities(entityIds: string[]): Promise<Entity[]> {
    const uniqueEntityIds = new Set(entityIds)
    const onCache: (Entity | NotActiveEntity)[] = []
    const remaining: string[] = []

    for (const entityId of uniqueEntityIds) {
      const entity = cache.get(entityId)
      if (entity) {
        onCache.push(entity)
        if (isEntityPresent(entity)) {
          reportCacheAccess(entity.type, 'hit')
        }
      } else {
        logger.debug('Entity not found on cache', { entityId })
        remaining.push(entityId)
      }
    }

    const deployments = await components.deployments.getDeploymentsForActiveThirdPartyItemsByEntityIds(remaining)
    const remainingEntities = mapDeploymentsToEntities(deployments)
    updateEntitiesCache(remainingEntities, remaining)

    return [...onCache.filter(isEntityPresent), ...remainingEntities]
  }

  /**
   * Retrieve active entities by their ids
   */
  async function withIds(database: DatabaseClient, entityIds: string[]): Promise<Entity[]> {
    // check what is on the cache
    const uniqueEntityIds = new Set(entityIds)
    const onCache: (Entity | NotActiveEntity)[] = []
    const remaining: string[] = []

    for (const entityId of uniqueEntityIds) {
      const entity = cache.get(entityId)
      if (entity) {
        onCache.push(entity)
        if (isEntityPresent(entity)) {
          reportCacheAccess(entity.type, 'hit')
        }
      } else {
        logger.debug('Entity not found on cache', { entityId })
        remaining.push(entityId)
      }
    }

    // calculate values for those remaining keys
    const remainingEntities: Entity[] =
      remaining.length > 0 ? await findEntities(database, { entityIds: remaining }) : []

    return [...onCache.filter(isEntityPresent), ...remainingEntities]
  }

  /**
   * Retrieve active entities that are pointed by the given pointers
   */
  async function withPointers(database: DatabaseClient, pointers: string[]) {
    const uniquePointers = new Set(pointers)
    const uniqueEntityIds = new Set<string>() // entityIds that are associated to the given pointers
    const remaining: string[] = [] // pointers that are not associated to any entity

    // get associated entity ids to pointers or save for later
    for (const pointer of uniquePointers) {
      const entityId = entityIdByPointers.get(pointer)
      if (!entityId) {
        logger.debug('Entity with given pointer not found on cache', { pointer })
        remaining.push(pointer)
      } else {
        if (isPointingToEntity(entityId)) {
          uniqueEntityIds.add(entityId)
        } else {
          // logger.debug('Entity with given pointer is not active', { pointer })
        }
      }
    }

    // once we get the ids, retrieve from cache or find
    const entityIds = Array.from(uniqueEntityIds.values())
    const entitiesById = await withIds(database, entityIds)

    // find entities for remaining pointers (we don't know the entity id), it easier to find entire entity instead of ids
    const remainingEntities = remaining.length > 0 ? await findEntities(database, { pointers: remaining }) : []

    return [...entitiesById, ...remainingEntities]
  }

  /**
   * Retrieve active entities that are pointed by pointers that match the urn prefix
   */
  async function withPrefix(
    // Collection URN or Third Party ID
    collectionUrn: string,
    offset: number,
    limit: number,
    // Optional: the caller (handler) has already parsed the URN to validate it, so it can pass whether
    // this is a third-party collection to avoid a second parseUrn (a ~22-regex parser) per request.
    isThirdPartyCollectionHint?: boolean
  ): Promise<{ total: number; entities: Entity[] }> {
    const database = components.database
    const isThirdPartyCollection =
      isThirdPartyCollectionHint ?? (await parseUrn(collectionUrn))?.type === 'blockchain-collection-third-party-name'
    const entityIds = await (isThirdPartyCollection
      ? thirdPartyItemsEntityIdsByPrefixCache.fetch(collectionUrn)
      : collectionItemsEntityIdsByPrefixCache.fetch(collectionUrn))

    // If the entity ids are not found, return an empty list
    if (!entityIds || entityIds.length === 0) {
      return { total: 0, entities: [] }
    }

    const paginatedEntityIds = entityIds.slice(offset, offset + limit)
    const entities = await (isThirdPartyCollection
      ? findThirdPartyItemsEntities(paginatedEntityIds)
      : withIds(database, paginatedEntityIds))

    return {
      total: entityIds.length,
      entities
    }
  }

  async function clearPointers(pointers: string[]): Promise<void> {
    for (const pointer of pointers) {
      // Single get() instead of has()+get(): one lookup, and it refreshes LRU recency (has() does not).
      const entityId = entityIdByPointers.get(pointer)
      if (entityId !== undefined) {
        cache.set(entityId, 'NOT_ACTIVE_ENTITY')
        entityIdByPointers.set(pointer, 'NOT_ACTIVE_ENTITY')
      }
    }
  }

  function reset() {
    entityIdByPointers.clear()
    collectionItemsEntityIdsByPrefixCache.clear()
    thirdPartyItemsEntityIdsByPrefixCache.clear()
    cache.clear()
  }

  function getCachedEntity(idOrPointer: string | string): string | NotActiveEntity | undefined {
    if (cache.has(idOrPointer)) {
      const cachedEntity = cache.get(idOrPointer)
      return isEntityPresent(cachedEntity) ? cachedEntity.id : cachedEntity
    }
    return entityIdByPointers.get(idOrPointer)
  }

  return {
    reset,
    withIds,
    withPointers,
    withPrefix,
    update,
    updateInCache,
    updateInDatabase,
    invalidatePrefixCaches,
    clear,
    clearPointers,
    getCachedEntity
  }
}
