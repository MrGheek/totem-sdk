#!/usr/bin/env python3
"""Temporarily revert each source fix, run its regression test, restore exactly."""
import hashlib
import subprocess
import sys

ROOT = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk'
P = 'packages/omnia/src/'

CASES = [
    dict(
        id='R2-SET-4',
        file=P + 'settlement.ts',
        edits=[('): string | null {\n  let draft: OmniaTxDraft;', '): string | null {\n  return null;\n  let draft: OmniaTxDraft;')],
        test='omnia.test.ts', name='R2-SET-4',
    ),
    dict(
        id='R2-SET-5',
        file=P + 'relay-client.ts',
        edits=[(
            'partyAddresses: canonicalSettlementAddresses(closing.parties),',
            'partyAddresses: Object.fromEntries(closing.parties.map((party) => [party.partyId, party.publicKeyDigest])),',
        )],
        test='relay-operations.test.ts', name='R2-SET-5',
    ),
    dict(
        id='R2-SET-6',
        file=P + 'relay-client.ts',
        edits=[('      channels.set(channelId, pending);', '      channels.set(channelId, markChannelClosed(closing));')],
        test='relay-operations.test.ts', name='never marks the channel closed',
    ),
    dict(
        id='R2-SIGN-3',
        file=P + 'relay-client.ts',
        edits=[(
            """      ...(options.signer ? { signer: options.signer } : {}),
      ...(options.leaseProvider ? { leaseProvider: options.leaseProvider } : {}),
      ...(options.chainProvider ? { chainProvider: options.chainProvider } : {}),
      ...(localSettlementAddress ? { localSettlementAddress } : {}),
      ...options.integration,
""",
            '',
        )],
        test='relay-integration-wiring.test.ts', name='R2-SIGN-3',
    ),
    dict(
        id='R2-SIGN-4',
        file=P + 'channel.ts',
        edits=[(
            """    // R2-SIGN-4 / R2-CH-4 / R2-SPL-6 (OMN-160): the funding coin must *be* this""",
            """    if (false) { // R2-SIGN-4 revert
    // R2-SIGN-4 / R2-CH-4 / R2-SPL-6 (OMN-160): the funding coin must *be* this""",
        ), (
            """    const fundingSequence = coinStateValue(coin, STATE_SEQUENCE_PORT);
    if (fundingSequence !== null && Number(fundingSequence) !== 0) {
      throw new Error(
        `Funding coin ${proposal.fundingCoinId} carries sequence ${fundingSequence}; a funding output must be sequence 0`,
      );
    }
""",
            """    const fundingSequence = coinStateValue(coin, STATE_SEQUENCE_PORT);
    }
""",
        )],
        test='audit-r2-signing.test.ts', name='R2-SIGN-4',
    ),
    dict(
        id='R2-SIGN-5a',
        file=P + 'sign.ts',
        edits=[(
            """  const programVerdict = program.validateTransition?.({""",
            """  const programVerdict = undefined as undefined | { valid: boolean; error?: string }; program.validateTransition?.({""",
        )],
        test='audit-r2-signing.test.ts', name='refuses a transition the active program rejects',
    ),
    dict(
        id='R2-SIGN-5b',
        file=P + 'meter.ts',
        edits=[(
            """  if (unitPrice !== undefined && unitPrice !== agreedPrice) {
    throw new Error(
      `Meter unit price ${unitPrice.toString()} does not match the agreed channel price ${agreedPrice.toString()}; `
      + 'change it with an explicit set_price transition',
    );
  }
""",
            '',
        )],
        test='audit-r2-signing.test.ts', name='caller-supplied price',
    ),
    dict(
        id='R2-SIGN-7',
        file=P + 'integration.ts',
        edits=[(
            """  return withChannelSerialization(config, msg.channelId, () =>
    _handleStateUpdateSerialized(peer, msg, store, config));""",
            """  return _handleStateUpdateSerialized(peer, msg, store, config);""",
        )],
        test='audit-r2-integration.test.ts', name='R2-SIGN-7',
    ),
    dict(
        id='R2-CON-7',
        file=P + 'integration.ts',
        edits=[(
            """  return withChannelSerialization(config, msg.channelId, () =>
    _handleStateUpdateSerialized(peer, msg, store, config));""",
            """  return _handleStateUpdateSerialized(peer, msg, store, config);""",
        )],
        test='audit-r2-integration.test.ts', name='R2-CON-7',
    ),
    dict(
        id='R2-SIGN-8',
        file=P + 'relay-client.ts',
        edits=[(
            """      if (channel.status === 'closing_unilateral' || channel.status === 'disputing') {
        return {
          success: false,
          channelId,
          error:
            'A unilateral close is in progress: advance it with advanceUnilateralClose() until it confirms; '
            + 'it cannot be closed locally',
          errorCode: 'UNILATERAL_CLOSE_IN_PROGRESS',
        };
      }""",
            """      if (channel.status === 'closing_unilateral' || channel.status === 'disputing') {
        channels.set(channelId, markChannelClosed(channel));
        return { success: true, channelId };
      }""",
        )],
        test='relay-operations.test.ts', name='R2-SIGN-8',
    ),
    dict(
        id='R2-CH-3a',
        file=P + 'sign.ts',
        edits=[(
            """  const advance = newSequence - channel.currentSequence;
  if (Number.isFinite(advance) && advance > MAX_SEQUENCE_ADVANCE) {
    throw new SequenceJumpError(channel.currentSequence, newSequence, MAX_SEQUENCE_ADVANCE);
  }
""",
            '',
        )],
        test='audit-r2-signing.test.ts', name='jumps to the capacity ceiling',
    ),
    dict(
        id='R2-CH-3b',
        file=P + 'sign.ts',
        edits=[(
            """    } else if (state.sequence - channel.currentSequence > MAX_SEQUENCE_ADVANCE) {
      // R2-CH-3: the co-signer is the party that pays for a peer-chosen jump.
      errors.push(
        `sequence ${state.sequence} jumps ${state.sequence - channel.currentSequence} ahead of `
        + `${channel.currentSequence}; at most ${MAX_SEQUENCE_ADVANCE} per update`,
      );
    }""",
            '    }',
        )],
        test='audit-r2-signing.test.ts', name='co-signer rejects a jump',
    ),
    dict(
        id='R2-CH-5',
        file=P + 'channel.ts',
        edits=[(
            """    if (error instanceof ChannelFundingPublishedError) throw error;""",
            """    throw error;
    if (error instanceof ChannelFundingPublishedError) throw error;""",
        )],
        test='audit-r2-signing.test.ts', name='post-broadcast failure',
    ),
    dict(
        id='R2-CH-7',
        file=P + 'integration.ts',
        edits=[(
            """  return actual.partyId === proposed.partyId
    && sameHex(actual.publicKeyDigest, proposed.publicKeyDigest)
    && actual.addressIndex === proposed.addressIndex
    && sameHex(actual.settlementAddress, proposed.settlementAddress)
    && sameHex(actual.transportPubkey, proposed.transportPubkey);""",
            '  return actual.partyId === proposed.partyId;',
        )],
        test='audit-r2-integration.test.ts', name='swaps the remote transport identity',
    ),
    dict(
        id='R2-CON-6',
        file=P + 'integration.ts',
        edits=[(
            """  return withChannelSerialization(config, `settlement:${msg.channelId}`, () =>
    _handleSettlementProposalLocked(peer, msg, store, config));""",
            """  return _handleSettlementProposalLocked(peer, msg, store, config);""",
        ), (
            """        // R2-CON-6: claim the sequence before spending a leaf. Two conflicting
        // settlements at one sequence would otherwise both be signed.
        await reserveSettlementSequence(config, seqKey, digest);

""",
            '',
        )],
        test='audit-r2-integration.test.ts', name='refuses to co-sign a second, conflicting settlement',
    ),
    dict(
        id='R2-CON-10',
        file=P + 'integration.ts',
        edits=[(
            """  return withChannelSerialization(config, lockKey, () => _handleChannelProposalLocked(peer, msg, store, config, bindPeer));""",
            """  return _handleChannelProposalLocked(peer, msg, store, config, bindPeer);""",
        )],
        test='audit-r2-integration.test.ts', name='R2-CON-10',
    ),
    dict(
        id='R2-WIT-2a',
        file=P + 'funding-witness.ts',
        edits=[(
            """  const program = resolveChannelProgram({ id: channel.programId, version: channel.programVersion });""",
            """  return; // R2-WIT-2 revert
  const program = resolveChannelProgram({ id: channel.programId, version: channel.programVersion });""",
        )],
        test='funding-witness.test.ts', name='not derived from its terms',
    ),
    dict(
        id='R2-WIT-2b',
        file=P + 'funding-witness.ts',
        edits=[(
            """  const draft = plan.fundingDraft;
  if (!draft) throw new Error('funding plan has no funding draft to sign');""",
            """  const draft = plan.fundingDraft;
  return draft; // R2-WIT-2 revert
  if (!draft) throw new Error('funding plan has no funding draft to sign');""",
        )],
        test='funding-witness.test.ts', name='pays the funding coin to a third party',
    ),
    dict(
        id='R2-WIT-3',
        file=P + 'program.ts',
        edits=[(
            """        return validateTreasurySnapshotRotation(previousState, nextState, 'configure');""",
            """        return { valid: true };""",
        )],
        test='audit-r2-signing.test.ts', name='R2-WIT-3',
    ),
    dict(
        id='R2-WIT-4',
        file=P + 'program.ts',
        edits=[(
            """    buildEltooScript(parties, options.contestDelayBlocks, options)""",
            """    buildEltooScript(parties, undefined, options)""",
        ), (
            """    const base = buildEltooScript(parties, options?.contestDelayBlocks, { domainId: options?.domainId }).replace(""",
            """    const base = buildEltooScript(parties, undefined, { domainId: options?.domainId }).replace(""",
        )],
        test='audit-r2-signing.test.ts', name='R2-WIT-4',
    ),
]


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:12]


