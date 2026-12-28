import { decodeUint256, encodeAllowance, encodeBalanceOf } from './evm-abi.js'

export interface EvmTokenReader {
  allowance(
    tokenAddress: string,
    ownerAddress: string,
    spenderAddress: string,
  ): Promise<bigint>
  balanceOf(tokenAddress: string, ownerAddress: string): Promise<bigint>
}

export function createEvmTokenReader(rpcUrl: string): EvmTokenReader {
  return {
    allowance: (tokenAddress, ownerAddress, spenderAddress) =>
      ethCallUint256(
        rpcUrl,
        tokenAddress,
        encodeAllowance(ownerAddress, spenderAddress),
      ),
    balanceOf: (tokenAddress, ownerAddress) =>
      ethCallUint256(rpcUrl, tokenAddress, encodeBalanceOf(ownerAddress)),
  }
}

async function ethCallUint256(
  rpcUrl: string,
  to: string,
  data: string,
): Promise<bigint> {
  const result = await jsonRpc(rpcUrl, 'eth_call', [
    { to, data },
    'latest',
  ])
  if (typeof result !== 'string') {
    throw new Error('The chain returned an unreadable token amount.')
  }
  return decodeUint256(result)
}

export async function jsonRpc(
  rpcUrl: string,
  method: string,
  params: unknown[],
): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  } catch {
    throw new Error('Could not reach the chain RPC.')
  }
  if (!response.ok) {
    throw new Error('Could not reach the chain RPC.')
  }
  let body: { result?: unknown; error?: { message?: string } }
  try {
    body = (await response.json()) as {
      result?: unknown
      error?: { message?: string }
    }
  } catch {
    throw new Error('The chain RPC returned unreadable JSON.')
  }
  if (body.error) {
    throw new Error('The chain RPC refused the read.')
  }
  return body.result
}
