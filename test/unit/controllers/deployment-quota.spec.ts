/**
 * @jest-environment ./test/fetch-environment.js
 */
import { IHttpServerComponent } from '@dcl/core-commons'
import { InvalidRequestError } from '../../../src/controllers/errors'
import {
  createDeploymentQuotaAdmission,
  PartialQuotaContext,
  SignerQuotaWaiverContext,
  withDeploymentQuota
} from '../../../src/controllers/deployment-quota'
import { EnvironmentConfig } from '../../../src/Environment'
import { DeploymentQuotaExceededError } from '../../../src/logic/deployment-quota'
import { FormDataContext } from '../../../src/types'

const CLIENT_IP_HEADER = 'x-test-client-ip'
const SOURCE = '203.0.113.1'
const EXEMPT_SIGNER = '0x' + 'e'.repeat(40)
const OTHER_SIGNER = '0x' + '1'.repeat(40)

type Context = FormDataContext<object> & PartialQuotaContext & SignerQuotaWaiverContext

function buildContext(partial: boolean, authChain?: string): Context {
  const fields: Record<string, { fieldname: string; value: string }> = {}
  if (partial) fields.partial = { fieldname: 'partial', value: 'true' }
  if (authChain !== undefined) fields.authChain = { fieldname: 'authChain', value: authChain }
  return {
    request: { headers: new Headers({ [CLIENT_IP_HEADER]: SOURCE }) },
    url: new URL(`http://localhost/entities${partial ? '?partial=true' : ''}`),
    remoteAddress: '198.51.100.9',
    formData: { fields, files: {} }
  } as unknown as Context
}

function signedBy(signer: string): string {
  return JSON.stringify([
    { type: 'SIGNER', payload: signer, signature: '' },
    { type: 'ECDSA_SIGNED_ENTITY', payload: 'bafkrei-entity', signature: '0x' + 'a'.repeat(130) }
  ])
}

function buildEnv() {
  return {
    getConfig: (key: EnvironmentConfig) =>
      key === EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER ? CLIENT_IP_HEADER : undefined
  }
}

describe('when admitting a POST /entities request before its body is read', () => {
  let assertAvailable: jest.Mock
  let isTrustedSource: jest.Mock
  let next: jest.Mock
  let admission: ReturnType<typeof createDeploymentQuotaAdmission>
  let response: IHttpServerComponent.IResponse | undefined

  beforeEach(() => {
    assertAvailable = jest.fn().mockRejectedValue(new DeploymentQuotaExceededError(60))
    isTrustedSource = jest.fn().mockReturnValue(false)
    next = jest.fn().mockResolvedValue({ status: 200 })
    admission = createDeploymentQuotaAdmission({
      deploymentQuota: { assertAvailable, consume: jest.fn() },
      deploymentExemptions: { isTrustedSource, isExemptDeployer: jest.fn() },
      env: buildEnv()
    } as any)
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and its source spent its quota', () => {
    beforeEach(async () => {
      response = await admission(buildContext(false), next)
    })

    it('should answer a 429 without reading the body', () => {
      expect({ status: response?.status, forwarded: next.mock.calls.length }).toEqual({ status: 429, forwarded: 0 })
    })
  })

  describe('and its source is a trusted deployer that spent its quota', () => {
    beforeEach(async () => {
      isTrustedSource.mockReturnValue(true)
      response = await admission(buildContext(false), next)
    })

    it('should let it through without checking the quota', () => {
      expect({ response, checked: assertAvailable.mock.calls.length }).toEqual({
        response: { status: 200 },
        checked: 0
      })
    })
  })
})

