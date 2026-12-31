export interface AllowancePullInput {
  allowanceId: string
  ownerPublicKey: string
  tokenIdentifier: string
  receiverPublicKey: string
  tokenAmount: bigint
}

export interface AllowancePullPrepared {
  partialHash: string
}

export interface SparkAllowanceGrantRow {
  allowancePayload?: {
    allowanceId?: Uint8Array | string
    recipientAllowlist?: Array<Uint8Array | string>
  } | null
}

export interface AllowancePullWallet {
  startAllowancePull(
    params: AllowancePullInput & {
      outputs: Array<{ receiverPublicKey: string; tokenAmount: bigint }>
    },
  ): Promise<AllowancePullPrepared & { prepared: unknown }>
  commitAllowancePull(prepared: unknown): Promise<{ txId: string }>
  queryTokenAllowances(filter: {
    ownerPublicKey: string
    spenderPublicKey?: string
    tokenIdentifier: string
  }): Promise<SparkAllowanceGrantRow[]>
}

/**
 * Spender-side pull. The pot phrase is not an input. An operator refusal
 * is returned as the error message. The same prepared pull is what
 * commitAllowancePull replays.
 *
 * The grant's recipientAllowlist is the allowed payout set. An empty list
 * permits any receiver on Spark, so this pull refuses it. A receiver that
 * is not on a non-empty list is refused before the pull starts.
 */
export async function pullAllowance(
  wallet: AllowancePullWallet,
  input: AllowancePullInput,
): Promise<{ txId: string }> {
  assertHex(input.allowanceId, 16, 'allowance id')
  assertHex(input.ownerPublicKey, 33, 'owner public key')
  assertHex(input.tokenIdentifier, 32, 'token identifier')
  assertHex(input.receiverPublicKey, 33, 'receiver public key')
  if (input.tokenAmount < 1n) {
    throw new Error('Amount must be greater than zero.')
  }
  await assertReceiverAllowed(wallet, input)
  const started = await wallet.startAllowancePull({
    allowanceId: input.allowanceId,
    ownerPublicKey: input.ownerPublicKey,
    tokenIdentifier: input.tokenIdentifier,
    receiverPublicKey: input.receiverPublicKey,
    tokenAmount: input.tokenAmount,
    outputs: [
      {
        receiverPublicKey: input.receiverPublicKey,
        tokenAmount: input.tokenAmount,
      },
    ],
  })
  const committed = await wallet.commitAllowancePull(started.prepared)
  if (!committed.txId.trim()) {
    throw new Error(
      'The pull settled without a transaction id. Do not send it again.',
    )
  }
  return { txId: committed.txId.trim() }
}

async function assertReceiverAllowed(
  wallet: AllowancePullWallet,
  input: AllowancePullInput,
): Promise<void> {
  let rows: SparkAllowanceGrantRow[]
  try {
    rows = await wallet.queryTokenAllowances({
      ownerPublicKey: input.ownerPublicKey.trim().toLowerCase(),
      tokenIdentifier: input.tokenIdentifier.trim().toLowerCase(),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    throw new Error(
      message || 'Spark could not be read. Nothing was pulled.',
    )
  }
  const wanted = input.allowanceId.trim().toLowerCase()
  const grant = (Array.isArray(rows) ? rows : []).find(
    (row) => fieldHex(row.allowancePayload?.allowanceId) === wanted,
  )
  if (!grant) {
    throw new Error('This Spark allowance was not found. Nothing was pulled.')
  }
  const allowlist = readAllowlist(grant.allowancePayload?.recipientAllowlist)
  if (allowlist.length === 0) {
    throw new Error(
      'This Spark allowance has an empty recipient list. Revoke it and sign a new grant before the next pull.',
    )
  }
  const receiver = input.receiverPublicKey.trim().toLowerCase()
  if (!allowlist.includes(receiver)) {
    throw new Error(
      'This receiver is not on the allowance recipient list. Nothing was pulled.',
    )
  }
}

function readAllowlist(
  value: Array<Uint8Array | string> | undefined,
): string[] {
  if (!Array.isArray(value)) return []
  const keys: string[] = []
  for (const entry of value) {
    const hex = fieldHex(entry)
    if (hex && hex.length === 66) keys.push(hex)
  }
  return keys
}

function fieldHex(value: Uint8Array | string | undefined): string | null {
  if (typeof value === 'string') {
    const hex = value.trim().toLowerCase().replace(/^0x/, '')
    return /^[0-9a-f]+$/.test(hex) ? hex : null
  }
  if (value instanceof Uint8Array) {
    return Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join(
      '',
    )
  }
  return null
}

function assertHex(value: string, bytes: number, label: string): void {
  const hex = value.trim().toLowerCase()
  if (hex.length !== bytes * 2 || !/^[0-9a-f]+$/.test(hex)) {
    throw new Error(`The ${label} must be ${bytes} bytes of hex.`)
  }
}
