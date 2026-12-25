import { EnvironmentConfig } from '../../../src/Environment'
import { createDeploymentExemptions, IDeploymentExemptionsComponent } from '../../../src/logic/deployment-exemptions'

const EXEMPT_ADDRESS = '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'

describe('when creating the deployment exemptions', () => {
  let config: Partial<Record<EnvironmentConfig, string>>
  let warn: jest.Mock
  let exemptions: IDeploymentExemptionsComponent

  beforeEach(() => {
    config = {}
    warn = jest.fn()
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  function build(): IDeploymentExemptionsComponent {
    return createDeploymentExemptions({
      env: { getConfig: (key: EnvironmentConfig) => config[key] } as any,
      logs: { getLogger: () => ({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() }) }
    })
  }

  describe('and nothing is configured', () => {
    beforeEach(() => {
      exemptions = build()
    })

    it('should trust no source', () => {
      expect(exemptions.isTrustedSource('203.0.113.1')).toBe(false)
    })

    it('should exempt no deployer', () => {
      expect(exemptions.isExemptDeployer(EXEMPT_ADDRESS)).toBe(false)
    })

    it('should not trust the unresolved source', () => {
      expect(exemptions.isTrustedSource('')).toBe(false)
    })
  })

  describe('and trusted deployer IPs are configured', () => {
    beforeEach(() => {
      config[EnvironmentConfig.TRUSTED_DEPLOYER_IPS] = ' 203.0.113.1 , 2001:0DB8:0000:0000:0000:0000:0000:0001,,'
      exemptions = build()
    })

    it('should trust a listed IPv4 source', () => {
      expect(exemptions.isTrustedSource('203.0.113.1')).toBe(true)
    })

    it('should trust a listed IPv6 source in the canonical form the client source resolves to', () => {
      expect(exemptions.isTrustedSource('2001:db8::1')).toBe(true)
    })

    it('should not trust an unlisted source', () => {
      expect(exemptions.isTrustedSource('203.0.113.2')).toBe(false)
    })

    it('should not warn about any entry', () => {
      expect(warn).not.toHaveBeenCalled()
    })
  })

  describe('and a trusted deployer IP entry is not an IP address', () => {
    beforeEach(() => {
      config[EnvironmentConfig.TRUSTED_DEPLOYER_IPS] = 'not-an-ip,203.0.113.300,203.0.113.1'
      exemptions = build()
    })

    it('should drop the invalid entries with a warning each', () => {
      expect(warn).toHaveBeenCalledTimes(2)
    })

    it('should keep the valid entries', () => {
      expect(exemptions.isTrustedSource('203.0.113.1')).toBe(true)
    })
  })

  describe('and exempt deployer addresses are configured', () => {
    beforeEach(() => {
      config[EnvironmentConfig.EXEMPT_DEPLOYER_ADDRESSES] = ` ${EXEMPT_ADDRESS} `
      exemptions = build()
    })

    it('should exempt the listed address in lower case', () => {
      expect(exemptions.isExemptDeployer(EXEMPT_ADDRESS.toLowerCase())).toBe(true)
    })

    it('should exempt the listed address in upper case', () => {
      expect(exemptions.isExemptDeployer('0x' + EXEMPT_ADDRESS.slice(2).toUpperCase())).toBe(true)
    })

    it('should not exempt another address', () => {
      expect(exemptions.isExemptDeployer('0x' + '1'.repeat(40))).toBe(false)
    })
  })

  describe('and an exempt deployer address entry is not an address', () => {
    beforeEach(() => {
      config[EnvironmentConfig.EXEMPT_DEPLOYER_ADDRESSES] = [
        '0x1234',
        '1'.repeat(40),
        '0x' + 'g'.repeat(40),
        EXEMPT_ADDRESS
      ].join(',')
      exemptions = build()
    })

    it('should drop the invalid entries with a warning each', () => {
      expect(warn).toHaveBeenCalledTimes(3)
    })

    it('should keep the valid entries', () => {
      expect(exemptions.isExemptDeployer(EXEMPT_ADDRESS)).toBe(true)
    })
  })
})
