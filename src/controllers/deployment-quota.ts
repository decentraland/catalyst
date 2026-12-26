import { IHttpServerComponent } from '@dcl/core-commons'
import { AuthLinkType } from '@dcl/crypto'
import { Middleware } from '@dcl/http-server/dist/middleware'
import { DeploymentQuotaExceededError } from '../logic/deployment-quota'
import { AppComponents, FormDataContext } from '../types'
import { createClientSourceResolver } from './client-source'
import { InvalidRequestError } from './errors'
import { extractAuthChain } from './handlers/create-entity-handler'

type QuotaComponents = Pick<AppComponents, 'deploymentQuota' | 'deploymentExemptions' | 'env'>
type CountingComponents = Pick<AppComponents, 'deploymentQuota' | 'deploymentExemptions' | 'env' | 'logs' | 'metrics'>

/** The daily quota's state for a partial batch, shared with the handler. */
export type PartialQuotaState = {
  /** Set when the source has spent its quota: only resumes of the signer's own live upload may proceed. */
  exhaustedRetryAfterSeconds?: number
  /** Set by the handler once the batch joins its upload; batches rejected before that are counted. */
  admitted: boolean
  /** Set by the handler when the batch created its upload, which counts once as a deployment. */
  created: boolean
}

export type PartialQuotaContext = { partialQuota?: PartialQuotaState }

/**
 * Present only when the claimed signer is an exempt deployer. The claim is unverified until the handler
 * checks the signature, so the request is counted once settled unless the handler sets `waived`.
 */
export type SignerQuotaWaiver = {
  /** Set by the handler once the signature is verified and, for a regular deployment, it newly deployed. */
  waived: boolean
}

export type SignerQuotaWaiverContext = { signerQuotaWaiver?: SignerQuotaWaiver }

/** Whether the request declares, before its body, that it is a partial deployment batch. */
export function isDeclaredPartial(context: IHttpServerComponent.DefaultContext<object>): boolean {
  return context.url.searchParams.get('partial') === 'true'
}

function quotaExceededResponse(error: DeploymentQuotaExceededError): IHttpServerComponent.IResponse {
  return {
    status: 429,
    headers: { 'Retry-After': String(error.retryAfterSeconds) },
    body: { error: 'Too many requests' }
  }
}

/**
 * Turns away, before the body is read, a request from a source whose daily deployment quota is spent,
 * unless it declares itself a partial batch with `?partial=true`, which is only checked once parsed.
 * Trusted deployer IPs are never turned away. Nothing is counted here.
 */
export function createDeploymentQuotaAdmission(
  components: QuotaComponents
): Middleware<IHttpServerComponent.DefaultContext<object>> {
  const { deploymentQuota, deploymentExemptions } = components
  const sourceOf = createClientSourceResolver(components)
  return async (context, next) => {
    const source = sourceOf(context)
    if (!isDeclaredPartial(context) && !deploymentExemptions.isTrustedSource(source)) {
      try {
        await deploymentQuota.assertAvailable(source)
      } catch (error) {
        if (error instanceof DeploymentQuotaExceededError) {
          return quotaExceededResponse(error)
        }
        throw error
      }
    }
    return next()
  }
}

/**
 * Wraps the parsed POST /entities handler: counts regular deployments against the daily quota, partial
 * uploads once when their first batch creates them, and partial batches rejected (400) before joining
 * their upload, and rejects a `?partial=true` request
 * whose form isn't partial. Partial batches of a spent source may only resume the signer's own upload.
 * Trusted deployer IPs are not counted; nor are exempt signers, once the handler verified their signature.
 */
