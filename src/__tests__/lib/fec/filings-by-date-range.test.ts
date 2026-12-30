/** "Nothing filed" and "the FEC did not answer" must not look the same. */
import { getRedisCache } from '@/lib/cache/redis-client';
import { _resetForTesting as resetFecPause } from '@/lib/fec/fec-rate-pause';
import { fecApiService } from '@/lib/fec/fec-api-service';

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});
const list = (id: string) => fecApiService.getFilingsByDateRange(id, '2026-12-28', '2027-01-03');
const answer = (status: number, body: unknown) =>
  jest.fn(async () => ({
    ok: status < 400,
    status,
    headers: new Headers({ 'retry-after': '3400' }),
    json: async () => body,
    text: async () => '',
  })) as unknown as jest.MockedFunction<typeof fetch>;

// A refusal pauses all FEC calls; lift it so the next test can ask.
afterEach(async () => {
  resetFecPause();
  await getRedisCache().delete('fec:rate-limited');
});

it('throws when the FEC refuses the request', async () => {
  global.fetch = answer(429, {});
  await expect(list('H0XX00001')).rejects.toThrow();
});

it('gives an empty list when nothing was filed, and asks only once', async () => {
  const calls = answer(200, { results: [] });
  global.fetch = calls;
  await expect(list('H0XX00002')).resolves.toEqual([]);
  await expect(list('H0XX00002')).resolves.toEqual([]);
  expect(calls).toHaveBeenCalledTimes(1);
});
