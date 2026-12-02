import {
  buildChannelOpening,
  createWalletFundingWitnessBuilder,
  type ChannelOpeningPlan,
  type ChannelSigner,
  type FundingProofProvider,
} from '../index';
import { createRelayOmniaOperations } from '../relay-client';
import { scriptAddress } from '../script';
import { atomsToAmount } from '@totemsdk/core';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type { ChannelParticipant } from '../types';

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD = '1122334411223344112233441122334411223344112233441122334411223344';

const alice: ChannelParticipant = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob: ChannelParticipant = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };

const FUNDING_COIN_ID = '0x' + 'cc'.repeat(32);
/** The wallet's own coin script (unrelated to the channel script). */
const FUNDING_COIN_SCRIPT = 'RETURN TRUE';
const FUNDING_COIN_ADDRESS = scriptAddress(FUNDING_COIN_SCRIPT);

/**
 * A real opening plan built from the channel terms. The witness builder
 * re-derives the script, draft and transaction bytes from these fields, so the
 * fixture has to be self-consistent (R2-WIT-2).
 */
async function realPlan(): Promise<ChannelOpeningPlan> {
  const chainProvider = {
    getCoin: async (coinId: string) => (coinId === FUNDING_COIN_ID
      ? {
        coinid: coinId,
        amount: atomsToAmount(20n),
        address: FUNDING_COIN_ADDRESS,
        tokenid: '0x00',
        spent: false,
      }
      : null),
  };
  return buildChannelOpening(
    {
      localParty: alice,
      remoteParty: bob,
      localAmount: 10n,
      remoteAmount: 10n,
      fundingCoinId: FUNDING_COIN_ID,
    },
    chainProvider as never,
  );
}

function fakeLeaseProvider() {
  const reservations: Array<{ id: string; indices: unknown }> = [];
  const commits: string[] = [];
  const commitBindings: string[] = [];
  const burns: string[] = [];

  const provider = {
    async reserveKeyUse() {
      const reservation = {
        reservationId: `res-${reservations.length + 1}`,
        indices: { addressIndex: 0, l1: 1, l2: 2 },
        leaseToken: 'lease-token-1',
      };
      reservations.push({ id: reservation.reservationId, indices: reservation.indices });
      return reservation;
    },
    async commitKeyUse(reservationId: string, txId: string) {
      commits.push(reservationId);
      commitBindings.push(txId);
    },
    async burnReservation(reservationId: string) {
      burns.push(reservationId);
    },
  } as unknown as WotsLeaseProvider;

  return { provider, reservations, commits, commitBindings, burns };
}

function fakeProofs(script: string): FundingProofProvider {
  return {
    async getCoinProof() {
      return new Uint8Array([1, 2, 3]);
    },
    async getFundingScript() {
      return script;
    },
  };
}

