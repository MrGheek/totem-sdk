import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type { ChannelSigner, OmniaChannel, UpdateStateResult } from './types.js';
import { applyProgramTransition } from './channel.js';
import { getStateBigInt } from './state-vars.js';
import { METER_READING_PORT, METER_UNIT_PRICE_PORT } from './program.js';

/**
 * Record a meter reading and charge usage at the channel's agreed rate.
 *
 * R2-SIGN-5: the rate is a channel term (STATE(132)), not a parameter. The old
 * signature took `unitPrice` from the caller and computed the payment from it,
 * so whoever recorded a reading chose what the payer was charged — the program
 * validator that compares `PAYMENT EQ USAGE MUL UNITPRICE` was never consulted
 * on the local signing path. `unitPrice` is now only a *confirmation* of the
 * agreed price: a caller may restate it, but a different value is refused
 * before any lease is reserved.
 */
export async function recordMeterReading(
  channel: OmniaChannel,
  reading: bigint,
  unitPrice: bigint | undefined,
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
): Promise<UpdateStateResult> {
  if (channel.parties.length < 2) throw new Error('MeterProgram requires payer and payee parties');
  const previousReading = getStateBigInt(channel.latestState, METER_READING_PORT, 0n);
  if (reading < previousReading) throw new Error('Meter reading cannot decrease');
  const agreedPrice = getStateBigInt(channel.latestState, METER_UNIT_PRICE_PORT, 0n);
  if (unitPrice !== undefined && unitPrice !== agreedPrice) {
    throw new Error(
      `Meter unit price ${unitPrice.toString()} does not match the agreed channel price ${agreedPrice.toString()}; `
      + 'change it with an explicit set_price transition',
    );
  }
  const payment = (reading - previousReading) * agreedPrice;
  const payer = channel.parties[0].partyId;
  const payee = channel.parties[1].partyId;
  return applyProgramTransition(
    channel,
    {
      balances: {
        ...channel.balances,
        [payer]: channel.balances[payer] - payment,
        [payee]: channel.balances[payee] + payment,
      },
      transition: { action: 'record_reading', inputs: { reading, unitPrice: agreedPrice } },
    },
    leaseProvider,
    signer,
  );
}
