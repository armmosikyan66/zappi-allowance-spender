import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  PULL_EVM_HELP,
  parsePullEvmArgs,
  parsePullEvmJson,
  readPullEvmInput,
} from './cli.js'
import { BASE_USDC, PLASMA_USDT0 } from './evm-chains.js'
import type { EvmTokenReader } from './evm-rpc.js'
import {
  resolveSponsoredGaslessConfig,
  submitSponsoredTransferFrom,
} from './evm-submit.js'
import {
  pullEvmAllowance,
  validateEvmAllowancePull,
  type EvmAllowancePullInput,
} from './pull-evm.js'

const OWNER = '0x1111111111111111111111111111111111111111'
const RECIPIENT = '0x2222222222222222222222222222222222222222'
const SPENDER = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266'
const PHRASE =
  'test test test test test test test test test test test junk'
const TX = `0x${'ab'.repeat(32)}`
const USER_OP = `0x${'cd'.repeat(32)}`

const BASE_PULL: EvmAllowancePullInput = {
  chainId: 8453,
  tokenAddress: BASE_USDC,
  ownerAddress: OWNER,
  recipientAddress: RECIPIENT,
  allowedRecipientAddresses: [RECIPIENT],
  amountBaseUnits: 10_000n,
  idempotencyKey: 'pull-1',
}

function reader(allowance: bigint, balance: bigint): EvmTokenReader {
  return {
    allowance: async () => allowance,
    balanceOf: async () => balance,
  }
}

describe('validateEvmAllowancePull', () => {
  it('accepts Base USDC and Plasma USDT0', () => {
    assert.equal(validateEvmAllowancePull(BASE_PULL).tokenAddress, BASE_USDC)
    assert.equal(
      validateEvmAllowancePull({
        ...BASE_PULL,
        chainId: 9745,
        tokenAddress: PLASMA_USDT0.toLowerCase(),
      }).chainId,
      9745,
    )
  })

  it('refuses unknown chains, tokens, addresses, and amounts', () => {
    assert.throws(
      () => validateEvmAllowancePull({ ...BASE_PULL, chainId: 1 }),
      /8453/,
    )
    assert.throws(
      () =>
        validateEvmAllowancePull({
          ...BASE_PULL,
          tokenAddress: PLASMA_USDT0,
        }),
      /USDC/,
    )
    assert.throws(
      () => validateEvmAllowancePull({ ...BASE_PULL, ownerAddress: '0x1234' }),
      /20-byte/,
    )
    assert.throws(
      () => validateEvmAllowancePull({ ...BASE_PULL, amountBaseUnits: 0n }),
      /greater than zero/,
    )
    assert.throws(
      () => validateEvmAllowancePull({ ...BASE_PULL, idempotencyKey: '' }),
      /idempotencyKey/,
    )
    assert.throws(
      () =>
        validateEvmAllowancePull({
          ...BASE_PULL,
          allowedRecipientAddresses: [],
        }),
      /allowedRecipientAddresses/,
    )
    assert.throws(
      () =>
        validateEvmAllowancePull({
          ...BASE_PULL,
          recipientAddress: '0x3333333333333333333333333333333333333333',
        }),
      /not on the allowed payout set/,
    )
  })
})

