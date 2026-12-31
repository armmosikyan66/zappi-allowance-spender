import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PULL_HELP, parsePullArgs, parsePullJson, readPullInput } from './cli.js'
import { pullAllowance, type AllowancePullWallet } from './pull.js'

const ALLOWANCE = 'ab'.repeat(16)
const OWNER = `02${'11'.repeat(32)}`
const TOKEN = '22'.repeat(32)
const RECEIVER = `03${'33'.repeat(32)}`
const FOREIGN = `02${'44'.repeat(32)}`

function grantWallet(
  allowlist: string[],
  extra: Partial<AllowancePullWallet> = {},
): AllowancePullWallet {
  return {
    queryTokenAllowances: async () => [
      {
        allowancePayload: {
          allowanceId: ALLOWANCE,
          recipientAllowlist: allowlist,
        },
      },
    ],
    startAllowancePull: async () => ({
      partialHash: 'aa',
      prepared: { partialHash: 'aa' },
    }),
    commitAllowancePull: async () => ({ txId: 'bb'.repeat(32) }),
    ...extra,
  }
}

describe('pullAllowance', () => {
  it('starts and commits without a pot phrase', async () => {
    const calls: string[] = []
    const wallet = grantWallet([RECEIVER], {
      startAllowancePull: async (params) => {
        calls.push('start')
        assert.equal('phrase' in params, false)
        assert.equal(params.tokenAmount, 10_000n)
        return { partialHash: 'aa', prepared: { partialHash: 'aa' } }
      },
      commitAllowancePull: async (prepared) => {
        calls.push('commit')
        assert.deepEqual(prepared, { partialHash: 'aa' })
        return { txId: 'bb'.repeat(32) }
      },
    })
    const result = await pullAllowance(wallet, {
      allowanceId: ALLOWANCE,
      ownerPublicKey: OWNER,
      tokenIdentifier: TOKEN,
      receiverPublicKey: RECEIVER,
      tokenAmount: 10_000n,
    })
    assert.deepEqual(calls, ['start', 'commit'])
    assert.equal(result.txId, 'bb'.repeat(32))
  })

  it('refuses an empty recipient list before the pull starts', async () => {
    const calls: string[] = []
    const wallet = grantWallet([], {
      startAllowancePull: async () => {
        calls.push('start')
        return { partialHash: 'aa', prepared: { partialHash: 'aa' } }
      },
    })
    await assert.rejects(
      () =>
        pullAllowance(wallet, {
          allowanceId: ALLOWANCE,
          ownerPublicKey: OWNER,
          tokenIdentifier: TOKEN,
          receiverPublicKey: RECEIVER,
          tokenAmount: 1n,
        }),
      /empty recipient list/,
    )
    assert.deepEqual(calls, [])
  })

  it('refuses a well-formed receiver that is not on the grant', async () => {
    const calls: string[] = []
    const wallet = grantWallet([RECEIVER], {
      startAllowancePull: async () => {
        calls.push('start')
        return { partialHash: 'aa', prepared: { partialHash: 'aa' } }
      },
    })
    await assert.rejects(
      () =>
        pullAllowance(wallet, {
          allowanceId: ALLOWANCE,
          ownerPublicKey: OWNER,
          tokenIdentifier: TOKEN,
          receiverPublicKey: FOREIGN,
          tokenAmount: 1n,
        }),
      /not on the allowance recipient list/,
    )
    assert.deepEqual(calls, [])
  })

  it('surfaces an operator refusal', async () => {
    const wallet = grantWallet([RECEIVER], {
      startAllowancePull: async () => {
        throw new Error('token allowance has expired')
      },
      commitAllowancePull: async () => ({ txId: 'nope' }),
    })
    await assert.rejects(
      () =>
        pullAllowance(wallet, {
          allowanceId: ALLOWANCE,
          ownerPublicKey: OWNER,
          tokenIdentifier: TOKEN,
          receiverPublicKey: RECEIVER,
          tokenAmount: 1n,
        }),
      /expired/,
    )
  })
})

