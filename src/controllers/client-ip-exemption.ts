import { IHttpServerComponent } from '@dcl/core-commons'
import { resolveClientIp } from './client-source'

/**
 * Wraps a rate-limit middleware so requests whose client IP `isExempt` accepts bypass it entirely.
 *
 * A wrapper rather than the limiter's own `skip` option: `skip` only receives `context.request`, so it
 * cannot see `context.remoteAddress`. On a directly exposed node (no `TRUSTED_CLIENT_IP_HEADER`) the
 * limiter keys on the socket address, and a `skip` that could only read headers would leave listed
 * clients throttled there.
 */
export function withClientIpExemption<Context extends object>(
  limiter: IHttpServerComponent.IRequestHandler<Context>,
  isExempt: (ip: string) => boolean,
  trustedClientIpHeader: string | undefined
): IHttpServerComponent.IRequestHandler<Context> {
  return async (context, next) => {
    const ip = resolveClientIp(context, trustedClientIpHeader)
    if (ip !== null && isExempt(ip)) {
      return next()
    }
    return limiter(context, next)
  }
}

/** Wraps a rate-limit middleware so requests from `trustedSyncPeerIps` bypass it entirely. */
export function withSyncPeerExemption<Context extends object>(
  limiter: IHttpServerComponent.IRequestHandler<Context>,
  trustedSyncPeerIps: ReadonlySet<string>,
  trustedClientIpHeader: string | undefined
): IHttpServerComponent.IRequestHandler<Context> {
  if (trustedSyncPeerIps.size === 0) return limiter
  return withClientIpExemption(limiter, (ip) => trustedSyncPeerIps.has(ip), trustedClientIpHeader)
}
