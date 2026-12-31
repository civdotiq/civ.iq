/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * The district total must be USASpending's full total or nothing. On
 * 2026-12-30 a slow answer made NY-14 show the sum of its ten largest awards
 * ($16.8M) in place of its total ($59.6M).
 */

jest.mock('@/lib/logging/simple-logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const shouldCache: boolean[] = [];
jest.mock('@/lib/cache', () => ({
  cachedFetch: jest.fn(
    async (
      _key: string,
      fn: () => Promise<unknown>,
      _ttl: number,
      keep: (data: unknown) => boolean = () => true
    ) => {
      const data = await fn();
      shouldCache.push(keep(data));
      return data;
    }
  ),
}));

jest.mock('@/lib/helpers/federal-fiscal-year', () => ({
  currentFederalFiscalYear: () => 2027,
  currentFederalFiscalYearWindow: () => ({ startDate: '2026-10-01', endDate: '2027-09-30' }),
}));

import { getDistrictSpending } from '@/lib/services/spending.service';

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

// NY-14 as USASpending answered on 2026-12-30.
const GEOGRAPHY = {
  results: [{ aggregated_amount: 59584330.15, population: 696136, per_capita: 85.59 }],
};
const OVER_TIME = {
  results: [
    {
      aggregated_amount: 59584330.15,
      time_period: { fiscal_year: '2027' },
      Contract_Obligations: 572788.62,
      Grant_Obligations: 16570792.41,
      Direct_Obligations: 42424232.14,
      Loan_Obligations: 16516.98,
      Idv_Obligations: 0,
      Other_Obligations: 0,
    },
  ],
};
const AWARDS = { results: [{ 'Award ID': 'X', 'Award Amount': 16855508 }] };

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;
const bodies: Array<{ filters?: { award_type_codes?: string[] } }> = [];

function answer(down: string[]) {
  bodies.length = 0;
  shouldCache.length = 0;
  mockFetch.mockImplementation((url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    if (down.some(d => url.includes(d))) return Promise.reject(new Error('timeout'));
    if (url.includes('spending_by_geography')) return Promise.resolve(json(GEOGRAPHY));
    if (url.includes('spending_over_time')) return Promise.resolve(json(OVER_TIME));
    return Promise.resolve(json(AWARDS));
  });
}

describe('getDistrictSpending', () => {
  it('reports the full total and its split, and caches it', async () => {
    answer([]);
    const result = await getDistrictSpending('NY', '14');
    expect(result.aggregate).toEqual({ total: 59584330.15, perCapita: 85.59, population: 696136 });
    expect(result.obligations).toMatchObject({
      contracts: 572788.62,
      grants: 16570792.41,
      directPayments: 42424232.14,
    });
    expect(shouldCache).toEqual([true]);
  });

  it('keeps the full total when the slow geography answer times out, without caching the gap', async () => {
    answer(['spending_by_geography']);
    const result = await getDistrictSpending('NY', '14');
    expect(result.aggregate).toEqual({ total: 59584330.15, perCapita: null, population: null });
    expect(shouldCache).toEqual([false]);
  });

  it('reports no total, never the top awards, when both totals fail', async () => {
    answer(['spending_by_geography', 'spending_over_time']);
    const result = await getDistrictSpending('NY', '14');
    expect(result.contracts).toHaveLength(1);
    expect(result.aggregate).toBeNull();
    expect(result.obligations).toBeNull();
    expect(shouldCache).toEqual([false]);
  });

  it('asks for grants under the codes used before and since fiscal year 2027', async () => {
    answer([]);
    await getDistrictSpending('NY', '14');
    const groups = bodies.map(b => b.filters?.award_type_codes).filter(Boolean);
    expect(groups).toContainEqual(['02', '03', '04', '05', 'F001', 'F002']);
  });
});