describe('wallet funding witness builder', () => {
  test('signs the funding digest, commits the lease and returns witness bytes', async () => {
    const plan = await realPlan();
    const signed: Uint8Array[] = [];
    const signer: ChannelSigner = {
      publicKeyDigest: ALICE_PKD,
      async sign(payload) {
        signed.push(payload);
        return new Uint8Array([9, 9, 9]);
      },
    };
    const lease = fakeLeaseProvider();
    const builder = createWalletFundingWitnessBuilder({
      signer,
      leaseProvider: lease.provider,
      proofs: fakeProofs(FUNDING_COIN_SCRIPT),
    });

    const result = await builder.build({
      plan,
      fundingCoinId: plan.inputCoinId,
      localAmount: 10n,
      remoteAmount: 10n,
    });

    expect(signed).toHaveLength(1);
    expect(Buffer.from(signed[0]).equals(Buffer.from(plan.fundingDigest))).toBe(true);
    expect(lease.commits).toEqual(['res-1']);
    expect(lease.commitBindings[0].toLowerCase())
      .toBe(Buffer.from(plan.fundingDigest).toString('hex'));
    expect(lease.burns).toEqual([]);
    expect(result.fundingWitnessBytes.length).toBeGreaterThan(0);
  });

  test('passes the lease token to the coin-proof provider', async () => {
    const plan = await realPlan();
    const seen: Array<string | undefined> = [];
    const signer: ChannelSigner = {
      publicKeyDigest: ALICE_PKD,
      async sign() {
        return new Uint8Array([9]);
      },
    };
    const lease = fakeLeaseProvider();
    const builder = createWalletFundingWitnessBuilder({
      signer,
      leaseProvider: lease.provider,
      proofs: {
        async getCoinProof(_coinId, leaseToken) {
          seen.push(leaseToken);
          return new Uint8Array([1]);
        },
        async getFundingScript() {
          return FUNDING_COIN_SCRIPT;
        },
      },
    });

    await builder.build({
      plan,
      fundingCoinId: plan.inputCoinId,
      localAmount: 10n,
      remoteAmount: 10n,
    });

    expect(seen).toEqual(['lease-token-1']);
  });

  test('burns the lease when signing fails', async () => {
    const plan = await realPlan();
    const signer: ChannelSigner = {
      publicKeyDigest: ALICE_PKD,
      async sign() {
        throw new Error('signing rejected');
      },
    };
    const lease = fakeLeaseProvider();
    const builder = createWalletFundingWitnessBuilder({
      signer,
      leaseProvider: lease.provider,
      proofs: fakeProofs(FUNDING_COIN_SCRIPT),
    });

    await expect(
      builder.build({
        plan,
        fundingCoinId: plan.inputCoinId,
        localAmount: 10n,
        remoteAmount: 10n,
      }),
    ).rejects.toThrow('signing rejected');

    expect(lease.commits).toEqual([]);
    expect(lease.burns).toEqual(['res-1']);
  });

  test('refuses a plan that pays the funding coin to a third party (R2-WIT-2)', async () => {
    const plan = await realPlan();
    const attacker = '0x' + 'ee'.repeat(32);
    const tampered: ChannelOpeningPlan = {
      ...plan,
      fundingDraft: {
        ...plan.fundingDraft,
        outputs: plan.fundingDraft.outputs.map((output, index) => (
          index === 0 ? { ...output, address: attacker } : output
        )),
      },
    };
    const builder = createWalletFundingWitnessBuilder({
      signer: { publicKeyDigest: ALICE_PKD, sign: async () => new Uint8Array([9]) },
      leaseProvider: fakeLeaseProvider().provider,
      proofs: fakeProofs(FUNDING_COIN_SCRIPT),
    });

    await expect(builder.build({ plan: tampered, fundingCoinId: plan.inputCoinId, localAmount: 10n, remoteAmount: 10n }))
      .rejects.toThrow(/does not spend the wallet funding coin|channel output/);
  });

  test('refuses a plan whose channel script is not derived from its terms (R2-WIT-2)', async () => {
    const plan = await realPlan();
    const otherScript = plan.fundingScript.replace('RETURN TRUE', 'RETURN FALSE');
    const tampered: ChannelOpeningPlan = {
      ...plan,
      fundingScript: `${otherScript}\n;`,
      fundingAddress: scriptAddress(`${otherScript}\n;`),
    };
    const builder = createWalletFundingWitnessBuilder({
      signer: { publicKeyDigest: ALICE_PKD, sign: async () => new Uint8Array([9]) },
      leaseProvider: fakeLeaseProvider().provider,
      proofs: fakeProofs(FUNDING_COIN_SCRIPT),
    });

    await expect(builder.build({ plan: tampered, fundingCoinId: plan.inputCoinId, localAmount: 10n, remoteAmount: 10n }))
      .rejects.toThrow(/does not derive from the channel terms/);
  });

  // R2-SET-7 / OMN-167: the digest check used to be circular (plan.fundingDigest
  // vs the digest of plan.fundingDraft) and was skipped entirely when the plan
  // carried no draft. It now re-derives the draft from the channel terms and
  // refuses to sign without one.
  test('refuses a plan with no funding draft instead of skipping the check (R2-SET-7)', async () => {
    const plan = await realPlan();
    const tampered = { ...plan, fundingDraft: undefined } as unknown as ChannelOpeningPlan;
    const builder = createWalletFundingWitnessBuilder({
      signer: { publicKeyDigest: ALICE_PKD, sign: async () => new Uint8Array([9]) },
      leaseProvider: fakeLeaseProvider().provider,
      proofs: fakeProofs(FUNDING_COIN_SCRIPT),
    });

    await expect(builder.build({ plan: tampered, fundingCoinId: plan.inputCoinId, localAmount: 10n, remoteAmount: 10n }))
      .rejects.toThrow(/no funding draft/);
  });

  test('refuses a plan whose digest does not cover its draft (R2-SET-7)', async () => {
    const plan = await realPlan();
    const tampered: ChannelOpeningPlan = {
      ...plan,
      fundingDigest: new Uint8Array(32).fill(7),
    };
    const builder = createWalletFundingWitnessBuilder({
      signer: { publicKeyDigest: ALICE_PKD, sign: async () => new Uint8Array([9]) },
      leaseProvider: fakeLeaseProvider().provider,
      proofs: fakeProofs(FUNDING_COIN_SCRIPT),
    });

    await expect(builder.build({ plan: tampered, fundingCoinId: plan.inputCoinId, localAmount: 10n, remoteAmount: 10n }))
      .rejects.toThrow(/digest does not match its funding draft/);
  });
});

describe('relay openChannel witness boundary', () => {
  test('rejects a dApp-supplied fundingWitnessHex before building anything', async () => {
    const operations = createRelayOmniaOperations({
      swarm: {} as never,
      channels: new Map(),
      localParticipant: { partyId: 'local', publicKeyDigest: '0xlocal', addressIndex: 0 },
      signer: { publicKeyDigest: '0xlocal', sign: async () => new Uint8Array() },
      leaseProvider: fakeLeaseProvider().provider,
      chainProvider: {} as never,
    });

    await expect(
      operations.openChannel!({
        remotePartyId: 'remote',
        remotePublicKeyDigest: '0xremote',
        localAmount: '10',
        remoteAmount: '10',
        fundingCoinId: '0xcoin',
        fundingWitnessHex: '0xdeadbeef',
      }),
    ).rejects.toThrow(/fundingWitnessHex is not accepted/);
  });
});
