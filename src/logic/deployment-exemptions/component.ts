import { EnvironmentConfig } from '../../Environment'
import { parseIpAllowlist, splitByCommaTrimAndRemoveEmptyElements } from '../config-helpers'
import { AppComponents } from '../../types'
import { IDeploymentExemptionsComponent } from './types'

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/

/**
 * Creates the deployment limit exemptions from `TRUSTED_DEPLOYER_IPS` and `EXEMPT_DEPLOYER_ADDRESSES`.
 * Invalid entries are dropped with a warning rather than failing boot, like `TRUSTED_SYNC_PEER_IPS`.
 * @param components Environment and logs.
 * @returns The deployment exemptions.
 */
export function createDeploymentExemptions(
  components: Pick<AppComponents, 'env' | 'logs'>
): IDeploymentExemptionsComponent {
  const { env, logs } = components
  const logger = logs.getLogger('deployment-exemptions')

  const trustedSources = parseIpAllowlist(
    env.getConfig<string>(EnvironmentConfig.TRUSTED_DEPLOYER_IPS),
    'TRUSTED_DEPLOYER_IPS',
    logger
  )

  const exemptDeployers = new Set<string>()
  for (const entry of splitByCommaTrimAndRemoveEmptyElements(
    env.getConfig<string>(EnvironmentConfig.EXEMPT_DEPLOYER_ADDRESSES)
  )) {
    if (!ADDRESS_PATTERN.test(entry)) {
      logger.warn(`Ignoring invalid entry in EXEMPT_DEPLOYER_ADDRESSES: "${entry}" is not an address`)
      continue
    }
    exemptDeployers.add(entry.toLowerCase())
  }

  if (trustedSources.size > 0 || exemptDeployers.size > 0) {
    logger.info('Deployment limit exemptions configured', {
      trustedSources: Array.from(trustedSources).join(','),
      exemptDeployers: Array.from(exemptDeployers).join(',')
    })
  }

  return {
    isTrustedSource(source: string): boolean {
      return trustedSources.has(source)
    },
    isExemptDeployer(address: string): boolean {
      return exemptDeployers.has(address.toLowerCase())
    }
  }
}
