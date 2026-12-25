import { createInMemoryStorage } from '@dcl/catalyst-storage'
import { Authenticator } from '@dcl/crypto'
import { Entity, EntityType, EthAddress } from '@dcl/schemas'
import { IDatabase } from '@well-known-components/interfaces'
import { createTestMetricsComponent } from '@dcl/metrics'
import { HTTPProvider } from 'eth-connect'

import { SQLStatement } from 'sql-template-strings'
import { Deployment } from '../../../src/deployment-types'
import { DEFAULT_ENTITIES_CACHE_SIZE, Environment, EnvironmentConfig } from '../../../src/Environment'
import * as deployments from '../../../src/logic/deployments'
import { metricsDeclaration } from '../../../src/metrics'
import { ActiveEntities, createActiveEntitiesComponent } from '../../../src/logic/active-entities'
import { Denylist } from '../../../src/adapters/denylist'
import { createDeployedEntitiesBloomFilter } from '../../../src/adapters/deployed-entities-bloom-filter'
import { createFailedDeployments } from '../../../src/adapters/failed-deployments'
import { createPointersRepository } from '../../../src/adapters/pointers-repository'
import { createActiveEntitiesRepository } from '../../../src/adapters/active-entities-repository'
import { createContentFilesRepository } from '../../../src/adapters/content-files-repository'
import { createDeploymentsRepository } from '../../../src/adapters/deployments-repository'
import { createCrypto } from '../../../src/logic/crypto'
import { EntityVersion } from '../../../src/types'
import { NoOpValidator } from '../../helpers/logic/server-validator/NoOpValidator'
import { createDeploymentsComponentMock } from '../../mocks/deployments-component-mock'
import { createDatabaseMockedComponent } from '../../mocks/database-component-mock'
import { createLogsMockedComponent } from '../../mocks/logger-component-mock'
import { IDeploymentsComponent } from '../../../src/logic/deployments'
import { createDeploymentMock } from '../../mocks/deployment-mock'
import { mapDeploymentsToEntities } from '../../../src/logic/deployments'

export const DECENTRALAND_ADDRESS: EthAddress = '0x1337e0507eb4ab47e08a179573ed4533d9e22a7b'

