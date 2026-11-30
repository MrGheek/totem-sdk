export class SpliceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SpliceError';
    this.code = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PendingHTLCError extends SpliceError {
  constructor(pendingCount: number) {
    super(
      'PENDING_HTLC',
      `Cannot splice: ${pendingCount} HTLC(s) still pending. Fulfill or timeout all HTLCs before splicing.`,
    );
    this.name = 'PendingHTLCError';
  }
}

export class SpliceChannelStatusError extends SpliceError {
  constructor(required: string, actual: string) {
    super(
      'INVALID_CHANNEL_STATUS',
      `Splice requires channel status '${required}', got '${actual}'.`,
    );
    this.name = 'SpliceChannelStatusError';
  }
}

export class SpliceBalanceConservationError extends SpliceError {
  constructor(expected: bigint, actual: bigint) {
    super(
      'BALANCE_CONSERVATION',
      `Splice balance conservation failed: expected ${expected}, got ${actual}.`,
    );
    this.name = 'SpliceBalanceConservationError';
  }
}

export class SpliceSignatureMismatchError extends SpliceError {
  constructor(detail: string) {
    super('SIGNATURE_MISMATCH', `Splice signature mismatch: ${detail}`);
    this.name = 'SpliceSignatureMismatchError';
  }
}

export class SpliceMissingPartyError extends SpliceError {
  constructor(partyId: string) {
    super('MISSING_PARTY', `Party '${partyId}' not found in channel.`);
    this.name = 'SpliceMissingPartyError';
  }
}

export class SpliceInsufficientFundsError extends SpliceError {
  constructor(available: bigint, requested: bigint) {
    super(
      'INSUFFICIENT_FUNDS',
      `Splice-out withdraws ${requested} but channel only holds ${available}.`,
    );
    this.name = 'SpliceInsufficientFundsError';
  }
}

/**
 * OMN-200: the built draft pays out more than it spends. Balances may be
 * conserved on paper while the transaction is unconfirmable, so the builder
 * compares the actual input and output totals and fails before anyone signs.
 */
export class SpliceValueConservationError extends SpliceError {
  constructor(inputTotal: bigint, outputTotal: bigint) {
    super(
      'VALUE_CONSERVATION',
      `Splice draft outputs (${outputTotal}) exceed its inputs (${inputTotal}); ` +
      'the transaction cannot confirm.',
    );
    this.name = 'SpliceValueConservationError';
  }
}

/**
 * OMN-201: a splice proposal was replayed with a different transaction digest
 * for the same `spliceId`. The first acceptance is already bound to the earlier
 * digest, so a second, different one can never be honoured.
 */
export class SpliceProposalReplayError extends SpliceError {
  constructor(spliceId: string) {
    super(
      'PROPOSAL_REPLAY',
      `Splice proposal ${spliceId} was already accepted for a different digest.`,
    );
    this.name = 'SpliceProposalReplayError';
  }
}
