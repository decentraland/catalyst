import { createInMemoryStorage } from '@dcl/catalyst-storage'
import { Authenticator } from '@dcl/crypto'
import { hashV1 } from '@dcl/hashing'
import { Entity, EntityType, EthAddress } from '@dcl/schemas'
import { createConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { createTestMetricsComponent } from '@dcl/metrics'
import assert from 'assert'
import { HTTPProvider } from 'eth-connect'

import { isEntityContentUnchanged } from '../../../src/logic/deployment-service'
import { createCrypto } from '../../../src/logic/crypto'
import { createEntities } from '../../../src/logic/entities'
import { DEFAULT_ENTITIES_CACHE_SIZE, Environment, EnvironmentConfig } from '../../../src/Environment'
import {
  Deployment,
  DeploymentContext,
  DeploymentResult,
  LocalDeploymentAuditInfo,
  isInvalidDeployment
} from '../../../src/deployment-types'
import { createPointersRepository } from '../../../src/adapters/pointers-repository'
import { createActiveEntitiesRepository } from '../../../src/adapters/active-entities-repository'
import { createContentFilesRepository } from '../../../src/adapters/content-files-repository'
import { createDeploymentsRepository } from '../../../src/adapters/deployments-repository'
import { createPendingDeploymentsRepository } from '../../../src/adapters/pending-deployments-repository'
import * as deploymentLogic from '../../../src/logic/deployments'
import * as deployments from '../../../src/logic/deployments'
import { metricsDeclaration } from '../../../src/metrics'
import { createActiveEntitiesComponent } from '../../../src/logic/active-entities'
import { Denylist } from '../../../src/adapters/denylist'
import { createNoOpDeployRateLimiter } from '../../mocks/deploy-rate-limiter-mock'
import { createDeployedEntitiesBloomFilter } from '../../../src/adapters/deployed-entities-bloom-filter'
import { createDeploymentService } from '../../../src/logic/deployment-service'
import { createFailedDeployments } from '../../../src/adapters/failed-deployments'
import { createTestDatabaseComponent } from '../../mocks/database-component-mock'
import {
  DELTA_POINTER_RESULT,
  PointerDeltaMap
} from '../../../src/logic/deployment-service'
import * as pointerBookkeeping from '../../../src/logic/deployment-service/pointer-bookkeeping'
import { EntityVersion } from '../../../src/types'
import { buildEntityAndFile } from '../../helpers/entity-tests-helper'
import { NoOpValidator } from '../../helpers/logic/server-validator/NoOpValidator'
import { createDeploymentsComponentMock } from '../../mocks/deployments-component-mock'
import { IDeploymentExemptionsComponent } from '../../../src/logic/deployment-exemptions'
import { IDeployRateLimiterComponent } from '../../../src/logic/deployment-service'

export const DECENTRALAND_ADDRESS: EthAddress = '0x1337e0507eb4ab47e08a179573ed4533d9e22a7b'

describe('Deployer', function () {
  const POINTERS = ['X1,Y1', 'X2,Y2']
  const auditInfo: LocalDeploymentAuditInfo = {
    authChain: Authenticator.createSimpleAuthChain('entityId', 'ethAddress', 'signature')
  }

  const randomFile = Buffer.from('1234')
  let randomFileHash: string
  let entity: Entity
  let entityFile: Uint8Array

  // starts the variables
  beforeAll(async () => {
    randomFileHash = await hashV1(randomFile)
    ;[entity, entityFile] = await buildEntityAndFile(
      EntityType.SCENE,
      POINTERS,
      Date.now(),
      new Map([['file', randomFileHash]]),
      { metadata: 'metadata' }
    )

  })

  afterAll(() => {
    jest.restoreAllMocks()
  })

  it(`When no file matches the given entity id, then deployment fails`, async () => {
    const service = await buildDeployer()
    const deploymentResult = await service.deployEntity(
      [randomFile],
      'not-actual-hash',
      auditInfo,
      DeploymentContext.LOCAL
    )
    if (isInvalidDeployment(deploymentResult)) {
      expect(deploymentResult.errors).toEqual([`Failed to find the entity file.`])
    } else {
      assert.fail('Expected the deployment to fail')
    }
  })

  it(`When an entity is successfully deployed, then the content is stored correctly`, async () => {
    const service = await buildDeployer()
    const storageSpy = jest.spyOn(service.components.storage, 'storeStream')

    const deploymentResult: DeploymentResult = await service.deployEntity(
      [entityFile, randomFile],
      entity.id,
      auditInfo,
      DeploymentContext.LOCAL
    )
    if (isInvalidDeployment(deploymentResult)) {
      assert.fail(
        'The deployment result: ' +
          JSON.stringify(deploymentResult) +
          ' was expected to be successful, it was invalid instead.'
      )
    } else {
      const deltaMilliseconds = Date.now() - deploymentResult
      expect(deltaMilliseconds).toBeGreaterThanOrEqual(0)
      expect(deltaMilliseconds).toBeLessThanOrEqual(1000)
      expect(storageSpy).toHaveBeenCalledWith(entity.id, expect.anything(), undefined)
      expect(storageSpy).toHaveBeenCalledWith(randomFileHash, expect.anything(), undefined)
    }
  })

  it(`When a file is already uploaded, then don't try to upload it again`, async () => {
    const service = await buildDeployer()
    jest.spyOn(service.components.deploymentsRepository, 'getEntityById').mockResolvedValue(undefined)

    // Consider the random file as already uploaded, but not the entity file
    jest
      .spyOn(service.components.storage, 'existMultiple')
      .mockImplementation((ids: string[]) => Promise.resolve(new Map(ids.map((id) => [id, id === randomFileHash]))))
    const storeSpy = jest.spyOn(service.components.storage, 'storeStream')
    jest.spyOn(deploymentLogic, 'saveDeploymentAndContentFiles').mockImplementation(async (...args) => {
      console.dir([...args])
      return 123
    })
    jest.spyOn(service.components.deploymentsRepository, 'setEntitiesAsOverwritten').mockResolvedValue()

    await service.deployEntity([entityFile, randomFile], entity.id, auditInfo, DeploymentContext.LOCAL)

    expect(storeSpy).toHaveBeenCalledWith(entity.id, expect.anything(), undefined)
    expect(storeSpy).not.toHaveBeenCalledWith(randomFileHash, expect.anything(), undefined)
  })

  it(`When an entity has more content files than the storage concurrency limit, then all of them are stored`, async () => {
    const service = await buildDeployer()

    // More files than CONTENT_STORE_CONCURRENCY (10) so the storage loop spans multiple batches.
    const files = Array.from({ length: 12 }, (_, i) => Buffer.from(`content-file-${i}`))
    const fileHashes = await Promise.all(files.map((file) => hashV1(file)))
    const content = new Map(fileHashes.map((hash, i) => [`file-${i}`, hash]))
    const [multiFileEntity, multiFileEntityFile] = await buildEntityAndFile(
      EntityType.SCENE,
      ['X9,Y9'],
      Date.now(),
      content,
      { metadata: 'metadata' }
    )
    const storageSpy = jest.spyOn(service.components.storage, 'storeStream')

    await service.deployEntity([multiFileEntityFile, ...files], multiFileEntity.id, auditInfo, DeploymentContext.LOCAL)

    const storedHashes = storageSpy.mock.calls.map((call) => call[0])
    expect(storedHashes).toEqual(expect.arrayContaining(fileHashes))
  })

  it(`Given a pointer with no deployment, when is asked twice, then the second time cached the result is returned`, async () => {
    const service = await buildDeployer()
    const serviceSpy = jest
      .spyOn(deployments, 'getDeploymentsForActiveEntities')
      .mockImplementation(() => Promise.resolve([fakeDeployment()]))

    // Call the first time
    await service.components.activeEntities.withPointers(service.components.database, POINTERS)

    expect(serviceSpy).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, POINTERS)

    // Reset spy and call again
    serviceSpy.mockClear()
    await service.components.activeEntities.withPointers(service.components.database, POINTERS)
    expect(serviceSpy).not.toHaveBeenCalled()
  })

  it(`When a pointer is affected by a deployment, then it is updated in the cache`, async () => {
    const service = await buildDeployer()
    jest.spyOn(pointerBookkeeping, 'referenceEntityFromPointers').mockImplementation(() =>
      Promise.resolve(
        new Map([
          [POINTERS[0], { before: undefined, after: DELTA_POINTER_RESULT.SET }],
          [POINTERS[1], { before: undefined, after: DELTA_POINTER_RESULT.SET }]
        ]) as PointerDeltaMap
      )
    )

    let serviceSpy = jest
      .spyOn(deployments, 'getDeploymentsForActiveEntities')
      .mockImplementation(() => Promise.resolve([fakeDeployment()]))

    jest.spyOn(deploymentLogic, 'saveDeploymentAndContentFiles').mockImplementation(() => Promise.resolve(1))
    jest.spyOn(service.components.deploymentsRepository, 'setEntitiesAsOverwritten').mockImplementation(() => Promise.resolve())

    // Call the first time
    await service.components.activeEntities.withPointers(service.components.database, POINTERS)
    expect(serviceSpy).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, POINTERS)

    // Make deployment that should update the cache
    await service.deployEntity([entityFile, randomFile], entity.id, auditInfo, DeploymentContext.LOCAL)

    // Reset spy and call again
    serviceSpy.mockClear()

    serviceSpy = jest
      .spyOn(deployments, 'getDeploymentsForActiveEntities')
      .mockImplementation(() => Promise.resolve([fakeDeployment('QmSQc2mGpzanz1DDtTf2ZCFnwTpJvAbcwzsS4An5PXaTqg')]))
    await service.components.activeEntities.withPointers(service.components.database, POINTERS)

    // expect(serviceSpy).toHaveBeenCalledWith(expect.anything(), ['QmSQc2mGpzanz1DDtTf2ZCFnwTpJvAbcwzsS4An5PXaTqg'], undefined)
  })

  describe('when storing the deployment fails with a server error', () => {
    let deploymentResult: DeploymentResult

    beforeEach(async () => {
      const service = await buildDeployer()
      jest.spyOn(service.components.deploymentsRepository, 'getEntityById').mockResolvedValue(undefined)
      jest.spyOn(service.components.database, 'transaction').mockRejectedValueOnce(new Error('connection reset'))
      deploymentResult = await service.deployEntity(
        [entityFile, randomFile],
        entity.id,
        auditInfo,
        DeploymentContext.LOCAL
      )
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    it('should reject it marked as an internal error rather than a verdict on the entity', () => {
      expect(deploymentResult).toEqual({
        kind: 'internal-error',
        errors: ['There was an error deploying the entity']
      })
    })
  })

  describe('when deploying an entity locally', () => {
    let rateLimiter: jest.Mocked<IDeployRateLimiterComponent>
    let isExemptDeployer: jest.Mock
    let deploymentResult: DeploymentResult

    async function deploy(): Promise<void> {
      const service = await buildDeployer({ isTrustedSource: jest.fn().mockReturnValue(false), isExemptDeployer })
      service.setRateLimiter(rateLimiter)
      deploymentResult = await service.deployEntity(
        [entityFile, randomFile],
        entity.id,
        auditInfo,
        DeploymentContext.LOCAL
      )
    }

    beforeEach(() => {
      rateLimiter = {
        newDeployment: jest.fn(),
        isRateLimited: jest.fn().mockReturnValue(false),
        newUnchangedDeployment: jest.fn(),
        isUnchangedDeploymentRateLimited: jest.fn().mockReturnValue(false),
        getRateLimitRetryAfterSeconds: jest.fn().mockReturnValue(1)
      }
      isExemptDeployer = jest.fn().mockReturnValue(false)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    describe('and its signer is an exempt deployer', () => {
      beforeEach(() => {
        isExemptDeployer.mockImplementation((address: string) => address === 'ethAddress')
      })

      describe('and its pointers are rate limited', () => {
        beforeEach(async () => {
          rateLimiter.isRateLimited.mockReturnValue(true)
          await deploy()
        })

        it('should deploy it', () => {
          expect(isInvalidDeployment(deploymentResult)).toBe(false)
        })
      })

      describe('and it redeploys an unchanged profile within the unchanged-content TTL', () => {
        beforeEach(async () => {
          const [profile, profileFile] = await buildEntityAndFile(
            EntityType.PROFILE,
            ['0x' + '2'.repeat(40)],
            Date.now(),
            new Map(),
            { avatars: [] }
          )
          rateLimiter.isUnchangedDeploymentRateLimited.mockReturnValue(true)
          const service = await buildDeployer({ isTrustedSource: jest.fn().mockReturnValue(false), isExemptDeployer })
          service.setRateLimiter(rateLimiter)
          jest.spyOn(service.components.activeEntities, 'withPointers').mockResolvedValueOnce([profile])
          deploymentResult = await service.deployEntity([profileFile], profile.id, auditInfo, DeploymentContext.LOCAL)
        })

        it('should deploy it without recording it as an unchanged deployment', () => {
          expect({
            deployed: !isInvalidDeployment(deploymentResult),
            recorded: rateLimiter.newUnchangedDeployment.mock.calls.length
          }).toEqual({ deployed: true, recorded: 0 })
        })
      })

      describe('and its pointers are not rate limited', () => {
        beforeEach(async () => {
          await deploy()
        })

        it('should not record it in the rate limiter', () => {
          expect({
            deployed: !isInvalidDeployment(deploymentResult),
            recorded: rateLimiter.newDeployment.mock.calls.length
          }).toEqual({ deployed: true, recorded: 0 })
        })
      })
    })

    describe('and its signer is not an exempt deployer', () => {
      describe('and its pointers are rate limited', () => {
        beforeEach(async () => {
          rateLimiter.isRateLimited.mockReturnValue(true)
          await deploy()
        })

        it('should reject it as rate limited', () => {
          expect(deploymentResult).toEqual({
            kind: 'rate-limited',
            errors: [`Entity rate limited (entityId=${entity.id} pointers=${entity.pointers.join(',')}).`]
          })
        })
      })

      describe('and its pointers are not rate limited', () => {
        beforeEach(async () => {
          await deploy()
        })

        it('should record it in the rate limiter', () => {
          expect(rateLimiter.newDeployment).toHaveBeenCalledWith(EntityType.SCENE, entity.pointers, expect.any(Number))
        })
      })
    })
  })

  async function buildDeployer(
    deploymentExemptions: IDeploymentExemptionsComponent = {
      isTrustedSource: jest.fn().mockReturnValue(false),
      isExemptDeployer: jest.fn().mockReturnValue(false)
    }
  ) {
    const database = createTestDatabaseComponent()
    database.queryWithValues = () => Promise.resolve({ rows: [], rowCount: 0 } as any)
    database.transaction = () => Promise.resolve()
    const env = new Environment()
    env.setConfig(EnvironmentConfig.STORAGE_ROOT_FOLDER, 'inexistent')
    env.setConfig(EnvironmentConfig.DENYLIST_FILE_NAME, 'file')

    const logs = await createLogComponent({
      config: createConfigComponent({
        LOG_LEVEL: 'DEBUG'
      })
    })
    const metrics = createTestMetricsComponent(metricsDeclaration)
    const failedDeployments = await createFailedDeployments({ metrics, database })
    const storage = createInMemoryStorage()
    const crypto = createCrypto(
      new HTTPProvider('https://rpc.decentraland.org/mainnet?project=catalyst-ci'),
      [DECENTRALAND_ADDRESS]
    )
    const deploymentsRepository = createDeploymentsRepository()
    env.setConfig(EnvironmentConfig.BLOOM_FILTER_EXPECTED_ELEMENTS, 5_000_000)
    const deployedEntitiesBloomFilter = createDeployedEntitiesBloomFilter({ database, logs, deploymentsRepository, env })
    env.setConfig(EnvironmentConfig.ENTITIES_CACHE_SIZE, DEFAULT_ENTITIES_CACHE_SIZE)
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
    await failedDeployments.start()
    const deployerComponents = {
      env,
      failedDeployments,
      storage,
      validator: new NoOpValidator(),
      metrics,
      logs,
      crypto,
      database,
      deployedEntitiesBloomFilter: deployedEntitiesBloomFilter,
      activeEntities,
      denylist,
      contentFilesRepository,
      deploymentsRepository,
      pendingDeploymentsRepository: createPendingDeploymentsRepository(),
      entities: createEntities({ env }),
      deploymentExemptions
    }
    const deployer = createDeploymentService(deployerComponents)
    // Disable rate limiting in unit tests — the deployer's own rate-limiter would
    // otherwise rate-limit the repeated deploys these tests exercise.
    deployer.setRateLimiter(createNoOpDeployRateLimiter())
    return {
      ...deployer,
      components: deployerComponents
    }
  }
  describe('isEntityContentUnchanged', () => {
    function entityWith(metadata: any): Entity {
      return {
        id: 'id',
        type: EntityType.PROFILE,
        pointers: ['0x1234'],
        timestamp: Date.now(),
        version: 'v3',
        content: [],
        metadata
      }
    }

    it('should return true for identical metadata', () => {
      const a = entityWith({ avatars: [{ name: 'test' }] })
      const b = entityWith({ avatars: [{ name: 'test' }] })
      expect(isEntityContentUnchanged(a, b)).toBe(true)
    })

    it('should return true when metadata keys are in different order', () => {
      const a = entityWith({ name: 'test', color: 'red', size: 10 })
      const b = entityWith({ size: 10, name: 'test', color: 'red' })
      expect(isEntityContentUnchanged(a, b)).toBe(true)
    })

    it('should return false when metadata values differ', () => {
      const a = entityWith({ avatars: [{ name: 'test' }] })
      const b = entityWith({ avatars: [{ name: 'changed' }] })
      expect(isEntityContentUnchanged(a, b)).toBe(false)
    })

    it('should return false when metadata has extra keys', () => {
      const a = entityWith({ name: 'test' })
      const b = entityWith({ name: 'test', extra: true })
      expect(isEntityContentUnchanged(a, b)).toBe(false)
    })

    it('should ignore top-level entity fields (id, timestamp, pointers)', () => {
      const a = entityWith({ avatars: [] })
      const b = entityWith({ avatars: [] })
      b.id = 'different-id'
      b.timestamp = a.timestamp + 1000
      b.pointers = ['0x5678']
      expect(isEntityContentUnchanged(a, b)).toBe(true)
    })
  })

  function fakeDeployment(entityId?: string): Deployment {
    return {
      entityVersion: EntityVersion.V3,
      entityType: EntityType.SCENE,
      entityId: entityId || 'someId',
      entityTimestamp: 10,
      deployedBy: '',
      pointers: POINTERS,
      auditInfo: {
        ...auditInfo,
        version: EntityVersion.V3,
        localTimestamp: 10
      }
    }
  }
})