describe('pullEvmAllowance', () => {
  it('checks a non-zero allowance, then submits sponsored transferFrom', async () => {
    const calls: string[] = []
    const result = await pullEvmAllowance(PHRASE, BASE_PULL, {
      readSpenderEvmAddress: () => SPENDER,
      reader: {
        allowance: async (token, owner, spender) => {
          calls.push(`allowance:${token}:${owner}:${spender}`)
          return 50_000n
        },
        balanceOf: async () => {
          calls.push('balance')
          return 50_000n
        },
      },
      submit: async ({ pull, spenderEvmAddress }) => {
        calls.push('submit')
        assert.equal(pull.amountBaseUnits, 10_000n)
        assert.equal(spenderEvmAddress, SPENDER)
        return { txHash: TX, userOpHash: USER_OP, status: 'confirmed' }
      },
    })
    assert.deepEqual(calls, [
      `allowance:${BASE_USDC}:${OWNER}:${SPENDER}`,
      'balance',
      'submit',
    ])
    assert.equal(result.txHash, TX)
    assert.equal(result.status, 'confirmed')
    assert.equal(result.spenderEvmAddress, SPENDER)
  })

  it('fails fast when the allowance is zero or too small', async () => {
    await assert.rejects(
      () =>
        pullEvmAllowance(PHRASE, BASE_PULL, {
          readSpenderEvmAddress: () => SPENDER,
          reader: reader(0n, 50_000n),
          submit: async () => {
            throw new Error('should not submit')
          },
        }),
      /allowance is zero/,
    )
    await assert.rejects(
      () =>
        pullEvmAllowance(PHRASE, BASE_PULL, {
          readSpenderEvmAddress: () => SPENDER,
          reader: reader(1n, 50_000n),
          submit: async () => {
            throw new Error('should not submit')
          },
        }),
      /smaller than the pull amount/,
    )
  })

  it('replays a stored idempotency key and refuses a mismatched retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spender-evm-'))
    const first = await pullEvmAllowance(PHRASE, BASE_PULL, {
      readSpenderEvmAddress: () => SPENDER,
      reader: reader(50_000n, 50_000n),
      storeDir: dir,
      submit: async () => ({
        txHash: TX,
        userOpHash: USER_OP,
        status: 'confirmed',
      }),
    })
    const replay = await pullEvmAllowance(PHRASE, BASE_PULL, {
      readSpenderEvmAddress: () => SPENDER,
      reader: reader(0n, 0n),
      storeDir: dir,
      submit: async () => {
        throw new Error('should not submit again')
      },
    })
    assert.equal(replay.txHash, first.txHash)
    await assert.rejects(
      () =>
        pullEvmAllowance(
          PHRASE,
          { ...BASE_PULL, amountBaseUnits: 11_000n },
          {
            readSpenderEvmAddress: () => SPENDER,
            reader: reader(50_000n, 50_000n),
            storeDir: dir,
            submit: async () => {
              throw new Error('should not submit')
            },
          },
        ),
      /already used/,
    )
  })
})

describe('sponsored paymaster submission', () => {
  it('builds a sponsored Candide config for Base and Plasma', () => {
    const base = resolveSponsoredGaslessConfig(8453, {}, {})
    assert.equal(base.isSponsored, true)
    assert.equal(base.bundlerUrl, 'https://api.candide.dev/public/v4/8453')
    assert.equal(base.provider, 'https://mainnet.base.org')
    const plasma = resolveSponsoredGaslessConfig(
      9745,
      { sponsorshipPolicyId: 'policy-1' },
      {},
    )
    assert.equal(plasma.bundlerUrl, 'https://api.candide.dev/public/v4/9745')
    assert.equal(plasma.sponsorshipPolicyId, 'policy-1')
  })

  it('submits transferFrom calldata through the sponsored account', async () => {
    const sent: Array<{ to: string; data: string }> = []
    const result = await submitSponsoredTransferFrom(
      {
        phrase: PHRASE,
        chainId: 8453,
        tokenAddress: BASE_USDC,
        ownerAddress: OWNER,
        recipientAddress: RECIPIENT,
        amountBaseUnits: 10_000n,
        spenderEvmAddress: SPENDER,
      },
      {
        openAccount: async (_phrase, config) => {
          assert.equal(config.isSponsored, true)
          return {
            getAddress: async () => SPENDER,
            sendTransaction: async (tx) => {
              sent.push({ to: tx.to, data: tx.data })
              return { hash: USER_OP }
            },
            waitForTransaction: async (hash) => {
              assert.equal(hash, USER_OP)
              return { success: true, receipt: { hash: TX } }
            },
          }
        },
      },
    )
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.to, BASE_USDC)
    assert.match(sent[0]?.data ?? '', /^0x23b872dd/)
    assert.equal(result.txHash, TX)
    assert.equal(result.status, 'confirmed')
  })

  it('refuses a mismatched spender address and an unconfirmed receipt', async () => {
    await assert.rejects(
      () =>
        submitSponsoredTransferFrom(
          {
            phrase: PHRASE,
            chainId: 8453,
            tokenAddress: BASE_USDC,
            ownerAddress: OWNER,
            recipientAddress: RECIPIENT,
            amountBaseUnits: 1n,
            spenderEvmAddress: SPENDER,
          },
          {
            openAccount: async () => ({
              getAddress: async () => OWNER,
              sendTransaction: async () => ({ hash: USER_OP }),
              waitForTransaction: async () => ({
                success: true,
                receipt: { hash: TX },
              }),
            }),
          },
        ),
      /does not match/,
    )
    await assert.rejects(
      () =>
        submitSponsoredTransferFrom(
          {
            phrase: PHRASE,
            chainId: 8453,
            tokenAddress: BASE_USDC,
            ownerAddress: OWNER,
            recipientAddress: RECIPIENT,
            amountBaseUnits: 1n,
            spenderEvmAddress: SPENDER,
          },
          {
            openAccount: async () => ({
              getAddress: async () => SPENDER,
              sendTransaction: async () => ({ hash: USER_OP }),
              waitForTransaction: async () => ({
                success: false,
                receipt: { hash: TX },
              }),
            }),
          },
        ),
      /did not confirm/,
    )
  })
})

