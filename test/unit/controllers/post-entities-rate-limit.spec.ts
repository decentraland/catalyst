/**
 * @jest-environment ./test/fetch-environment.js
 *
 * The limiter reads `context.request.headers`, so these tests need the real `Request` class. Jest 27's
 * sandboxed `node` environment omits the Web globals that Node 24 provides in production, and this is
 * the environment the integration project already uses to copy them in.
 */
import { createInMemoryCacheComponent } from '@dcl/memory-cache-component'
import { createRateLimiterComponent, IRateLimiterComponent } from '@dcl/rate-limiter-component'
import { createTestMetricsComponent } from '@dcl/metrics'
import { IHttpServerComponent } from '@dcl/core-commons'
import {
  DEFAULT_POST_ENTITIES_RATE_LIMIT_MAX,
  DEFAULT_POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS,
  Environment,
  EnvironmentBuilder,
  EnvironmentConfig
} from '../../../src/Environment'
import { metricsDeclaration } from '../../../src/metrics'
import { withClientIpExemption } from '../../../src/controllers/client-ip-exemption'
import { GlobalContext } from '../../../src/types'

/** What the limiter reads off the context, which is far less than a routed request carries. */
type RateLimitedRequestContext = IHttpServerComponent.DefaultContext<GlobalContext> & {
  routerPath: string
  remoteAddress?: string
}

/** The 429 the limiter builds, and the handler response it passes through. */
type RateLimitedResponse = {
  status: number
  body?: unknown
  headers: Headers
}

/**
 * Builds the context the router would hand the middleware. Only the fields the limiter reads are
 * populated, so the cast is to the context type rather than to `any` — a field the limiter starts
 * depending on then fails to compile here instead of silently reading `undefined`.
 */
function buildContext(
  path: string,
  remoteAddress: string | undefined,
  headers: Record<string, string> = {}
): RateLimitedRequestContext {
  return {
    request: new Request(`http://localhost${path}`, { method: 'POST', headers }),
    url: new URL(`http://localhost${path}`),
    routerPath: path,
    remoteAddress,
    params: {}
  } as unknown as RateLimitedRequestContext
}

/** A logger that records nothing: these tests assert on behaviour, not on log output. */
function createSilentLogs() {
  return {
    getLogger: () => ({
      log: jest.fn(),
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn()
    })
  }
}

describe('when reading the POST /entities rate limit configuration', () => {
  let originalEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    originalEnv = process.env
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = originalEnv
  })

  describe('and neither the max nor the window is set', () => {
    let env: Environment

    beforeEach(async () => {
      delete process.env.POST_ENTITIES_RATE_LIMIT_MAX
      delete process.env.POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS
      env = await new EnvironmentBuilder().build()
    })

    it('should allow 200 requests in a 60 second window so the server runs unconfigured', () => {
      expect([
        env.getConfig(EnvironmentConfig.POST_ENTITIES_RATE_LIMIT_MAX),
        env.getConfig(EnvironmentConfig.POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS)
      ]).toEqual([DEFAULT_POST_ENTITIES_RATE_LIMIT_MAX, DEFAULT_POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS])
    })
  })

  describe('and both the max and the window are set', () => {
    let env: Environment

    beforeEach(async () => {
      process.env.POST_ENTITIES_RATE_LIMIT_MAX = '5'
      process.env.POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS = '30'
      env = await new EnvironmentBuilder().build()
    })

    it('should read both values from the environment', () => {
      expect([
        env.getConfig(EnvironmentConfig.POST_ENTITIES_RATE_LIMIT_MAX),
        env.getConfig(EnvironmentConfig.POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS)
      ]).toEqual([5, 30])
    })
  })

  describe('and the max is set to zero', () => {
    beforeEach(() => {
      process.env.POST_ENTITIES_RATE_LIMIT_MAX = '0'
    })

    it('should fail at startup rather than install a limit that rejects every deployment', async () => {
      await expect(new EnvironmentBuilder().build()).rejects.toThrow('Invalid POST_ENTITIES_RATE_LIMIT_MAX')
    })
  })

  describe('and the window is set to zero', () => {
    beforeEach(() => {
      process.env.POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS = '0'
    })

    it('should fail at startup rather than install a zero-length window', async () => {
      await expect(new EnvironmentBuilder().build()).rejects.toThrow('Invalid POST_ENTITIES_RATE_LIMIT_WINDOW_SECONDS')
    })
  })

  describe('and the max is not a number', () => {
    beforeEach(() => {
      process.env.POST_ENTITIES_RATE_LIMIT_MAX = '200req'
    })

    it('should fail at startup rather than silently truncate the value', async () => {
      await expect(new EnvironmentBuilder().build()).rejects.toThrow('Invalid POST_ENTITIES_RATE_LIMIT_MAX')
    })
  })

  describe('and no trusted client IP header is set', () => {
    let env: Environment

    beforeEach(async () => {
      delete process.env.TRUSTED_CLIENT_IP_HEADER
      env = await new EnvironmentBuilder().build()
    })

    it('should have no default, so the limiter keys on the socket address', () => {
      expect(env.getConfig(EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER)).toBeUndefined()
    })
  })

  describe('and the trusted client IP header is set with surrounding whitespace', () => {
    let env: Environment

    beforeEach(async () => {
      process.env.TRUSTED_CLIENT_IP_HEADER = '  x-real-ip  '
      env = await new EnvironmentBuilder().build()
    })

    it('should trim it, since Headers.get rejects a padded name outright', () => {
      expect(env.getConfig(EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER)).toBe('x-real-ip')
    })
  })

  describe('and the trusted client IP header is set to an empty string', () => {
    let env: Environment

    beforeEach(async () => {
      process.env.TRUSTED_CLIENT_IP_HEADER = '   '
      env = await new EnvironmentBuilder().build()
    })

    it('should opt out so the limiter keys on the socket address, rather than pass a blank name', () => {
      expect(env.getConfig(EnvironmentConfig.TRUSTED_CLIENT_IP_HEADER)).toBeUndefined()
    })
  })

  describe('and the trusted client IP header is not a valid HTTP header name', () => {
    beforeEach(() => {
      process.env.TRUSTED_CLIENT_IP_HEADER = 'x real ip'
    })

    it('should fail at startup rather than throw on every POST /entities request', async () => {
      await expect(new EnvironmentBuilder().build()).rejects.toThrow('Invalid TRUSTED_CLIENT_IP_HEADER')
    })
  })
})

