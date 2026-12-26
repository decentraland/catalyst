import { ILoggerComponent } from '@well-known-components/interfaces'
import { canonicalizeIpAddress } from '@dcl/rate-limiter-component'

/**
 * Split by commas
 * Then trims every part
 * And removes the emtpy strings
 */
export function splitByCommaTrimAndRemoveEmptyElements(string: string): string[] {
  return (string ?? '')
    .trim()
    .toString()
    .split(/,/g)
    .map(($) => $.trim())
    .filter(($) => $ != '')
}

/**
 * Parses a comma-separated IP allowlist into canonical addresses. Invalid entries are dropped with a
 * warning rather than failing boot: a typo'd entry must not take the node down, nor fail silently.
 * @param raw The setting's value.
 * @param setting The setting's name, for the warning.
 * @param logger Where to warn about invalid entries.
 * @returns The canonical IPs.
 */
export function parseIpAllowlist(raw: string, setting: string, logger: ILoggerComponent.ILogger): Set<string> {
  const ips = new Set<string>()
  for (const entry of splitByCommaTrimAndRemoveEmptyElements(raw)) {
    const ip = canonicalizeIpAddress(entry)
    if (ip === null) {
      logger.warn(`Ignoring invalid entry in ${setting}: "${entry}" is not an IP address`)
      continue
    }
    ips.add(ip)
  }
  return ips
}
