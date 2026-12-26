export const BASE_CHAIN_ID = 8453
export const PLASMA_CHAIN_ID = 9745

export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const PLASMA_USDT0 = '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb'

export const EVM_7702_ENTRY_POINT_VERSION = '0.8' as const
export const EVM_7702_DELEGATION_ADDRESS =
  '0xe6Cae83BdE06E4c305530e199D7217f42808555B'
export const CANDIDE_V4_PAYMASTER_V08 =
  '0xCaD1de98554447cC08779830D9513B9d96A9aF48'

export type EvmPullChainId = typeof BASE_CHAIN_ID | typeof PLASMA_CHAIN_ID

export interface EvmPullChain {
  chainId: EvmPullChainId
  tokenAddress: string
  tokenSymbol: 'USDC' | 'USDT0'
  rpcUrl: string
  bundlerUrl: string
}

const CHAINS: Record<EvmPullChainId, EvmPullChain> = {
  [BASE_CHAIN_ID]: {
    chainId: BASE_CHAIN_ID,
    tokenAddress: BASE_USDC,
    tokenSymbol: 'USDC',
    rpcUrl: 'https://mainnet.base.org',
    bundlerUrl: `https://api.candide.dev/public/v4/${BASE_CHAIN_ID}`,
  },
  [PLASMA_CHAIN_ID]: {
    chainId: PLASMA_CHAIN_ID,
    tokenAddress: PLASMA_USDT0,
    tokenSymbol: 'USDT0',
    rpcUrl: 'https://rpc.plasma.to',
    bundlerUrl: `https://api.candide.dev/public/v4/${PLASMA_CHAIN_ID}`,
  },
}

export function isEvmPullChainId(chainId: number): chainId is EvmPullChainId {
  return chainId === BASE_CHAIN_ID || chainId === PLASMA_CHAIN_ID
}

export function evmPullChain(chainId: number): EvmPullChain {
  if (!isEvmPullChainId(chainId)) {
    throw new Error('chainId must be 8453 (Base) or 9745 (Plasma).')
  }
  return CHAINS[chainId]
}

export function assertAllowedEvmToken(
  chainId: number,
  tokenAddress: string,
): EvmPullChain {
  const chain = evmPullChain(chainId)
  if (normalizeAddress(tokenAddress) !== normalizeAddress(chain.tokenAddress)) {
    throw new Error(
      `tokenAddress must be ${chain.tokenSymbol} on chain ${chain.chainId}.`,
    )
  }
  return chain
}

export function normalizeAddress(value: string): string {
  return value.trim().toLowerCase()
}

export function candideV4BundlerUrl(chainId: number): string {
  return evmPullChain(chainId).bundlerUrl
}