describe('when a client posts entities through the rate limit middleware', () => {
  let rateLimiter: IRateLimiterComponent<GlobalContext>
  let middleware: IHttpServerComponent.IRequestHandler<RateLimitedRequestContext>
  let next: jest.Mock
  let max: number

  /** Drives the middleware the way the router does, with the route the limiter buckets on. */
  const post = async (
    remoteAddress: string | undefined,
    headers: Record<string, string> = {}
  ): Promise<RateLimitedResponse> =>
    (await middleware(buildContext('/entities', remoteAddress, headers), next)) as RateLimitedResponse

  beforeEach(() => {
    max = 3
    next = jest.fn().mockResolvedValue({ status: 200 })
    rateLimiter = createRateLimiterComponent<GlobalContext>(
      {
        cache: createInMemoryCacheComponent({ max: 100 }),
        logs: createSilentLogs(),
        metrics: createTestMetricsComponent(metricsDeclaration)
      },
      // Split the way production splits it: the process-wide settings and this server's error shape
      // on the component, the endpoint's budget at the mount.
      {
        keyPrefix: 'catalyst-content:rl',
        buildLimitExceededResponse: () => ({ status: 429, body: { error: 'Too many requests' } })
      }
    )
    middleware = rateLimiter.withRateLimitMiddleware({ max, windowSeconds: 60 })
  })

  afterEach(() => {
    jest.clearAllMocks()
  })

  describe('and the client stays within its budget', () => {
    let statuses: number[]

    beforeEach(async () => {
      statuses = []
      for (let i = 0; i < max; i++) {
        statuses.push((await post('203.0.113.7')).status)
      }
    })

    it('should run the deployment handler for every request', () => {
      expect([statuses, next.mock.calls.length]).toEqual([[200, 200, 200], max])
    })
  })

  describe('and the client exceeds its budget', () => {
    let lastResponse: any

    beforeEach(async () => {
      for (let i = 0; i < max; i++) {
        await post('203.0.113.7')
      }
      lastResponse = await post('203.0.113.7')
    })

    it('should respond with a 429 and never reach the deployment handler', () => {
      expect([lastResponse.status, next.mock.calls.length]).toEqual([429, max])
    })

    // `headers` is a `Headers` instance, not a plain object, so it must be read with `.get()`.
    it('should send a Retry-After the client can back off on', () => {
      expect(Number(lastResponse.headers.get('Retry-After'))).toBeGreaterThan(0)
    })

    // The endpoint's budget is an override on top of the component-wide options, so this also pins
    // that the override merges rather than replaces: the component-wide response builder must still
    // apply, or the 429 silently reverts to the component's own `{ ok, message }` body.
    it('should use the same error response shape as the rest of the Catalyst API', () => {
      expect(lastResponse.body).toEqual({ error: 'Too many requests' })
    })
  })

  describe('and a second endpoint is mounted without its own budget', () => {
    let statuses: number[]

    beforeEach(async () => {
      const otherMiddleware = rateLimiter.withRateLimitMiddleware()
      statuses = []
      // One more request than POST /entities allows. Nothing is rejected, because this mount falls
      // back to the component's neutral default instead of inheriting the deployment endpoint's.
      for (let i = 0; i < max + 1; i++) {
        const response = (await otherMiddleware(buildContext('/other', '203.0.113.7'), next)) as RateLimitedResponse
        statuses.push(response.status)
      }
    })

    it('should not inherit the deployment endpoint budget', () => {
      expect(statuses).toEqual([200, 200, 200, 200])
    })
  })

  describe('and a second client posts after the first is exhausted', () => {
    let response: any

    beforeEach(async () => {
      for (let i = 0; i < max + 1; i++) {
        await post('203.0.113.7')
      }
      response = await post('198.51.100.4')
    })

    it('should give that client its own budget rather than the first client sharing it away', () => {
      expect(response.status).toBe(200)
    })
  })

  describe('and the requests carry no client address at all', () => {
    let statuses: number[]

    beforeEach(async () => {
      statuses = []
      // fallbackMaxDivisor defaults to 10, so max(1, floor(3/10)) === 1 request per window.
      for (let i = 0; i < 2; i++) {
        statuses.push((await post(undefined)).status)
      }
    })

    it('should share one bucket at a tightened cap rather than grant the full limit', () => {
      expect(statuses).toEqual([200, 429])
    })
  })
})