export function withDeploymentQuota<Ctx extends FormDataContext<object>>(
  components: CountingComponents,
  handler: (context: Ctx) => Promise<IHttpServerComponent.IResponse>
): (context: Ctx) => Promise<IHttpServerComponent.IResponse> {
  const { deploymentQuota, deploymentExemptions, logs, metrics } = components
  const logger = logs.getLogger('deployment-quota')
  const sourceOf = createClientSourceResolver(components)

  // A request counted once settled keeps its own answer, even if counting spends the quota or fails.
  async function countSettled(source: string): Promise<void> {
    try {
      await deploymentQuota.consume(source)
    } catch (error) {
      if (!(error instanceof DeploymentQuotaExceededError)) {
        logger.warn('Failed to count a settled request against the daily deployment quota', {
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }

  // Whether the auth chain's root claims an exempt signer, unverified; a malformed chain claims nothing.
  function claimsExemptSigner(context: Ctx): boolean {
    let signer: unknown
    try {
      const link = extractAuthChain(context.formData.fields)?.[0]
      signer = link?.type === AuthLinkType.SIGNER ? link.payload : undefined
    } catch {
      return false
    }
    return typeof signer === 'string' && deploymentExemptions.isExemptDeployer(signer)
  }

  // Hands the claim to the handler, which waives it only once verified.
  function claimWaiver(context: Ctx): SignerQuotaWaiver | undefined {
    if (!claimsExemptSigner(context)) return undefined
    const waiverContext: SignerQuotaWaiverContext = { signerQuotaWaiver: { waived: false } }
    Object.assign(context, waiverContext)
    return waiverContext.signerQuotaWaiver
  }

  async function handlePartial(context: Ctx, source: string): Promise<IHttpServerComponent.IResponse> {
    const waiver = claimWaiver(context)
    const state: PartialQuotaState = { admitted: false, created: false }
    // Checked now, counted once settled: parallel creations may overshoot, bounded by the upload caps.
    try {
      await deploymentQuota.assertAvailable(source)
    } catch (error) {
      if (!(error instanceof DeploymentQuotaExceededError)) throw error
      state.exhaustedRetryAfterSeconds = error.retryAfterSeconds
    }
    const partialContext: PartialQuotaContext = { partialQuota: state }
    Object.assign(context, partialContext)
    const countsCreation = () => state.created && !waiver?.waived
    let response: IHttpServerComponent.IResponse
    try {
      response = await handler(context)
    } catch (error) {
      if (countsCreation() || (error instanceof InvalidRequestError && !state.admitted)) await countSettled(source)
      throw error
    }
    if (countsCreation() || (response.status === 400 && !state.admitted)) await countSettled(source)
    else if (state.created && waiver?.waived) recordExemption('deployer')
    return response
  }

  // Records a request that skipped the quota, so a leaked exemption shows up.
  function recordExemption(exemption: 'source' | 'deployer'): void {
    metrics.increment('dcl_deployment_limit_exemptions_total', { exemption })
  }

  // Bypasses the quota for a trusted source.
  async function handleTrusted(context: Ctx): Promise<IHttpServerComponent.IResponse> {
    recordExemption('source')
    return handler(context)
  }

  // Counted once settled unless the handler verified the exempt signer and newly deployed. The claim is
  // unverified until then, so a spent source is still turned away before the handler runs.
  async function handleExemptClaim(
    context: Ctx,
    source: string,
    waiver: SignerQuotaWaiver
  ): Promise<IHttpServerComponent.IResponse> {
    try {
      await deploymentQuota.assertAvailable(source)
    } catch (error) {
      if (error instanceof DeploymentQuotaExceededError) {
        return quotaExceededResponse(error)
      }
      throw error
    }
    try {
      return await handler(context)
    } finally {
      if (waiver.waived) recordExemption('deployer')
      else await countSettled(source)
    }
  }

  return async (context) => {
    const source = sourceOf(context)
    const trusted = deploymentExemptions.isTrustedSource(source)
    const isPartial = context.formData.fields.partial?.value === 'true'
    if (isPartial) {
      return trusted ? handleTrusted(context) : handlePartial(context, source)
    }
    // Otherwise the query flag would carry a regular deployment past the pre-body quota check.
    if (isDeclaredPartial(context)) {
      throw new InvalidRequestError("The 'partial=true' query parameter requires the 'partial=true' form field")
    }
    if (trusted) return handleTrusted(context)
    const waiver = claimWaiver(context)
    if (waiver) return handleExemptClaim(context, source, waiver)
    try {
      await deploymentQuota.consume(source)
    } catch (error) {
      if (error instanceof DeploymentQuotaExceededError) {
        return quotaExceededResponse(error)
      }
      throw error
    }
    return handler(context)
  }
}
