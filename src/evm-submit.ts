import {
  Bundler,
  CandidePaymaster,
  ENTRYPOINT_V8,
  JsonRpcNode,
  Simple7702Account,
  createAndSignEip7702DelegationAuthorization,
  type SendUseroperationResponse,
} from 'abstractionkit'
import { deriveSpenderEvmKey } from './evm-address.js'
import {
  EVM_7702_DELEGATION_ADDRESS,
  EVM_7702_ENTRY_POINT_VERSION,
  candideV4BundlerUrl,
  evmPullChain,
} from './evm-chains.js'
import { encodeTransferFrom } from './evm-abi.js'

export interface EvmPaymasterConfig {
  rpcUrl?: string
  bundlerUrl?: string
  paymasterUrl?: string
  sponsorshipPolicyId?: string
  delegationAddress?: string
}

export interface SponsoredTransferFromInput {
  phrase: string
  chainId: number
  tokenAddress: string
  ownerAddress: string
  recipientAddress: string
  amountBaseUnits: bigint
  spenderEvmAddress: string
  paymaster?: EvmPaymasterConfig
}

export interface SponsoredTransferFromResult {
  txHash: string
  userOpHash: string
  status: 'confirmed'
}

export interface SponsoredGaslessAccount {
  getAddress(): Promise<string>
  sendTransaction(tx: {
    to: string
    value: bigint
    data: string
  }): Promise<{ hash: string }>
  waitForTransaction(hash: string): Promise<{
    success?: boolean
    receipt?: { hash?: string } | null
  }>
  dispose?(): void
}

export interface SponsoredSubmitDeps {
  openAccount?: (
    phrase: string,
    config: SponsoredGaslessConfig,
  ) => Promise<SponsoredGaslessAccount>
}

