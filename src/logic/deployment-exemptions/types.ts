/**
 * Who is exempt from the POST /entities deployment limits: trusted client IPs (`TRUSTED_DEPLOYER_IPS`) from
 * the limits keyed on the client source, and signer wallets (`EXEMPT_DEPLOYER_ADDRESSES`) from the limits
 * keyed on the deployer.
 */
export interface IDeploymentExemptionsComponent {
  /**
   * Whether a client source skips the per-source limits: the burst limit, the daily deployment quota
   * and the per-source upload limits.
   * @param source The canonical client IP, as `createClientSourceResolver` resolves it.
   * @returns True when the source is listed in `TRUSTED_DEPLOYER_IPS`.
   */
  isTrustedSource(source: string): boolean
  /**
   * Whether a signer skips the deployer limits: the daily deployment quota, the per-pointer deployment
   * rate limit and the per-account partial upload quotas. Callers must only act on it for a signer whose
   * signature was verified.
   * @param address The auth chain's owner address, in any case.
   * @returns True when the address is listed in `EXEMPT_DEPLOYER_ADDRESSES`.
   */
  isExemptDeployer(address: string): boolean
}