describe('parsePullEvmArgs and JSON', () => {
  it('reads flags and camelCase or snake_case JSON', () => {
    const parsed = parsePullEvmArgs([
      '--chain-id',
      '8453',
      '--token',
      BASE_USDC,
      '--owner',
      OWNER,
      '--recipient',
      RECIPIENT,
      '--allowed-recipient',
      RECIPIENT,
      '--amount',
      '10000',
      '--idempotency-key',
      'pull-1',
    ])
    assert.equal(parsed.amountBaseUnits, 10_000n)
    assert.throws(
      () =>
        parsePullEvmArgs([
          '--chain-id',
          '8453',
          '--token',
          BASE_USDC,
          '--owner',
          OWNER,
          '--recipient',
          RECIPIENT,
          '--allowed-recipient',
          RECIPIENT,
          '--amount',
          '10000',
        ]),
      /Missing --idempotency-key/,
    )
    const json = parsePullEvmJson(
      JSON.stringify({
        chain_id: 9745,
        token_address: PLASMA_USDT0,
        owner_evm_address: OWNER,
        recipient_evm_address: RECIPIENT,
        allowed_recipient_addresses: [RECIPIENT],
        amount_base_units: '7',
        idempotency_key: 'k2',
        bundler_url: 'https://bundler.example',
      }),
    )
    assert.equal(json.chainId, 9745)
    assert.equal(json.amountBaseUnits, 7n)
    assert.equal(json.paymaster?.bundlerUrl, 'https://bundler.example')
    assert.throws(
      () =>
        parsePullEvmJson(
          JSON.stringify({
            chainId: 8453,
            tokenAddress: BASE_USDC,
            ownerAddress: OWNER,
            recipientAddress: RECIPIENT,
            allowedRecipientAddresses: [RECIPIENT],
            amountBaseUnits: '10000',
          }),
        ),
      /Missing idempotencyKey/,
    )
  })

  it('reads --from-json and documents help', async () => {
    const body = JSON.stringify({
      chainId: 8453,
      tokenAddress: BASE_USDC,
      ownerAddress: OWNER,
      recipientAddress: RECIPIENT,
      allowedRecipientAddresses: [RECIPIENT],
      amountBaseUnits: '42',
      idempotencyKey: 'from-json',
    })
    const file = join(mkdtempSync(join(tmpdir(), 'spender-evm-json-')), 'a.json')
    writeFileSync(file, body)
    assert.equal((await readPullEvmInput(['--from-json', file])).amountBaseUnits, 42n)
    assert.match(PULL_EVM_HELP, /--from-json \[file\|-\]/)
  })
})
