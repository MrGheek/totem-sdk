/**
 * R2-LSP-7 follow-up: `computeOpenFees` must never throw on a manifest rate.
 *
 * `validateManifest` rejects a fractional rate, so this is only reachable for a
 * manifest that bypassed validation — but a fee computation that throws out of
 * admission/ranking is exactly the failure R2-LSP-7 was about.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeOpenFees, type OmniaLspManifest } from '../index';

const VECTORS = join(__dirname, '../../../../../packages/omnia-lsp/test-vectors');

function manifest(): OmniaLspManifest {
  return JSON.parse(readFileSync(join(VECTORS, 'manifest.valid.json'), 'utf8')) as OmniaLspManifest;
}

const input = { localAmount: '100', remoteAmount: '100', direction: 'both' as const };

describe('R2-LSP-7 follow-up: computeOpenFees refuses malformed manifest rates', () => {
  it('returns a structured refusal for a fractional openBps instead of throwing', () => {
    const m = manifest();
    (m.fees as { openBps?: number }).openBps = 0.5;
    delete (m.fees as { openFlat?: string }).openFlat;

    let result: ReturnType<typeof computeOpenFees>;
    expect(() => { result = computeOpenFees(m, input); }).not.toThrow();
    expect(result!).toMatchObject({ ok: false });
    expect(String((result! as { error: string }).error)).toMatch(/non-negative integer/);
  });

  it('returns a structured refusal for a fractional leaseBps', () => {
    const m = manifest();
    (m.fees as { leaseBps?: number }).leaseBps = 1.5;

    let result: ReturnType<typeof computeOpenFees>;
    expect(() => { result = computeOpenFees(m, { ...input, lease: true }); }).not.toThrow();
    expect(result!).toMatchObject({ ok: false });
  });

  it('still prices a valid schedule', () => {
    const m = manifest();
    (m.fees as { openBps?: number }).openBps = 10;
    delete (m.fees as { openFlat?: string }).openFlat;

    const result = computeOpenFees(m, input);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.schedule.totalFeeUnits).toBeGreaterThan(0n);
  });
});