describe('activeEntities', () => {
  const fakeDeployment: Deployment = {
    entityVersion: EntityVersion.V3,
    entityType: EntityType.SCENE,
    entityId: 'someId',
    entityTimestamp: 10,
    deployedBy: '',
    pointers: ['apointer'],
    auditInfo: {
      authChain: Authenticator.createSimpleAuthChain('entityId', 'ethAddress', 'signature'),
      version: EntityVersion.V3,
      localTimestamp: 10
    }
  }

  /** Mock of deployments.getDeploymentsForActiveEntities*/
  const sut = jest
    .spyOn(deployments, 'getDeploymentsForActiveEntities')
    .mockImplementation(() => Promise.resolve([fakeDeployment]))

  afterAll(() => {
    jest.restoreAllMocks()
  })

  describe('withPointers should', () => {
    const pointersToUseByCases = {
      lowercase: ['apointer'],
      uppercase: ['APointer']
    }

    beforeEach(() => {
      sut.mockClear()
    })

    it(`return a cached result on second retrieval when the same pointer is asked twice using the same case`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.lowercase }]))

      const firstResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.lowercase)

      sut.mockClear()

      const secondResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
    })

    it(`return a cached result on second retrieval when the same pointer is asked twice using the same case but the pointers retrieved are in different case`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.uppercase }]))

      const firstResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.lowercase)

      sut.mockClear()

      const secondResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.uppercase
      )
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
    })

    it(`return a cached result on second retrieval when the same pointer is asked twice using different cases (1st lower, then upper)`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.lowercase }]))

      const firstResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.lowercase)

      sut.mockClear()

      const secondResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.uppercase
      )
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
    })

    it(`return a cached result on second retrieval when the same pointer is asked twice using different cases (1st upper, then lower)`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.lowercase }]))

      const firstResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.uppercase
      )
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.uppercase)

      sut.mockClear()

      const secondResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
    })

    it(`return a cached result after the first retrieval when the same pointer is asked three times using different cases`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.lowercase }]))

      const firstResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.lowercase)

      sut.mockClear()

      const secondResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.uppercase
      )
      expect(sut).not.toHaveBeenCalled()

      const thirdResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.uppercase
      )
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
      expect(firstResult).toMatchObject(thirdResult)
    })

    it(`return a cached result after the first retrieval when the same pointer is asked three times using different cases inverted`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.lowercase }]))

      const firstResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.uppercase
      )
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.uppercase)

      sut.mockClear()

      const secondResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).not.toHaveBeenCalled()

      const thirdResult = await components.activeEntities.withPointers(
        components.database,
        pointersToUseByCases.lowercase
      )
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
      expect(firstResult).toMatchObject(thirdResult)
    })

    it(`return a cached result after the first retrieval when the same pointer is asked four times using different cases`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, pointers: pointersToUseByCases.lowercase }]))

      // Call the first time
      await components.activeEntities.withPointers(components.database, pointersToUseByCases.lowercase)
      // When a pointer is asked the first time, then the database is reached
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, pointersToUseByCases.lowercase)

      // Reset spy and call again
      sut.mockClear()
      await components.activeEntities.withPointers(components.database, pointersToUseByCases.uppercase)
      expect(sut).not.toHaveBeenCalled()

      await components.activeEntities.withPointers(components.database, pointersToUseByCases.uppercase)
      expect(sut).not.toHaveBeenCalled()

      await components.activeEntities.withPointers(components.database, pointersToUseByCases.lowercase)
      expect(sut).not.toHaveBeenCalled()
    })
  })

  describe('withIds should', () => {
    const idsToUseByCases = {
      lowercase: ['anid'],
      uppercase: ['AnId']
    }

    beforeEach(() => {
      sut.mockClear()
    })

    it(`does not cache an entity whose serialized size exceeds the cache byte budget (re-queries the DB each time)`, async () => {
      // Budget of 10 bytes: any real entity serializes to far more, so it must never be retained.
      // This bounds the heap against entities with oversized metadata (the per-pointer size check
      // never counts the entity file, so metadata is otherwise unbounded at the cache layer).
      const components = await buildComponents({ entitiesCacheMaxSizeBytes: 10 })
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, entityId: idsToUseByCases.lowercase[0] }]))

      const firstResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      const secondResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)

      // Both calls hit the DB: the oversized entity is served on every request but never cached, so
      // one such entity can neither be rejected by lru-cache nor evict the rest of the cache.
      expect(sut).toHaveBeenCalledTimes(2)
      // It is still served correctly each time.
      expect(firstResult).toEqual(secondResult)
      expect(firstResult[0].id).toEqual(idsToUseByCases.lowercase[0])
    })

    it(`replaces a stale NOT_ACTIVE_ENTITY sentinel with the now-active entity and serves it from cache`, async () => {
      const components = await buildComponents()
      const entityId = idsToUseByCases.lowercase[0]

      // Query the id before it is deployed: a NOT_ACTIVE_ENTITY sentinel is cached under the id.
      sut.mockImplementation(() => Promise.resolve([]))
      expect(await components.activeEntities.withIds(components.database, [entityId])).toEqual([])

      // The entity is deployed: updateInCache must drop the sentinel and cache the real entity.
      const [entity] = mapDeploymentsToEntities([{ ...fakeDeployment, entityId, pointers: ['apointer'] }])
      components.activeEntities.updateInCache(entity.pointers, entity)

      // It is now served from cache, without touching the DB again.
      sut.mockClear()
      const result = await components.activeEntities.withIds(components.database, [entityId])
      expect(result.map((e) => e.id)).toEqual([entityId])
      expect(sut).not.toHaveBeenCalled()
    })

    it(`clears a stale sentinel for an over-budget entity so it is served from the DB, not hidden`, async () => {
      const components = await buildComponents({ entitiesCacheMaxSizeBytes: 50 })
      const entityId = idsToUseByCases.lowercase[0]

      // Sentinel cached from a pre-deploy query.
      sut.mockImplementation(() => Promise.resolve([]))
      await components.activeEntities.withIds(components.database, [entityId])

      // Deploy an entity that serializes to more than the 50-byte budget: it is skipped from the cache,
      // and the stale sentinel must be removed so the now-active entity is not reported as absent.
      const [entity] = mapDeploymentsToEntities([{ ...fakeDeployment, entityId, pointers: ['apointer'] }])
      components.activeEntities.updateInCache(entity.pointers, entity)

      // A fresh query resolves it from the DB; without the delete it would return [] with no DB call.
      sut.mockClear()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, entityId, pointers: ['apointer'] }]))
      const result = await components.activeEntities.withIds(components.database, [entityId])
      expect(result.map((e) => e.id)).toEqual([entityId])
      expect(sut).toHaveBeenCalled()
    })

    it(`evicts entries by total serialized bytes once the budget is exceeded`, async () => {
      // Budget holds one ~100 KB entity but not two: inserting the second evicts the first.
      const components = await buildComponents({ entitiesCacheMaxSizeBytes: 150_000 })
      const makeEntity = (id: string, pointer: string): Entity => ({
        version: 'v3',
        type: EntityType.PROFILE,
        pointers: [pointer],
        timestamp: Date.now(),
        content: [],
        metadata: { pad: 'a'.repeat(100_000) },
        id
      })
      const first = makeEntity('first-id', 'p1')
      const second = makeEntity('second-id', 'p2')

      components.activeEntities.updateInCache(first.pointers, first)
      components.activeEntities.updateInCache(second.pointers, second)

      // The first entity was evicted: querying it now misses the cache and goes to the DB.
      sut.mockClear()
      sut.mockImplementation(() => Promise.resolve([]))
      await components.activeEntities.withIds(components.database, ['first-id'])
      expect(sut).toHaveBeenCalledTimes(1)

      // The second entity is still cached: querying it is a hit, no DB call.
      sut.mockClear()
      const result = await components.activeEntities.withIds(components.database, ['second-id'])
      expect(sut).not.toHaveBeenCalled()
      expect(result.map((e) => e.id)).toEqual(['second-id'])
    })

    it(`treat entity id on cache keys as case sensitive, then result changes depending on the cases passed in the id`, async () => {
      const components = await buildComponents()
      sut.mockImplementation(() => Promise.resolve([{ ...fakeDeployment, entityId: idsToUseByCases.lowercase[0] }]))

      const firstResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.lowercase, undefined)

      sut.mockClear()

      const secondResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).not.toHaveBeenCalled()

      expect(firstResult).toMatchObject(secondResult)
    })

    it(`return a cached result only when the id is equally considering case sensitive (1st lower, 2nd upper, 3rd lower)`, async () => {
      const components = await buildComponents()
      sut.mockImplementationOnce(() => Promise.resolve([{ ...fakeDeployment, entityId: idsToUseByCases.lowercase[0] }]))

      const firstResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.lowercase, undefined)

      sut.mockClear()
      sut.mockImplementationOnce(() =>
        Promise.resolve([
          { ...fakeDeployment, entityId: idsToUseByCases.uppercase[0], pointers: ['adifferentpointer'] }
        ])
      )

      const secondResult = await components.activeEntities.withIds(components.database, idsToUseByCases.uppercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.uppercase, undefined)
      expect(secondResult).not.toMatchObject(firstResult)
      expect(secondResult[0].id).toEqual(idsToUseByCases.uppercase[0])

      sut.mockClear()

      const thirdResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).not.toHaveBeenCalled()
      expect(firstResult).toMatchObject(thirdResult)
    })

    it(`return a cached result only when the id is equally considering case sensitive (1st lower, 2nd upper, 3rd lower, 4th upper)`, async () => {
      const components = await buildComponents()
      sut.mockImplementationOnce(() => Promise.resolve([{ ...fakeDeployment, entityId: idsToUseByCases.lowercase[0] }]))

      const firstResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.lowercase, undefined)

      sut.mockClear()
      sut.mockImplementationOnce(() =>
        Promise.resolve([
          { ...fakeDeployment, entityId: idsToUseByCases.uppercase[0], pointers: ['adifferentpointer'] }
        ])
      )

      const secondResult = await components.activeEntities.withIds(components.database, idsToUseByCases.uppercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.uppercase, undefined)
      expect(secondResult).not.toMatchObject(firstResult)
      expect(secondResult[0].id).toEqual(idsToUseByCases.uppercase[0])

      sut.mockClear()

      const thirdResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).not.toHaveBeenCalled()
      expect(firstResult).toMatchObject(thirdResult)

      const fourthResult = await components.activeEntities.withIds(components.database, idsToUseByCases.uppercase)
      expect(sut).not.toHaveBeenCalled()
      expect(secondResult).toMatchObject(fourthResult)
    })

    it(`return a cached result only when the id is equally considering case sensitive (1st lower, 2nd upper, 3rd lower, 4th lower)`, async () => {
      const components = await buildComponents()
      sut.mockImplementationOnce(() => Promise.resolve([{ ...fakeDeployment, entityId: idsToUseByCases.lowercase[0] }]))

      const firstResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.lowercase, undefined)

      sut.mockClear()
      sut.mockImplementationOnce(() =>
        Promise.resolve([
          { ...fakeDeployment, entityId: idsToUseByCases.uppercase[0], pointers: ['adifferentpointer'] }
        ])
      )

      const secondResult = await components.activeEntities.withIds(components.database, idsToUseByCases.uppercase)
      expect(sut).toHaveBeenCalledWith(expect.anything(), expect.anything(), idsToUseByCases.uppercase, undefined)
      expect(secondResult).not.toMatchObject(firstResult)
      expect(secondResult[0].id).toEqual(idsToUseByCases.uppercase[0])

      sut.mockClear()

      const thirdResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).not.toHaveBeenCalled()
      expect(firstResult).toMatchObject(thirdResult)

      const fourthResult = await components.activeEntities.withIds(components.database, idsToUseByCases.lowercase)
      expect(sut).not.toHaveBeenCalled()
      expect(firstResult).toMatchObject(fourthResult)
    })
  })

  describe('when retrieving active entities by a URN prefix', () => {
    let activeEntities: ActiveEntities
    let queryWithValuesMock: jest.Mock<
      Promise<IDatabase.IQueryResult<any>>,
      [sql: SQLStatement, durationQueryNameLabel?: string]
    >
    let getDeploymentsForActiveThirdPartyItemsByEntityIdsMock: jest.MockedFn<
      IDeploymentsComponent['getDeploymentsForActiveThirdPartyItemsByEntityIds']
    >
    let urn: string

    beforeEach(() => {
      queryWithValuesMock = jest.fn()
      getDeploymentsForActiveThirdPartyItemsByEntityIdsMock = jest.fn()
      const env = new Environment()
      env.setConfig(EnvironmentConfig.ENTITIES_CACHE_SIZE, DEFAULT_ENTITIES_CACHE_SIZE)
      activeEntities = createActiveEntitiesComponent({
        database: createDatabaseMockedComponent({ queryWithValues: queryWithValuesMock }),
        env,
        logs: createLogsMockedComponent(),
        metrics: createTestMetricsComponent(metricsDeclaration),
        denylist: { isDenylisted: () => false, reload: jest.fn() },
        deployments: createDeploymentsComponentMock({
          getDeploymentsForActiveThirdPartyItemsByEntityIds: getDeploymentsForActiveThirdPartyItemsByEntityIdsMock
        }),
        pointersRepository: createPointersRepository(),
        activeEntitiesRepository: createActiveEntitiesRepository(),
        contentFilesRepository: createContentFilesRepository()
      })
    })

    describe('and the URN prefix is of a third party collection', () => {
      beforeEach(() => {
        urn = 'urn:decentraland:mumbai:collections-thirdparty:aThirdParty'
      })

      describe('and no entity ids are found with the URN prefix', () => {
        beforeEach(() => {
          queryWithValuesMock.mockResolvedValueOnce({ rows: [], rowCount: 0 })
        })

        it('should return an empty list', async () => {
          const result = await activeEntities.withPrefix(urn, 0, 100)
          expect(result).toEqual({ total: 0, entities: [] })
        })
      })

      describe('and entity ids are found with the URN prefix', () => {
        let entities: Entity[]

        beforeEach(() => {
          const deployments = [createDeploymentMock({ entityId: 'anEntityId' })]
          entities = mapDeploymentsToEntities(deployments)
          queryWithValuesMock.mockResolvedValueOnce({
            rows: entities.map((e) => ({ entity_id: e.id })),
            rowCount: entities.length
          })
          getDeploymentsForActiveThirdPartyItemsByEntityIdsMock.mockResolvedValueOnce(deployments)
        })

        it('should return the active entities that match the URN prefix', async () => {
          const result = await activeEntities.withPrefix(urn, 0, 100)
          expect(result).toEqual({ total: entities.length, entities })
        })
      })
    })

    describe('and the URN prefix is not of a third party collection', () => {
      beforeEach(() => {
        urn = 'urn:decentraland:mumbai:collections-v2:0x1a8a8c6b6d6e9e7b1c0a1e8f8d4b2e3c7f9a8b6c'
      })

      describe('and no entity ids are found with the URN prefix', () => {
        beforeEach(() => {
          queryWithValuesMock.mockResolvedValueOnce({ rows: [], rowCount: 0 })
        })

        it('should return an empty list', async () => {
          const result = await activeEntities.withPrefix(urn, 0, 100)
          expect(result).toEqual({ total: 0, entities: [] })
        })
      })

      describe('and entity ids are found with the URN prefix', () => {
        let entities: Entity[]
        let deployments: Deployment[]

        beforeEach(() => {
          sut.mockClear()
          deployments = [createDeploymentMock({ entityId: 'anEntityId' })]
          entities = mapDeploymentsToEntities(deployments)
          queryWithValuesMock.mockResolvedValueOnce({
            rows: entities.map((e) => ({ entity_id: e.id })),
            rowCount: entities.length
          })
          sut.mockImplementationOnce(() => Promise.resolve(deployments))
        })

        it('should return the active entities that match the URN prefix', async () => {
          const result = await activeEntities.withPrefix(urn, 0, 100)
          expect(result).toEqual({ total: entities.length, entities })
        })
      })
    })

    describe('and a third-party hint is provided for a URN that is not a third-party collection', () => {
      let entities: Entity[]

      beforeEach(() => {
        urn = 'urn:decentraland:mumbai:collections-v2:0x1a8a8c6b6d6e9e7b1c0a1e8f8d4b2e3c7f9a8b6c'
        const deployments = [createDeploymentMock({ entityId: 'anEntityId' })]
        entities = mapDeploymentsToEntities(deployments)
        queryWithValuesMock.mockResolvedValueOnce({
          rows: entities.map((e) => ({ entity_id: e.id })),
          rowCount: entities.length
        })
        getDeploymentsForActiveThirdPartyItemsByEntityIdsMock.mockResolvedValueOnce(deployments)
      })

      it('should route through the third-party path chosen by the hint instead of parsing the URN', async () => {
        await activeEntities.withPrefix(urn, 0, 100, true)

        expect(getDeploymentsForActiveThirdPartyItemsByEntityIdsMock).toHaveBeenCalled()
      })
    })
  })
})

