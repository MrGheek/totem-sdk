/**
 * QVAC model-asset authenticity guard.
 *
 * A governed download must not proceed without a trusted expected reference;
 * the check happens before any bytes are fetched or stored.
 */

import { downloadQvacModelAsset } from '../artifacts.js';

describe('downloadQvacModelAsset — authenticity guard', () => {
  it('refuses an unauthenticated download when requireAuthenticity is set', async () => {
    const downloadAsset = jest.fn();
    await expect(
      downloadQvacModelAsset({
        models: { downloadAsset } as never,
        request: {} as never,
        readBytes: async () => new Uint8Array(),
        store: {} as never,
        namespace: 'qvac-models',
        requireAuthenticity: true,
      }),
    ).rejects.toThrow(/expectedRef/);
    expect(downloadAsset).not.toHaveBeenCalled();
  });
});