failures = []
for case in CASES:
    path = ROOT + '/' + case['file']
    original = open(path, 'rb').read()
    before = sha(original)
    text = original.decode()
    ok = True
    for old, new in case['edits']:
        if old not in text:
            print(f"SETUP-FAIL {case['id']}: anchor not found")
            ok = False
            break
        text = text.replace(old, new, 1)
    if not ok:
        failures.append(case['id'] + ' (anchor)')
        continue
    open(path, 'wb').write(text.encode())
    try:
        proc = subprocess.run(
            ['npx', 'jest', '--config', 'tests/jest/omnia.cjs', case['test'], '-t', case['name']],
            cwd=ROOT, capture_output=True, text=True,
        )
        out = proc.stdout + proc.stderr
        red = proc.returncode != 0 and '●' in out
        compile_error = 'Test suite failed to run' in out
        status = 'RED' if red and not compile_error else ('COMPILE-ERR' if compile_error else 'GREEN?!')
        if status != 'RED':
            failures.append(case['id'])
        print(f"{case['id']}: {status}")
    finally:
        open(path, 'wb').write(original)
        after = sha(open(path, 'rb').read())
        if after != before:
            print(f"  !! RESTORE MISMATCH {case['id']}: {before} -> {after}")
            failures.append(case['id'] + ' (restore)')

print('FAILURES:', failures if failures else 'none')
sys.exit(1 if failures else 0)