async function buildComponents(options?: { entitiesCacheMaxSizeBytes?: number }) {
  const database = createDatabaseMockedComponent({
    queryWithValues: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    query: jest.fn().mockResolvedValue({ rows: [], rowCount: 0 }),
    transaction: jest.fn().mockResolvedValue(undefined)
  })
  const env = new Environment()
  env.setConfig(EnvironmentConfig.STORAGE_ROOT_FOLDER, 'inexistent')
  env.setConfig(EnvironmentConfig.DENYLIST_FILE_NAME, 'file')
  const logs = createLogsMockedComponent()
  const metrics = createTestMetricsComponent(metricsDeclaration)
  const failedDeployments = await createFailedDeployments({ metrics, database })
  const storage = createInMemoryStorage()
  const crypto = createCrypto(
    new HTTPProvider('https://rpc.decentraland.org/mainnet?project=catalyst-ci'),
    [DECENTRALAND_ADDRESS]
  )
  const deploymentsRepository = createDeploymentsRepository()
  env.setConfig(EnvironmentConfig.BLOOM_FILTER_EXPECTED_ELEMENTS, 5_000_000)
  const deployedEntitiesBloomFilter = createDeployedEntitiesBloomFilter({
    database,
    logs,
    deploymentsRepository,
    env
  })
  env.setConfig(EnvironmentConfig.ENTITIES_CACHE_SIZE, DEFAULT_ENTITIES_CACHE_SIZE)
  if (options?.entitiesCacheMaxSizeBytes !== undefined) {
    env.setConfig(EnvironmentConfig.ENTITIES_CACHE_MAX_SIZE_BYTES, options.entitiesCacheMaxSizeBytes)
  }
  const denylist: Denylist = { isDenylisted: () => false, reload: jest.fn() }
  const deployments = createDeploymentsComponentMock()
  const pointersRepository = createPointersRepository()
  const activeEntitiesRepository = createActiveEntitiesRepository()
  const contentFilesRepository = createContentFilesRepository()
  const activeEntities = createActiveEntitiesComponent({
    database,
    logs,
    env,
    metrics,
    denylist,
    deployments,
    pointersRepository,
    activeEntitiesRepository,
    contentFilesRepository
  })

  return {
    env,
    failedDeployments,
    storage,
    validator: new NoOpValidator(),
    metrics,
    logs,
    crypto,
    database,
    deployedEntitiesBloomFilter,
    activeEntities,
    denylist
  }
}