describe('when counting POST /entities requests against the daily quota', () => {
  let assertAvailable: jest.Mock
  let consume: jest.Mock
  let handler: jest.Mock
  let warn: jest.Mock
  let isTrustedSource: jest.Mock
  let isExemptDeployer: jest.Mock
  let increment: jest.Mock
  let wrapped: (context: Context) => Promise<IHttpServerComponent.IResponse>
  let context: Context
  let response: IHttpServerComponent.IResponse | undefined
  let error: unknown

  beforeEach(() => {
    assertAvailable = jest.fn().mockResolvedValue(undefined)
    consume = jest.fn().mockResolvedValue(undefined)
    handler = jest.fn()
    warn = jest.fn()
    isTrustedSource = jest.fn().mockReturnValue(false)
    isExemptDeployer = jest.fn((address: string) => address.toLowerCase() === EXEMPT_SIGNER)
    increment = jest.fn()
    wrapped = withDeploymentQuota<Context>(
      {
        deploymentQuota: { assertAvailable, consume },
        deploymentExemptions: { isTrustedSource, isExemptDeployer },
        logs: { getLogger: () => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() }) },
        metrics: { increment },
        env: buildEnv()
      } as any,
      handler
    )
    response = undefined
    error = undefined
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and a partial batch is rejected before it joins its upload', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockResolvedValueOnce({ status: 400, body: { errors: ['The signature is invalid.'] } })
      response = await wrapped(context)
    })

    it('should count it against the source and keep its answer', () => {
      expect({ counted: consume.mock.calls, response }).toEqual({
        counted: [[SOURCE]],
        response: { status: 400, body: { errors: ['The signature is invalid.'] } }
      })
    })
  })

  describe('and a partial batch is rejected after it joined its upload', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        return { status: 400, body: { errors: ['Deployment failed: The deployment is too big.'] } }
      })
      response = await wrapped(context)
    })

    it('should not count it', () => {
      expect({ counted: consume.mock.calls.length, status: response?.status }).toEqual({ counted: 0, status: 400 })
    })
  })

  describe('and a partial batch creates its upload', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        ctx.partialQuota!.created = true
        return { status: 202, body: { missing: ['bafkrei-missing'] } }
      })
      response = await wrapped(context)
    })

    it('should count it once and keep its answer', () => {
      expect({ counted: consume.mock.calls, status: response?.status }).toEqual({ counted: [[SOURCE]], status: 202 })
    })
  })

  describe('and a single partial batch creates and publishes its upload', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        ctx.partialQuota!.created = true
        return { status: 200, body: { creationTimestamp: 1 } }
      })
      response = await wrapped(context)
    })

    it('should count it once', () => {
      expect({ counted: consume.mock.calls, status: response?.status }).toEqual({ counted: [[SOURCE]], status: 200 })
    })
  })

  describe('and a partial batch creates its upload and the count spends the quota', () => {
    beforeEach(async () => {
      context = buildContext(true)
      consume.mockRejectedValueOnce(new DeploymentQuotaExceededError(60))
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        ctx.partialQuota!.created = true
        return { status: 202, body: { missing: [] } }
      })
      response = await wrapped(context)
    })

    it('should keep its answer', () => {
      expect(response?.status).toBe(202)
    })
  })

  describe('and a partial batch creates its upload and counting it fails', () => {
    beforeEach(async () => {
      context = buildContext(true)
      consume.mockRejectedValueOnce(new Error('rate limit store unavailable'))
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        ctx.partialQuota!.created = true
        return { status: 202, body: { missing: [] } }
      })
      response = await wrapped(context)
    })

    it('should keep its answer and log the failure', () => {
      expect({ status: response?.status, warned: warn.mock.calls.length }).toEqual({ status: 202, warned: 1 })
    })
  })

  describe('and a partial batch is rejected before it joins its upload and counting it fails', () => {
    beforeEach(async () => {
      context = buildContext(true)
      consume.mockRejectedValueOnce(new Error('rate limit store unavailable'))
      handler.mockResolvedValueOnce({ status: 400, body: { errors: ['The signature is invalid.'] } })
      response = await wrapped(context)
    })

    it('should keep its answer and log the failure', () => {
      expect({ status: response?.status, warned: warn.mock.calls.length }).toEqual({ status: 400, warned: 1 })
    })
  })

  describe('and a partial batch is rejected as a malformed request and counting it fails', () => {
    beforeEach(async () => {
      context = buildContext(true)
      consume.mockRejectedValueOnce(new Error('rate limit store unavailable'))
      handler.mockRejectedValueOnce(new InvalidRequestError('Invalid auth chain'))
      error = await wrapped(context).catch((e) => e)
    })

    it('should let its own error through and log the failure', () => {
      expect({ error, warned: warn.mock.calls.length }).toEqual({
        error: new InvalidRequestError('Invalid auth chain'),
        warned: 1
      })
    })
  })

  describe('and a partial batch creates its upload and then fails', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        ctx.partialQuota!.created = true
        throw new Error('storage failure')
      })
      error = await wrapped(context).catch((e) => e)
    })

    it('should count it and let the error through', () => {
      expect({ counted: consume.mock.calls, error }).toEqual({
        counted: [[SOURCE]],
        error: new Error('storage failure')
      })
    })
  })

  describe('and a partial batch resumes its upload', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockImplementationOnce(async (ctx: Context) => {
        ctx.partialQuota!.admitted = true
        return { status: 202, body: { missing: [] } }
      })
      response = await wrapped(context)
    })

    it('should not count it', () => {
      expect({ counted: consume.mock.calls.length, status: response?.status }).toEqual({ counted: 0, status: 202 })
    })
  })

  describe('and a partial batch is rejected as a malformed request', () => {
    beforeEach(async () => {
      context = buildContext(true)
      handler.mockRejectedValueOnce(new InvalidRequestError('Invalid auth chain'))
      error = await wrapped(context).catch((e) => e)
    })

    it('should count it and let the error through', () => {
      expect({ counted: consume.mock.calls, error }).toEqual({
        counted: [[SOURCE]],
        error: new InvalidRequestError('Invalid auth chain')
      })
    })
  })

  describe('and a partial batch comes from a source that spent its quota', () => {
    beforeEach(async () => {
      context = buildContext(true)
      assertAvailable.mockRejectedValueOnce(new DeploymentQuotaExceededError(120))
      handler.mockResolvedValueOnce({ status: 202, body: { missing: [] } })
      response = await wrapped(context)
    })

    it('should hand the batch to the handler with the time left until the quota resets', () => {
      expect({ checked: assertAvailable.mock.calls, quota: context.partialQuota, status: response?.status }).toEqual({
        checked: [[SOURCE]],
        quota: { exhaustedRetryAfterSeconds: 120, admitted: false, created: false },
        status: 202
      })
    })
  })

  describe('and a regular deployment fails validation', () => {
    beforeEach(async () => {
      context = buildContext(false)
      context.url = new URL('http://localhost/entities')
      handler.mockResolvedValueOnce({ status: 400, body: { errors: ['invalid'] } })
      response = await wrapped(context)
    })

    it('should count it once, before handling it', () => {
      expect({ counted: consume.mock.calls, status: response?.status }).toEqual({ counted: [[SOURCE]], status: 400 })
    })
  })
  describe('and a regular deployment comes from a trusted source', () => {
    beforeEach(async () => {
      isTrustedSource.mockReturnValue(true)
      context = buildContext(false, signedBy(OTHER_SIGNER))
      handler.mockResolvedValueOnce({ status: 200, body: { creationTimestamp: 1 } })
      response = await wrapped(context)
    })

    it('should handle it without counting it', () => {
      expect({ counted: consume.mock.calls.length, status: response?.status }).toEqual({ counted: 0, status: 200 })
    })

    it('should record it as exempted by its source', () => {
      expect(increment).toHaveBeenCalledWith('dcl_deployment_limit_exemptions_total', { exemption: 'source' })
    })
  })

  describe('and a partial batch from a trusted source creates its upload', () => {
    beforeEach(async () => {
      isTrustedSource.mockReturnValue(true)
      assertAvailable.mockRejectedValueOnce(new DeploymentQuotaExceededError(120))
      context = buildContext(true, signedBy(OTHER_SIGNER))
      handler.mockResolvedValueOnce({ status: 202, body: { missing: [] } })
      response = await wrapped(context)
    })

    it('should handle it without checking or counting the quota', () => {
      expect({
        checked: assertAvailable.mock.calls.length,
        counted: consume.mock.calls.length,
        quota: context.partialQuota,
        status: response?.status
      }).toEqual({ checked: 0, counted: 0, quota: undefined, status: 202 })
    })
  })

  describe('and a regular deployment is signed by a signer that is not exempt', () => {
    beforeEach(() => {
      context = buildContext(false, signedBy(OTHER_SIGNER))
    })

    describe('and the source has quota left', () => {
      beforeEach(async () => {
        handler.mockResolvedValueOnce({ status: 200, body: { creationTimestamp: 1 } })
        response = await wrapped(context)
      })

      it('should count it before handling it', () => {
        expect(consume.mock.invocationCallOrder[0]).toBeLessThan(handler.mock.invocationCallOrder[0])
      })

      it('should not hand a waiver to the handler', () => {
        expect(context.signerQuotaWaiver).toBeUndefined()
      })
    })

    describe('and the source spent its quota', () => {
      beforeEach(async () => {
        consume.mockRejectedValueOnce(new DeploymentQuotaExceededError(60))
        response = await wrapped(context)
      })

      it('should answer a 429 with Retry-After without handling it', () => {
        expect({ response, handled: handler.mock.calls.length }).toEqual({
          response: { status: 429, headers: { 'Retry-After': '60' }, body: { error: 'Too many requests' } },
          handled: 0
        })
      })
    })
  })

  describe('and a regular deployment carries a malformed auth chain', () => {
    beforeEach(async () => {
      context = buildContext(false, '[null]')
      handler.mockResolvedValueOnce({ status: 400, body: { errors: ['Invalid auth chain'] } })
      response = await wrapped(context)
    })

    it('should count it before handling it, as a deployment claiming no exempt signer', () => {
      expect({ counted: consume.mock.calls, waiver: context.signerQuotaWaiver }).toEqual({
        counted: [[SOURCE]],
        waiver: undefined
      })
    })
  })

  describe('and a regular deployment claims an exempt signer', () => {
    beforeEach(() => {
      context = buildContext(false, signedBy(EXEMPT_SIGNER.toUpperCase().replace('0X', '0x')))
    })

    describe('and the handler verifies its signature and deploys it', () => {
      beforeEach(async () => {
        handler.mockImplementationOnce(async (ctx: Context) => {
          ctx.signerQuotaWaiver!.waived = true
          return { status: 200, body: { creationTimestamp: 1 } }
        })
        response = await wrapped(context)
      })

      it('should not count it', () => {
        expect({ counted: consume.mock.calls.length, status: response?.status }).toEqual({ counted: 0, status: 200 })
      })

      it('should record it as exempted by its signer', () => {
        expect(increment).toHaveBeenCalledWith('dcl_deployment_limit_exemptions_total', { exemption: 'deployer' })
      })
    })

    describe('and the source spent its quota', () => {
      beforeEach(async () => {
        assertAvailable.mockRejectedValueOnce(new DeploymentQuotaExceededError(120))
        response = await wrapped(context)
      })

      it('should answer a 429 with Retry-After without handling it', () => {
        expect({ handled: handler.mock.calls.length, response }).toEqual({
          handled: 0,
          response: { status: 429, headers: { 'Retry-After': '120' }, body: { error: 'Too many requests' } }
        })
      })
    })

    describe('and the handler rejects its signature', () => {
      beforeEach(async () => {
        handler.mockResolvedValueOnce({ status: 400, body: { errors: ['The signature is invalid.'] } })
        response = await wrapped(context)
      })

      it('should not record an exemption', () => {
        expect(increment).not.toHaveBeenCalled()
      })

      it('should count it once handled', () => {
        expect(consume.mock.invocationCallOrder[0]).toBeGreaterThan(handler.mock.invocationCallOrder[0])
      })

      it('should keep its answer', () => {
        expect(response).toEqual({ status: 400, body: { errors: ['The signature is invalid.'] } })
      })
    })

    describe('and the handler answers it as a replay of a deployed entity', () => {
      beforeEach(async () => {
        handler.mockResolvedValueOnce({ status: 200, body: { creationTimestamp: 1 } })
        response = await wrapped(context)
      })

      it('should count it against the source', () => {
        expect(consume.mock.calls).toEqual([[SOURCE]])
      })
    })

    describe('and the handler fails', () => {
      beforeEach(async () => {
        handler.mockRejectedValueOnce(new InvalidRequestError('Invalid auth chain'))
        error = await wrapped(context).catch((e) => e)
      })

      it('should count it and let the error through', () => {
        expect({ counted: consume.mock.calls, error }).toEqual({
          counted: [[SOURCE]],
          error: new InvalidRequestError('Invalid auth chain')
        })
      })
    })

    describe('and counting it spends the quota', () => {
      beforeEach(async () => {
        consume.mockRejectedValueOnce(new DeploymentQuotaExceededError(60))
        handler.mockResolvedValueOnce({ status: 400, body: { errors: ['The signature is invalid.'] } })
        response = await wrapped(context)
      })

      it('should keep its answer', () => {
        expect(response?.status).toBe(400)
      })
    })
  })

  describe('and a partial batch claims an exempt signer', () => {
    beforeEach(() => {
      context = buildContext(true, signedBy(EXEMPT_SIGNER))
    })

    describe('and the handler verifies its signature and the batch creates its upload', () => {
      beforeEach(async () => {
        handler.mockImplementationOnce(async (ctx: Context) => {
          ctx.signerQuotaWaiver!.waived = true
          ctx.partialQuota!.admitted = true
          ctx.partialQuota!.created = true
          return { status: 202, body: { missing: [] } }
        })
        response = await wrapped(context)
      })

      it('should not count it', () => {
        expect({ counted: consume.mock.calls.length, status: response?.status }).toEqual({ counted: 0, status: 202 })
      })
    })

    describe('and the handler verifies its signature but rejects it before it joins its upload', () => {
      beforeEach(async () => {
        handler.mockImplementationOnce(async (ctx: Context) => {
          ctx.signerQuotaWaiver!.waived = true
          return { status: 400, body: { errors: ['Deployment failed'] } }
        })
        response = await wrapped(context)
      })

      it('should count it against the source', () => {
        expect(consume.mock.calls).toEqual([[SOURCE]])
      })
    })

    describe('and the handler rejects its signature', () => {
      beforeEach(async () => {
        handler.mockResolvedValueOnce({ status: 400, body: { errors: ['The signature is invalid.'] } })
        response = await wrapped(context)
      })

      it('should count it against the source', () => {
        expect(consume.mock.calls).toEqual([[SOURCE]])
      })
    })

    describe('and the source spent its quota', () => {
      beforeEach(async () => {
        assertAvailable.mockRejectedValueOnce(new DeploymentQuotaExceededError(120))
        handler.mockResolvedValueOnce({ status: 202, body: { missing: [] } })
        response = await wrapped(context)
      })

      it('should hand the batch to the handler with the spent quota and an unverified waiver', () => {
        expect({ quota: context.partialQuota, waiver: context.signerQuotaWaiver }).toEqual({
          quota: { exhaustedRetryAfterSeconds: 120, admitted: false, created: false },
          waiver: { waived: false }
        })
      })
    })
  })
})