export interface SponsoredGaslessConfig {
  provider: string
  chainId: number
  bundlerUrl: string
  paymasterUrl: string
  delegationAddress: string
  entryPointVersion: typeof EVM_7702_ENTRY_POINT_VERSION
  isSponsored: true
  sponsorshipPolicyId?: string
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/

export function resolveSponsoredGaslessConfig(
  chainId: number,
  paymaster: EvmPaymasterConfig = {},
  env: NodeJS.ProcessEnv = process.env,
): SponsoredGaslessConfig {
  const chain = evmPullChain(chainId)
  const rpcUrl =
    trimToUndefined(paymaster.rpcUrl) ??
    trimToUndefined(env.ZAPPI_EVM_RPC_URL) ??
    chain.rpcUrl
  const bundlerUrl =
    trimToUndefined(paymaster.bundlerUrl) ??
    trimToUndefined(env.ZAPPI_EVM_BUNDLER_URL) ??
    candideV4BundlerUrl(chainId)
  const paymasterUrl =
    trimToUndefined(paymaster.paymasterUrl) ??
    trimToUndefined(env.ZAPPI_EVM_PAYMASTER_URL) ??
    bundlerUrl
  const sponsorshipPolicyId =
    trimToUndefined(paymaster.sponsorshipPolicyId) ??
    trimToUndefined(env.ZAPPI_EVM_SPONSORSHIP_POLICY_ID)
  const config: SponsoredGaslessConfig = {
    provider: rpcUrl,
    chainId,
    bundlerUrl,
    paymasterUrl,
    delegationAddress:
      trimToUndefined(paymaster.delegationAddress) ??
      EVM_7702_DELEGATION_ADDRESS,
    entryPointVersion: EVM_7702_ENTRY_POINT_VERSION,
    isSponsored: true,
  }
  if (sponsorshipPolicyId) config.sponsorshipPolicyId = sponsorshipPolicyId
  return config
}

/**
 * Submits ERC-20 transferFrom through EIP-7702 + a sponsored ERC-4337
 * paymaster so a $0 spender EOA can pull without holding native gas.
 * Uses Candide's abstractionkit (pure JS) so the standalone binary can bundle it.
 */
export async function submitSponsoredTransferFrom(
  input: SponsoredTransferFromInput,
  deps: SponsoredSubmitDeps = {},
): Promise<SponsoredTransferFromResult> {
  const config = resolveSponsoredGaslessConfig(input.chainId, input.paymaster)
  const data = encodeTransferFrom(
    input.ownerAddress,
    input.recipientAddress,
    input.amountBaseUnits,
  )
  const openAccount = deps.openAccount ?? openSponsoredAccount
  const account = await openAccount(input.phrase, config)
  try {
    const address = (await account.getAddress()).trim().toLowerCase()
    if (address !== input.spenderEvmAddress.trim().toLowerCase()) {
      throw new Error(
        'The derived spender EVM address does not match this machine.',
      )
    }
    const sent = await account.sendTransaction({
      to: input.tokenAddress,
      value: 0n,
      data,
    })
    const userOpHash = sent.hash.trim()
    if (!TX_HASH.test(userOpHash)) {
      throw new Error(
        'The sponsored pull was submitted without a user operation hash. Do not send it again.',
      )
    }
    const receipt = await account.waitForTransaction(userOpHash)
    const txHash = receipt.receipt?.hash?.trim() ?? ''
    if (receipt.success === false || !TX_HASH.test(txHash)) {
      throw new Error(
        'The sponsored pull did not confirm. Check the receipt before sending it again.',
      )
    }
    return { txHash, userOpHash, status: 'confirmed' }
  } finally {
    account.dispose?.()
  }
}

async function openSponsoredAccount(
  phrase: string,
  config: SponsoredGaslessConfig,
): Promise<SponsoredGaslessAccount> {
  const derived = deriveSpenderEvmKey(phrase)
  const privateKeyHex = `0x${Buffer.from(derived.privateKey).toString('hex')}`
  const node = new JsonRpcNode(config.provider)
  const smartAccount = new Simple7702Account(derived.address, {
    entrypointAddress: ENTRYPOINT_V8,
    delegateeAddress: config.delegationAddress,
  })
  let pending: SendUseroperationResponse | null = null
  return {
    getAddress: async () => derived.address,
    sendTransaction: async (tx) => {
      const chainIdHex = await node.chainId()
      if (BigInt(chainIdHex) !== BigInt(config.chainId)) {
        throw new Error('The chain RPC does not match chainId.')
      }
      const delegated = await node.getDelegatedAddress(derived.address)
      const needsAuth =
        !delegated ||
        delegated.toLowerCase() !== config.delegationAddress.toLowerCase()
      const overrides: {
        eip7702Auth?: {
          chainId: bigint
          address: string
          nonce: bigint
          yParity: string
          r: string
          s: string
        }
      } = {}
      if (needsAuth) {
        const nonce = await node.getTransactionCount(derived.address)
        const signed = createAndSignEip7702DelegationAuthorization(
          BigInt(config.chainId),
          config.delegationAddress,
          nonce,
          privateKeyHex,
        )
        overrides.eip7702Auth = {
          chainId: BigInt(signed.chainId),
          address: signed.address,
          nonce: BigInt(signed.nonce),
          yParity: signed.yParity,
          r: signed.r,
          s: signed.s,
        }
      }
      const unsigned = await smartAccount.createUserOperation(
        [{ to: tx.to, value: tx.value, data: tx.data }],
        config.provider,
        config.bundlerUrl,
        overrides,
      )
      const paymaster = new CandidePaymaster(config.paymasterUrl)
      const sponsored = await paymaster.createSponsorPaymasterUserOperation(
        smartAccount,
        unsigned,
        config.bundlerUrl,
        config.sponsorshipPolicyId,
      )
      sponsored.userOperation.signature = smartAccount.signUserOperation(
        sponsored.userOperation,
        privateKeyHex,
        BigInt(config.chainId),
      )
      pending = await smartAccount.sendUserOperation(
        sponsored.userOperation,
        config.bundlerUrl,
      )
      return { hash: pending.userOperationHash }
    },
    waitForTransaction: async (hash) => {
      if (pending && pending.userOperationHash === hash) {
        const receipt = await pending.included(180, 4)
        return {
          success: receipt?.success,
          receipt: receipt ? { hash: receipt.receipt.transactionHash } : null,
        }
      }
      const receipt = await new Bundler(config.bundlerUrl).getUserOperationReceipt(
        hash,
      )
      return {
        success: receipt?.success,
        receipt: receipt ? { hash: receipt.receipt.transactionHash } : null,
      }
    },
    dispose: () => {
      derived.privateKey.fill(0)
    },
  }
}

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}