describe('parsePullArgs', () => {
  it('reads the public pull fields', () => {
    const parsed = parsePullArgs([
      '--allowance-id',
      ALLOWANCE,
      '--owner-public-key',
      OWNER,
      '--token-identifier',
      TOKEN,
      '--receiver-public-key',
      RECEIVER,
      '--amount',
      '10000',
    ])
    assert.equal(parsed.tokenAmount, 10_000n)
    assert.equal(parsed.allowanceId, ALLOWANCE)
  })
})

describe('parsePullJson', () => {
  const camel = {
    allowanceId: ALLOWANCE,
    ownerPublicKey: OWNER,
    tokenIdentifier: TOKEN,
    receiverPublicKey: RECEIVER,
  }
  const snake = {
    allowance_id: ALLOWANCE,
    owner_public_key: OWNER,
    token_identifier: TOKEN,
    receiver_public_key: RECEIVER,
  }

  it('reads camelCase keys with a string amount', () => {
    const parsed = parsePullJson(JSON.stringify({ ...camel, amount: '10000' }))
    assert.deepEqual(parsed, {
      allowanceId: ALLOWANCE,
      ownerPublicKey: OWNER,
      tokenIdentifier: TOKEN,
      receiverPublicKey: RECEIVER,
      tokenAmount: 10_000n,
    })
  })

  it('reads snake_case keys with a numeric amount', () => {
    const parsed = parsePullJson(JSON.stringify({ ...snake, amount: 10000 }))
    assert.equal(parsed.tokenAmount, 10_000n)
    assert.equal(parsed.allowanceId, ALLOWANCE)
  })

  it('accepts token_amount and tokenAmount for the amount', () => {
    assert.equal(
      parsePullJson(JSON.stringify({ ...snake, token_amount: '5' })).tokenAmount,
      5n,
    )
    assert.equal(
      parsePullJson(JSON.stringify({ ...camel, tokenAmount: 7 })).tokenAmount,
      7n,
    )
  })

  it('rejects amounts that are not whole numbers', () => {
    for (const amount of [1.5, -1, '1.5', '-3', '', 'abc', null, 2 ** 60, true]) {
      assert.throws(
        () => parsePullJson(JSON.stringify({ ...camel, amount })),
        /whole number/,
      )
    }
  })

  it('rejects a missing field, a duplicate key, and non-object JSON', () => {
    assert.throws(() => parsePullJson(JSON.stringify(camel)), /Missing amount/)
    assert.throws(
      () =>
        parsePullJson(
          JSON.stringify({ ...camel, amount: '1', allowance_id: ALLOWANCE }),
        ),
      /once/,
    )
    assert.throws(() => parsePullJson('[]'), /object/)
    assert.throws(() => parsePullJson('nope'), /not valid/)
  })
})

describe('readPullInput', () => {
  const body = JSON.stringify({
    allowance_id: ALLOWANCE,
    owner_public_key: OWNER,
    token_identifier: TOKEN,
    receiver_public_key: RECEIVER,
    amount: '42',
  })

  it('reads a file', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'spender-json-')), 'a.json')
    writeFileSync(file, body)
    const parsed = await readPullInput(['--from-json', file])
    assert.equal(parsed.tokenAmount, 42n)
  })

  it('reads stdin for - and for a bare flag', async () => {
    const stdin = async () => body
    assert.equal((await readPullInput(['--from-json', '-'], stdin)).tokenAmount, 42n)
    assert.equal((await readPullInput(['--from-json'], stdin)).tokenAmount, 42n)
  })

  it('refuses to mix --from-json with other flags', async () => {
    await assert.rejects(
      () => readPullInput(['--from-json', '-', '--amount', '1'], async () => body),
      /alone/,
    )
  })

  it('reports an unreadable file without leaking contents', async () => {
    await assert.rejects(
      () => readPullInput(['--from-json', '/nonexistent/x.json']),
      /Could not read/,
    )
  })

  it('falls back to flags without --from-json', async () => {
    const parsed = await readPullInput([
      '--allowance-id', ALLOWANCE,
      '--owner-public-key', OWNER,
      '--token-identifier', TOKEN,
      '--receiver-public-key', RECEIVER,
      '--amount', '3',
    ])
    assert.equal(parsed.tokenAmount, 3n)
  })
})

describe('pull --help', () => {
  it('documents --from-json', () => {
    assert.match(PULL_HELP, /--from-json \[file\|-\]/)
    assert.match(PULL_HELP, /snake_case/)
  })
})
