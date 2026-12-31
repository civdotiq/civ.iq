/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Tests for fec-api-service.ts
 *
 * Tests the classifyPACType function and key service methods.
 * External API calls are mocked.
 */

jest.mock('@/lib/logging/simple-logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('@/services/cache', () => ({
  govCache: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  },
}));

// The shared FEC pause flag lives in Redis; keep it in a map here.
const mockRedis = new Map<string, unknown>();
jest.mock('@/lib/cache/redis-client', () => ({
  getRedisCache: () => ({
    get: async (key: string) => mockRedis.get(key) ?? null,
    set: async (key: string, value: unknown) => {
      mockRedis.set(key, value);
      return true;
    },
  }),
}));

jest.mock('@/lib/data/pac-acronyms', () => ({
  PAC_ACRONYMS: {},
}));

process.env.FEC_API_KEY = 'test-key';

import {
  classifyPACType,
  FecCircuitBreaker,
  fecCircuitBreaker,
  FECApiService,
} from '@/lib/fec/fec-api-service';
import { hasTransientFecFailure, trackFecFailures } from '@/lib/fec/fec-failure-scope';
import { _resetForTesting as resetFecPause } from '@/lib/fec/fec-rate-pause';
import { govCache } from '@/services/cache';

function clearFecPause() {
  resetFecPause();
  mockRedis.clear();
}

type FetchMock = jest.Mock<Promise<Response>, [RequestInfo | URL, RequestInit?]>;

function mockFetchResponses(responses: Array<{ ok?: boolean; status?: number; body: unknown }>) {
  const fetchMock = jest.fn() as unknown as FetchMock;
  responses.forEach(r => {
    fetchMock.mockImplementationOnce(async () => {
      const status = r.status ?? (r.ok === false ? 500 : 200);
      return {
        ok: r.ok ?? status < 400,
        status,
        statusText: status < 400 ? 'OK' : 'ERR',
        headers: new Headers(),
        json: async () => r.body,
      } as unknown as Response;
    });
  });
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}

