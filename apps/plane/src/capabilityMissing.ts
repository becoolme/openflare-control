import { OfControlError } from 'openflare-control'

/** The single API refusal for a desired operation whose required cell
 * capability bits are absent or not yet reported. `missing` is the machine
 * readable capability-key list and `cellId` the public cell identity the
 * request targeted; both belong on every response so console and CLI clients
 * do not have to parse the English message. */
export class CellCapabilityMissingError extends OfControlError {
  readonly missing: readonly string[]
  readonly cellId: string

  constructor(input: {
    cellId: string
    missing: readonly string[]
    capabilities?: unknown
    message?: string
  }) {
    const missing = [...new Set(input.missing)]
    super(
      409,
      input.message ??
        (input.capabilities == null
          ? `Cell ${input.cellId} has not reported its capabilities yet (required: ${missing.join(', ')}); retry once its cell controller has acknowledged a publication`
          : `Cell ${input.cellId} lacks capabilities: ${missing.join(', ')}`),
      'OF_CELL_CAPABILITY_MISSING'
    )
    this.name = 'CellCapabilityMissingError'
    this.missing = missing
    this.cellId = input.cellId
  }

  get responseFields(): { missing: string[]; cellId: string } {
    return { missing: [...this.missing], cellId: this.cellId }
  }
}

/** Compatibility helper for the admission paths that historically built this
 * refusal inline. Keep the unknown-inventory wording distinct: a null
 * capability row means "not reported yet" (retryable), never proof that the
 * feature is absent. */
export function cellCapabilityMissingError(
  cellId: string,
  missing: readonly string[],
  capabilities: unknown,
  message?: string
): CellCapabilityMissingError {
  return new CellCapabilityMissingError({ cellId, missing, capabilities, message })
}