describe('when the catalyst sits behind a proxy that sets a trusted client IP header', () => {
  let rateLimiter: IRateLimiterComponent<GlobalContext>
  let middleware: IHttpServerComponent.IRequestHandler<RateLimitedRequestContext>
  let next: jest.Mock

  // Every request arrives from the proxy, so the socket address is useless for keying.
  const postFromProxy = async (clientIp: string): Promise<RateLimitedResponse> =>
    (await middleware(buildContext('/entities', '172.18.0.2', { 'x-real-ip': clientIp }), next)) as RateLimitedResponse

  beforeEach(() => {
    next = jest.fn().mockResolvedValue({ status: 200 })
    rateLimiter = createRateLimiterComponent<GlobalContext>(
      {
        cache: createInMemoryCacheComponent({ max: 100 }),
        logs: createSilentLogs(),
        metrics: createTestMetricsComponent(metricsDeclaration)
      },
      {
        keyPrefix: 'catalyst-content:rl',
        trustedClientIpHeader: 'x-real-ip',
        max: 2,
        windowSeconds: 60,
        buildLimitExceededResponse: () => ({ status: 429, body: { error: 'Too many requests' } })
      }
    )
    middleware = rateLimiter.withRateLimitMiddleware()
  })

  afterEach(() => {
    jest.clearAllMocks()
  })

  describe('and two different clients arrive through the same proxy', () => {
    let statuses: number[]

    beforeEach(async () => {
      statuses = []
      statuses.push((await postFromProxy('203.0.113.7')).status)
      statuses.push((await postFromProxy('203.0.113.7')).status)
      statuses.push((await postFromProxy('203.0.113.7')).status)
      statuses.push((await postFromProxy('198.51.100.4')).status)
    })

    it('should limit each client separately instead of collapsing them onto the proxy address', () => {
      expect(statuses).toEqual([200, 200, 429, 200])
    })
  })
})

describe('when a trusted deployer IP posts entities through the exempted rate limit middleware', () => {
  const TRUSTED_IP = '203.0.113.50'
  let middleware: IHttpServerComponent.IRequestHandler<RateLimitedRequestContext>
  let next: jest.Mock
  let statuses: number[]

  const post = async (remoteAddress: string, headers: Record<string, string> = {}): Promise<number> =>
    ((await middleware(buildContext('/entities', remoteAddress, headers), next)) as RateLimitedResponse).status

  beforeEach(() => {
    next = jest.fn().mockResolvedValue({ status: 200 })
    const rateLimiter = createRateLimiterComponent<GlobalContext>(
      {
        cache: createInMemoryCacheComponent({ max: 100 }),
        logs: createSilentLogs(),
        metrics: createTestMetricsComponent(metricsDeclaration)
      },
      {
        keyPrefix: 'catalyst-content:rl',
        trustedClientIpHeader: 'x-real-ip',
        buildLimitExceededResponse: () => ({ status: 429, body: { error: 'Too many requests' } })
      }
    )
    middleware = withClientIpExemption(
      rateLimiter.withRateLimitMiddleware({ name: '/entities burst', max: 2, windowSeconds: 60 }),
      (ip) => ip === TRUSTED_IP,
      'x-real-ip'
    )
    statuses = []
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('and it arrives through the proxy past the burst limit', () => {
    beforeEach(async () => {
      for (let i = 0; i < 3; i++) {
        statuses.push(await post('172.18.0.2', { 'x-real-ip': TRUSTED_IP }))
      }
    })

    it('should let every request through', () => {
      expect(statuses).toEqual([200, 200, 200])
    })
  })

  describe('and it connects directly past the burst limit', () => {
    beforeEach(async () => {
      for (let i = 0; i < 3; i++) {
        statuses.push(await post(TRUSTED_IP))
      }
    })

    it('should let every request through, as the limiter keys on the socket address there', () => {
      expect(statuses).toEqual([200, 200, 200])
    })
  })

  describe('and an untrusted client posts past the burst limit', () => {
    beforeEach(async () => {
      for (let i = 0; i < 3; i++) {
        statuses.push(await post('172.18.0.2', { 'x-real-ip': '203.0.113.51' }))
      }
    })

    it('should rate limit the request past the limit', () => {
      expect(statuses).toEqual([200, 200, 429])
    })
  })
})
