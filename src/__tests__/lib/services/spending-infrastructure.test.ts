/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

jest.mock('@/lib/logging/simple-logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

// Pass-through cache so we exercise the real fetch logic.
jest.mock('@/lib/cache', () => ({
  cachedFetch: jest.fn((_key: string, fn: () => Promise<unknown>) => fn()),
}));

jest.mock('@/lib/helpers/federal-fiscal-year', () => ({
  currentFederalFiscalYear: () => 2026,
  currentFederalFiscalYearWindow: () => ({ startDate: '2025-10-01', endDate: '2026-09-30' }),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

import {
  getDistrictInfrastructureSpending,
  INFRASTRUCTURE_CODE_SET,
} from '@/lib/services/spending.service';

/** One spending_over_time answer: USASpending's own total for the fiscal year. */
function yearTotal(amount: number) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      results: [{ aggregated_amount: amount, time_period: { fiscal_year: '2026' } }],
    }),
  };
}
const serverError = { ok: false, status: 500, json: async () => ({}) };

/**
 * The contract query carries psc_codes, the grant query carries
 * program_numbers. Route by body so the two concurrent requests consume their
 * own queued answers.
 */
function route(contract: unknown[], grant: unknown[]) {
  const cQ = [...contract];
  const gQ = [...grant];
  mockFetch.mockImplementation((url: string, init?: { body?: string }) => {
    expect(url).toContain('spending_over_time');
    const body = String(init?.body ?? '');
    if (body.includes('psc_codes')) return Promise.resolve(cQ.shift());
    if (body.includes('program_numbers')) return Promise.resolve(gQ.shift());
    throw new Error(`unexpected request body: ${body}`);
  });
}

describe('getDistrictInfrastructureSpending', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sums PSC contract obligations and CFDA grant obligations', async () => {
    route([yearTotal(1_000_000)], [yearTotal(1_000_000)]);

    const result = await getDistrictInfrastructureSpending('TX', '10');
    expect(result?.contractObligations).toBe(1_000_000);
    expect(result?.grantObligations).toBe(1_000_000);
    expect(result?.total).toBe(2_000_000);
    expect(result?.codeSetLabel).toBe(INFRASTRUCTURE_CODE_SET.label);
    expect(result?.reason).toBeUndefined();
  });

  it('sends the PSC Y+Z tiered filter and CFDA program_numbers with correct award types', async () => {
    route([yearTotal(5)], [yearTotal(5)]);
    await getDistrictInfrastructureSpending('TX', '10');

    const bodies = (mockFetch.mock.calls as Array<[string, { body: string }]>).map(c =>
      JSON.parse(c[1].body)
    );
    const contract = bodies.find(b => b.filters.psc_codes)!;
    const grant = bodies.find(b => b.filters.program_numbers)!;
    expect(contract.filters.psc_codes).toEqual({
      require: [
        ['Service', 'Y'],
        ['Service', 'Z'],
      ],
    });
    expect(contract.filters.award_type_codes).toEqual(['A', 'B', 'C', 'D']);
    expect(grant.filters.program_numbers).toEqual([...INFRASTRUCTURE_CODE_SET.grantCfda]);
    expect(grant.filters.award_type_codes).toEqual(['02', '03', '04', '05', 'F001', 'F002']);
  });

  it('retries once after a 5xx', async () => {
    route([serverError, yearTotal(300)], [yearTotal(5)]);

    const result = await getDistrictInfrastructureSpending('TX', '10');
    expect(result?.contractObligations).toBe(300);
    expect(result?.total).toBe(305);
  });

  it('returns null (not 0) when the contract query fails twice', async () => {
    route([serverError, serverError], [yearTotal(500)]);
    expect(await getDistrictInfrastructureSpending('TX', '10')).toBeNull();
  });

  it('returns null when the grant query fails (incomplete sum)', async () => {
    route([yearTotal(100)], [serverError, serverError]);
    expect(await getDistrictInfrastructureSpending('TX', '10')).toBeNull();
  });

  it('nets cancelled grants against contracts', async () => {
    route([yearTotal(1000)], [yearTotal(-400)]);
    expect((await getDistrictInfrastructureSpending('TX', '10'))?.total).toBe(600);
  });

  it('returns total null + reason when queried but nothing matches', async () => {
    route([yearTotal(0)], [yearTotal(0)]);
    const result = await getDistrictInfrastructureSpending('TX', '10');
    expect(result).not.toBeNull();
    expect(result?.total).toBeNull();
    expect(result?.reason).toMatch(/no matching/i);
  });
});
