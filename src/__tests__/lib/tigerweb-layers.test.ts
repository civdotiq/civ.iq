import { resolveTigerwebLayer, sittingCongressionalLayer } from '@/lib/tigerweb-layers';

describe('resolveTigerwebLayer', () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('finds the sitting 119th Congress layer by name, not layer 0', async () => {
    // The live MapServer since Sept 2026: layer 0 is the 120th Congress.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        layers: [
          { id: 0, name: '120th Congressional Districts' },
          { id: 4, name: '119th Congressional Districts' },
          { id: 8, name: '119th Congressional Districts' },
        ],
      }),
    }) as unknown as typeof fetch;
    const { name, fallback } = sittingCongressionalLayer(new Date('2026-12-28T00:00:00Z'));
    expect(name).toBe('119th Congressional Districts');
    await expect(resolveTigerwebLayer(name, fallback)).resolves.toBe(4);
  });

  it('switches lines and district column together when the 120th convenes', () => {
    expect(sittingCongressionalLayer(new Date('2027-01-03T16:59:59Z'))).toMatchObject({
      name: '119th Congressional Districts',
      field: 'CD119',
    });
    expect(sittingCongressionalLayer(new Date('2027-01-03T17:00:00Z'))).toMatchObject({
      name: '120th Congressional Districts',
      field: 'CD120',
    });
  });
});