describe('fec-api-service', () => {
  describe('classifyPACType', () => {
    it('classifies Super PACs (Independent Expenditure-Only)', () => {
      expect(classifyPACType('O', 'B')).toBe('superPac');
      expect(classifyPACType('O', '')).toBe('superPac');
    });

    it('classifies Leadership PACs', () => {
      expect(classifyPACType('N', 'D')).toBe('leadership');
      expect(classifyPACType('Q', 'J')).toBe('leadership');
    });

    it('classifies Hybrid PACs', () => {
      expect(classifyPACType('N', 'B')).toBe('hybrid');
    });

    it('classifies Traditional PACs', () => {
      expect(classifyPACType('N', 'U')).toBe('traditional');
      expect(classifyPACType('Q', 'U')).toBe('traditional');
    });

    it('returns null for unrecognized types', () => {
      expect(classifyPACType('X', 'Y')).toBeNull();
      expect(classifyPACType('', '')).toBeNull();
    });

    it('prioritizes Super PAC over other designations', () => {
      // Type 'O' = Super PAC regardless of designation
      expect(classifyPACType('O', 'D')).toBe('superPac');
    });

    it('prioritizes Leadership designation over Traditional type', () => {
      // Designation 'D' = Leadership even if type is traditional
      expect(classifyPACType('N', 'D')).toBe('leadership');
    });
  });

  describe('getAllContributions (last_indexes cursor)', () => {
    // Stub the (expensive) committee resolution so we only exercise the
    // pagination/coverage logic here.
    function withStubbedCommitteeIds(ids: string[]) {
      const spy = jest
        .spyOn(FECApiService.prototype, 'findCandidateCommitteeIds')
        .mockResolvedValue(ids);
      return spy;
    }

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('follows the last_indexes cursor until exhaustion and reports coverage', async () => {
      withStubbedCommitteeIds(['C00001']);
      const makeRow = (i: number) => ({
        contributor_name: `Donor ${i}`,
        contributor_city: 'NYC',
        contributor_state: 'NY',
        contributor_zip: '10001',
        contributor_employer: 'Acme',
        contributor_occupation: 'Engineer',
        contribution_receipt_amount: 100 - i,
        contribution_receipt_date: '2024-01-01',
        committee_name: 'Test',
        candidate_id: 'H0XX00000',
        file_number: 1,
        line_number: '11A',
      });
      mockFetchResponses([
        // Up-front estimatedTotal probe for the single committee
        {
          body: {
            api_version: '1.0',
            pagination: { page: 1, pages: 3, per_page: 1, count: 3 },
            results: [makeRow(0)],
          },
        },
        // Page 1
        {
          body: {
            api_version: '1.0',
            pagination: {
              page: 1,
              pages: 2,
              per_page: 2,
              count: 3,
              last_indexes: { last_index: '2', last_contribution_receipt_amount: '99' },
            },
            results: [makeRow(0), makeRow(1)],
          },
        },
        // Page 2
        {
          body: {
            api_version: '1.0',
            pagination: {
              page: 2,
              pages: 2,
              per_page: 2,
              count: 3,
              last_indexes: null,
            },
            results: [makeRow(2)],
          },
        },
      ]);

      const service = new FECApiService();
      const result = await service.getAllContributions('H0XX00000', 2024, {
        limit: 10,
        perPage: 2,
      });

      expect(result.contributions).toHaveLength(3);
      expect(result.coverage).toEqual({
        fetched: 3,
        estimatedTotal: 3,
        coveragePercent: 100,
        cappedAt: null,
        cursorExhausted: true,
      });

      // Call ordering: [probe, page1, page2]. The page-2 URL must echo the
      // last_indexes values returned on page 1.
      const page2Url = (global.fetch as jest.Mock).mock.calls[2]?.[0] as string;
      expect(page2Url).toContain('last_index=2');
      expect(page2Url).toContain('last_contribution_receipt_amount=99');
    });

    it('computes estimatedTotal across all committees via up-front probes', async () => {
      // Even if the caller-provided limit stops pagination before we touch
      // the second committee, the denominator should still reflect the full
      // universe: 200 (committee A) + 50 (committee B) = 250.
      withStubbedCommitteeIds(['C_A', 'C_B']);
      const row = {
        contributor_name: 'Donor',
        contributor_city: '',
        contributor_state: '',
        contributor_zip: '',
        contributor_employer: '',
        contributor_occupation: '',
        contribution_receipt_amount: 50,
        contribution_receipt_date: '2024-01-01',
        committee_name: '',
        candidate_id: 'H0XX00000',
        file_number: 1,
        line_number: '11A',
      };
      mockFetchResponses([
        // Probe C_A
        { body: { api_version: '1.0', pagination: { count: 200 }, results: [row] } },
        // Probe C_B
        { body: { api_version: '1.0', pagination: { count: 50 }, results: [row] } },
        // Pagination: one page against C_A then cap hits
        {
          body: {
            api_version: '1.0',
            pagination: { count: 200, last_indexes: null },
            results: [row],
          },
        },
      ]);

      const service = new FECApiService();
      const result = await service.getAllContributions('H0XX00000', 2024, {
        limit: 1,
        perPage: 1,
      });

      expect(result.coverage.estimatedTotal).toBe(250);
      expect(result.coverage.fetched).toBe(1);
    });

    it('caps at the caller-provided limit and marks cappedAt', async () => {
      withStubbedCommitteeIds(['C00001']);
      const row = {
        contributor_name: 'Donor',
        contributor_city: '',
        contributor_state: '',
        contributor_zip: '',
        contributor_employer: '',
        contributor_occupation: '',
        contribution_receipt_amount: 50,
        contribution_receipt_date: '2024-01-01',
        committee_name: '',
        candidate_id: 'H0XX00000',
        file_number: 1,
        line_number: '11A',
      };
      mockFetchResponses([
        // Probe call
        {
          body: {
            api_version: '1.0',
            pagination: { count: 100 },
            results: [row],
          },
        },
        // Page 1
        {
          body: {
            api_version: '1.0',
            pagination: {
              page: 1,
              pages: 50,
              per_page: 2,
              count: 100,
              last_indexes: { last_index: '1', last_contribution_receipt_amount: '50' },
            },
            results: [row, row],
          },
        },
        // Page 2
        {
          body: {
            api_version: '1.0',
            pagination: {
              page: 2,
              pages: 50,
              per_page: 2,
              count: 100,
              last_indexes: { last_index: '2', last_contribution_receipt_amount: '50' },
            },
            results: [row, row],
          },
        },
      ]);

      const service = new FECApiService();
      const result = await service.getAllContributions('H0XX00000', 2024, {
        limit: 3,
        perPage: 2,
      });

      expect(result.contributions).toHaveLength(3);
      expect(result.coverage.cappedAt).toBe(3);
      expect(result.coverage.estimatedTotal).toBe(100);
      // 3 of 100 = 3.0% coverage
      expect(result.coverage.coveragePercent).toBeCloseTo(3.0, 1);
    });

    it('returns empty coverage when no committees are found', async () => {
      withStubbedCommitteeIds([]);
      const service = new FECApiService();
      const result = await service.getAllContributions('H0XX00000', 2024, { limit: 100 });
      expect(result.contributions).toHaveLength(0);
      expect(result.coverage.fetched).toBe(0);
      expect(result.coverage.estimatedTotal).toBe(0);
      expect(result.coverage.coveragePercent).toBe(0);
    });
  });

  describe('FecCircuitBreaker', () => {
    // Injectable clock keeps every assertion deterministic — no fake timers.
    function makeClock(start = 0) {
      const clock = { t: start };
      return { now: () => clock.t, advance: (ms: number) => (clock.t += ms), clock };
    }

    const THRESHOLD = 5;
    const COOLDOWN = 30_000;

    it('stays CLOSED and admits requests below the failure threshold', () => {
      const { now } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD - 1; i++) breaker.onFailure(true);
      expect(breaker.getState()).toBe('CLOSED');
      expect(breaker.beforeRequest().allowed).toBe(true);
    });

    it('trips OPEN after N consecutive qualifying failures and then fails fast', () => {
      const { now } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD; i++) breaker.onFailure(true);
      expect(breaker.getState()).toBe('OPEN');
      // Fail fast: no probe admitted while cooldown is unspent.
      expect(breaker.beforeRequest()).toEqual({ allowed: false, probe: false });
    });

    it('does NOT trip on 429 or 4xx (non-qualifying) failures', () => {
      const { now } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD * 4; i++) breaker.onFailure(false); // 429 / 404 / 422
      expect(breaker.getState()).toBe('CLOSED');
      expect(breaker.beforeRequest().allowed).toBe(true);
    });

    it('a success resets the consecutive-failure counter', () => {
      const { now } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      breaker.onFailure(true);
      breaker.onFailure(true);
      breaker.onFailure(true);
      breaker.onSuccess(); // reset
      breaker.onFailure(true);
      breaker.onFailure(true);
      expect(breaker.getState()).toBe('CLOSED'); // only 2 since reset, below threshold
    });

    it('admits a single HALF_OPEN probe once the cooldown elapses', () => {
      const { now, advance } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD; i++) breaker.onFailure(true);
      expect(breaker.beforeRequest().allowed).toBe(false); // still OPEN

      advance(COOLDOWN);
      const probe = breaker.beforeRequest();
      expect(probe).toEqual({ allowed: true, probe: true });
      expect(breaker.getState()).toBe('HALF_OPEN');
      // A second concurrent request is held while the probe is in flight.
      expect(breaker.beforeRequest().allowed).toBe(false);
    });

    it('closes and resets when the HALF_OPEN probe succeeds', () => {
      const { now, advance } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD; i++) breaker.onFailure(true);
      advance(COOLDOWN);
      breaker.beforeRequest(); // -> HALF_OPEN probe
      breaker.onSuccess();
      expect(breaker.getState()).toBe('CLOSED');
      // Counter was reset: a fresh streak must reach the full threshold again.
      for (let i = 0; i < THRESHOLD - 1; i++) breaker.onFailure(true);
      expect(breaker.getState()).toBe('CLOSED');
    });

    it('re-opens when the HALF_OPEN probe fails', () => {
      const { now, advance } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD; i++) breaker.onFailure(true);
      advance(COOLDOWN);
      breaker.beforeRequest(); // -> HALF_OPEN probe
      breaker.onFailure(true); // probe fails
      expect(breaker.getState()).toBe('OPEN');
      expect(breaker.beforeRequest().allowed).toBe(false); // cooldown restarted
    });

    it('closes on a non-qualifying HALF_OPEN outcome (server is alive)', () => {
      const { now, advance } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD; i++) breaker.onFailure(true);
      advance(COOLDOWN);
      breaker.beforeRequest(); // -> HALF_OPEN probe
      breaker.onFailure(false); // e.g. 404 — FEC responded, it is up
      expect(breaker.getState()).toBe('CLOSED');
    });

    it('releaseProbe hands a probe back to OPEN without judging health', () => {
      const { now, advance } = makeClock();
      const breaker = new FecCircuitBreaker(THRESHOLD, COOLDOWN, now);
      for (let i = 0; i < THRESHOLD; i++) breaker.onFailure(true);
      advance(COOLDOWN);
      breaker.beforeRequest(); // -> HALF_OPEN probe
      breaker.releaseProbe();
      expect(breaker.getState()).toBe('OPEN');
      // Cooldown already elapsed, so the next request re-probes immediately.
      expect(breaker.beforeRequest()).toEqual({ allowed: true, probe: true });
    });
  });

  describe('makeRequest circuit-breaker integration (module singleton)', () => {
    afterEach(() => {
      fecCircuitBreaker.reset();
      jest.restoreAllMocks();
    });

    // Trip the shared singleton the same way a real outage would.
    function tripSingleton() {
      for (let i = 0; i < 5; i++) fecCircuitBreaker.onFailure(true);
      expect(fecCircuitBreaker.getState()).toBe('OPEN');
    }

    it('OPEN breaker fails fast without hitting the network and degrades to []', async () => {
      tripSingleton();
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;

      const service = new FECApiService();
      // getIndependentExpenditures swallows FEC errors and returns [].
      const result = await service.getIndependentExpenditures('H0XX00000', 2024);

      expect(result).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('OPEN breaker fails fast for throwing callers too (no fetch)', async () => {
      tripSingleton();
      const fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;

      const service = new FECApiService();
      // getCandidateInfo re-throws; an OPEN breaker throws before any fetch.
      await expect(service.getCandidateInfo('H0XX00000')).rejects.toThrow(/circuit breaker OPEN/i);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('CLOSED breaker is a no-op on the happy path', async () => {
      fecCircuitBreaker.reset();
      const fetchMock = mockFetchResponses([
        {
          body: {
            api_version: '1.0',
            pagination: { page: 1, pages: 1, per_page: 1, count: 1 },
            results: [{ candidate_id: 'H0XX00000', name: 'DOE, JANE' }],
          },
        },
      ]);

      const service = new FECApiService();
      const info = await service.getCandidateInfo('H0XX00000');

      expect(info).toEqual({ candidate_id: 'H0XX00000', name: 'DOE, JANE' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fecCircuitBreaker.getState()).toBe('CLOSED');
    });
  });

  describe('committee lookup under a rate limit', () => {
    afterEach(() => {
      fecCircuitBreaker.reset();
      clearFecPause();
    });

    // Retry-After beyond the 5s backoff cap makes makeRequest fail fast, so
    // each logical call is exactly one fetch.
    function rateLimitedFetch() {
      const fetchMock = jest.fn(
        async () =>
          ({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: new Headers({ 'retry-after': '3000' }),
            json: async () => ({}),
          }) as unknown as Response
      );
      global.fetch = fetchMock as unknown as typeof fetch;
      return fetchMock;
    }

    // Committee IDs are cached on the class, so each test uses its own candidate.
    it('stops at the first 429 instead of walking every fallback', async () => {
      const fetchMock = rateLimitedFetch();
      const ids = await new FECApiService().findCandidateCommitteeIds('H0RL00001', 2026);
      expect(ids).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not remember a rate-limited empty result', async () => {
      const fetchMock = rateLimitedFetch();
      const service = new FECApiService();
      await service.findCandidateCommitteeIds('H0RL00002', 2026);
      clearFecPause();
      await service.findCandidateCommitteeIds('H0RL00002', 2026);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a 429 swallowed into [] is still visible to a failure scope', async () => {
      rateLimitedFetch();
      const { value, transientFailures } = await trackFecFailures(() =>
        new FECApiService().getContributionsByEmployer('H0RL00003', 2026)
      );
      expect(value).toEqual([]);
      expect(transientFailures).toBeGreaterThan(0);
    });

    it('sends nothing more while paused, and still reports the failure', async () => {
      const fetchMock = rateLimitedFetch();
      const service = new FECApiService();
      await expect(service.getFinancialSummary('H0RL00004', 2026)).rejects.toThrow('429');
      const { transientFailures } = await trackFecFailures(async () => {
        await expect(service.getFinancialSummary('H0RL00005', 2026)).rejects.toThrow('paused');
        expect(hasTransientFecFailure()).toBe(true);
      });
      expect(transientFailures).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(govCache.set).not.toHaveBeenCalledWith(
        expect.stringContaining('H0RL00004'),
        expect.anything(),
        expect.anything()
      );
    });
  });

  describe('shared FEC answers', () => {
    const store = new Map<string, unknown>();
    beforeEach(() => {
      store.clear();
      clearFecPause();
      fecCircuitBreaker.reset();
      (govCache.get as jest.Mock).mockImplementation(async (k: string) => store.get(k) ?? null);
      (govCache.set as jest.Mock).mockImplementation(async (k: string, v: unknown) => {
        store.set(k, v);
      });
    });
    afterAll(() => {
      (govCache.get as jest.Mock).mockReset().mockResolvedValue(null);
      (govCache.set as jest.Mock).mockReset().mockResolvedValue(undefined);
    });

    it('asks the FEC once for totals two callers need', async () => {
      const fetchMock = mockFetchResponses([
        { body: { results: [{ cycle: 2026, receipts: 1645962.07 }] } },
      ]);
      const first = await new FECApiService().getFinancialSummary('H0SH00001', 2026);
      const second = await new FECApiService().getFinancialSummary('H0SH00001', 2026);
      expect(second).toEqual(first);
      expect(second?.receipts).toBe(1645962.07);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('serves every list length from one stored employer list', async () => {
      const committee = { committee_id: 'C1', candidate_ids: ['H0SH00002'], cycles: [2026] };
      const rows = [3, 2, 1].map(total => ({ employer: `E${total}`, total, count: 1 }));
      const fetchMock = mockFetchResponses([
        { body: { results: [committee] } },
        { body: { results: rows } },
      ]);
      const service = new FECApiService();
      expect(await service.getContributionsByEmployer('H0SH00002', 2026, 100)).toHaveLength(3);
      expect(await service.getContributionsByEmployer('H0SH00002', 2026, 2)).toEqual([
        { employer: 'E3', total: 3, count: 1 },
        { employer: 'E2', total: 2, count: 1 },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});
