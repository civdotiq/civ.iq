/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Data-integrity regression tests for the district services-health and
 * government-spending routes: unavailable data must be emitted as null,
 * never as a fabricated 0 (2026-07 audit item 1; same class as b2841c90).
 */

import { currentFederalFiscalYear } from '@/lib/helpers/federal-fiscal-year';
import { GET as getServicesHealth } from '@/app/api/districts/[districtId]/services-health/route';
import { GET as getGovernmentSpending } from '@/app/api/districts/[districtId]/government-spending/route';
import { GET as getEconomicProfile } from '@/app/api/districts/[districtId]/economic-profile/route';
import { createMockRequest, mockFetchResponse } from '../utils/test-helpers';

jest.mock('@/services/cache', () => ({
  govCache: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('@/lib/logging/simple-logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('@/lib/server-url', () => ({
  getServerBaseUrl: jest.fn(() => 'http://localhost:3000'),
}));

// Pass-through: the spending service caches via cachedFetch; tests must be
// driven by the fetch mock, never by a warm cache from a prior test.
jest.mock('@/lib/cache', () => ({
  cachedFetch: jest.fn((_key: string, fetchFn: () => Promise<unknown>) => fetchFn()),
}));

jest.mock('@/lib/services/district-bills.service', () => ({
  ...jest.requireActual('@/lib/services/district-bills.service'),
  getDistrictBills: jest.fn(),
}));

jest.mock('@/lib/data-sources/cms-medicaid-enrollment-service', () => ({
  fetchMedicaidEnrollment: jest.fn().mockResolvedValue(null),
}));

jest.mock('@/lib/data-sources/va-veteran-population-service', () => ({
  fetchVeteranPopulation: jest.fn().mockResolvedValue(null),
}));

import { NextResponse } from 'next/server';
import { govCache } from '@/services/cache';
import { getDistrictBills } from '@/lib/services/district-bills.service';
import { fetchMedicaidEnrollment } from '@/lib/data-sources/cms-medicaid-enrollment-service';
import { fetchVeteranPopulation } from '@/lib/data-sources/va-veteran-population-service';

function makeParams(districtId: string): { params: Promise<{ districtId: string }> } {
  return { params: Promise.resolve({ districtId }) };
}

function failAllFetches() {
  global.fetch = jest.fn().mockRejectedValue(new Error('network down'));
}

describe('/api/districts/[districtId]/services-health null integrity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (govCache.get as jest.Mock).mockResolvedValue(null);
  });

  it('emits null (never 0) for every metric when all upstream APIs fail', async () => {
    failAllFetches();

    const response = await getServicesHealth(
      createMockRequest('http://localhost:3000/api/districts/TX-10/services-health'),
      makeParams('TX-10')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    const { education, healthcare, publicHealth } = body.services;

    for (const [field, value] of Object.entries(education)) {
      expect({ field, value }).toEqual({ field, value: null });
    }
    for (const [field, value] of Object.entries(healthcare)) {
      expect({ field, value }).toEqual({ field, value: null });
    }
    // Whole PLACES section is null when unavailable — never empty fabrications
    expect(publicHealth).toBeNull();
  });

  it('uses the latest year of Census federal school revenue (thousands -> dollars) for federalEducationFunding', async () => {
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (String(url).includes('api.census.gov/data/timeseries/govsschfin')) {
        // Long format: one row per aggregate per year; totals in $ thousands
        return mockFetchResponse([
          ['AMOUNT', 'time', 'AGG_DESC', 'state'],
          ['4100000', '2023', 'SS0201', '48'],
          ['5500000', '2024', 'SS0201', '48'],
          ['12000', '2024', 'SS1105', '48'],
          ['5400000', '2024', 'SS1903', '48'],
        ]);
      }
      return Promise.reject(new Error('unreachable'));
    });

    const response = await getServicesHealth(
      createMockRequest('http://localhost:3000/api/districts/TX-10/services-health'),
      makeParams('TX-10')
    );
    const body = await response.json();

    expect(body.services.education.federalEducationFunding).toBe(5500000000);
    // Fields with no honest source stay null even when other fetches succeed
    expect(body.services.education.schoolDistrictPerformance).toBeNull();
    expect(body.services.education.collegeEnrollmentRate).toBeNull();
  });

  it.each(['DC-00', 'DC-AL'])(
    'resolves %s to DC (FIPS 11) instead of rejecting it',
    async districtId => {
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (String(url).includes('api.census.gov/data/timeseries/govsschfin')) {
          return mockFetchResponse([
            ['AMOUNT', 'time', 'AGG_DESC', 'state'],
            ['267152', '2024', 'SS0201', '11'],
          ]);
        }
        return Promise.reject(new Error('unreachable'));
      });

      const response = await getServicesHealth(
        createMockRequest(`http://localhost:3000/api/districts/${districtId}/services-health`),
        makeParams(districtId)
      );
      const body = await response.json();

      expect(response.status).toBe(200);
      expect(body.services.education.federalEducationFunding).toBe(267152000);
      const censusCall = (global.fetch as jest.Mock).mock.calls
        .map(([url]) => String(url))
        .find(url => url.includes('govsschfin'));
      expect(censusCall).toContain('for=state:11');
      // Delegate seat resolves through the DC-98 crosswalk (county 11001)
      const placesCall = (global.fetch as jest.Mock).mock.calls
        .map(([url]) => decodeURIComponent(String(url)))
        .find(url => url.includes('data.cdc.gov') && url.includes('locationid'));
      expect(placesCall).toContain("'11001'");
    }
  );

  it('emits null healthcare and public health when upstream responses are unusable', async () => {
    global.fetch = jest.fn().mockImplementation(() => mockFetchResponse({ result: [] }));

    const response = await getServicesHealth(
      createMockRequest('http://localhost:3000/api/districts/CA-12/services-health'),
      makeParams('CA-12')
    );
    const body = await response.json();

    expect(body.services.healthcare.hospitalQualityRating).toBeNull();
    expect(body.services.publicHealth).toBeNull();
  });

  it('presents CDC PLACES prevalence as per-county percentages, never a synthesized district rate', async () => {
    global.fetch = jest.fn().mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('data.cdc.gov')) {
        // Crude prevalence only — the route must query CrdPrv
        expect(u).toContain('datavaluetypeid=CrdPrv');
        return mockFetchResponse([
          {
            locationid: '48453',
            locationname: 'Travis',
            measureid: 'DIABETES',
            data_value: '9.0',
            low_confidence_limit: '8.5',
            high_confidence_limit: '9.5',
            year: '2023',
          },
          {
            locationid: '48021',
            locationname: 'Bastrop',
            measureid: 'DIABETES',
            data_value: '12.4',
            low_confidence_limit: '11.2',
            high_confidence_limit: '13.6',
            year: '2023',
          },
          {
            locationid: '48453',
            locationname: 'Travis',
            measureid: 'MHLTH',
            data_value: '15.9',
            low_confidence_limit: '15.1',
            high_confidence_limit: '16.7',
            year: '2023',
          },
        ]);
      }
      return Promise.reject(new Error('unreachable'));
    });

    const response = await getServicesHealth(
      createMockRequest('http://localhost:3000/api/districts/TX-10/services-health'),
      makeParams('TX-10')
    );
    const body = await response.json();

    const { publicHealth } = body.services;
    expect(publicHealth).not.toBeNull();
    expect(publicHealth.dataYear).toBe('2023');

    const diabetes = publicHealth.measures.find(
      (m: { measureId: string }) => m.measureId === 'DIABETES'
    );
    expect(diabetes.unit).toBe('%');
    // County values pass through untouched (sorted descending), never summed
    // across counties or relabeled as per-100k rates
    expect(diabetes.counties).toEqual([
      { fips: '48021', name: 'Bastrop', value: 12.4, lowCI: 11.2, highCI: 13.6 },
      { fips: '48453', name: 'Travis', value: 9.0, lowCI: 8.5, highCI: 9.5 },
    ]);

    const mhlth = publicHealth.measures.find((m: { measureId: string }) => m.measureId === 'MHLTH');
    expect(mhlth.counties).toHaveLength(1);
    expect(mhlth.counties[0].value).toBe(15.9);
  });
});

const emptyBillsJoin = { bills: [] };

describe('/api/districts/[districtId]/government-spending null integrity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (govCache.get as jest.Mock).mockResolvedValue(null);
    (getDistrictBills as jest.Mock).mockResolvedValue(emptyBillsJoin);
  });

  it('emits null (never 0) for federal investment when USASpending fails', async () => {
    failAllFetches();

    const response = await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/TX-10/government-spending'),
      makeParams('TX-10')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    const { federalInvestment, representation } = body.government;

    expect(federalInvestment.totalAnnualSpending).toBeNull();
    expect(federalInvestment.contractsAndGrants).toBeNull();
    expect(federalInvestment.spendingPerCapita).toBeNull();
    expect(federalInvestment.population).toBeNull();
    expect(federalInvestment.infrastructureInvestment).toBeNull();
    expect(federalInvestment.majorProjects).toEqual([]);
    expect(representation.appropriationsSecured).toBeNull();
  });

  it('maps district-scoped USASpending data (geography + award counts) into federalInvestment', async () => {
    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('spending_by_geography')) {
        // Must query the district geo layer with a FIPS-based shape code
        expect(String(init?.body)).toContain('"geo_layer":"district"');
        expect(String(init?.body)).toContain('"geo_layer_filters":["4810"]');
        return mockFetchResponse({
          results: [
            {
              shape_code: '4810',
              display_name: 'TX-10',
              aggregated_amount: 3647514226.44,
              population: 775543,
              per_capita: 4703.17,
            },
          ],
        });
      }
      if (u.includes('spending_over_time')) {
        // Contract side (PSC Y+Z), grant side (DOT/EPA-SRF), or the whole district
        const body = String(init?.body);
        const amount = body.includes('psc_codes')
          ? 12000000
          : body.includes('program_numbers')
            ? 3000000
            : 3647514226.44;
        return mockFetchResponse({
          results: [
            {
              aggregated_amount: amount,
              time_period: { fiscal_year: String(currentFederalFiscalYear()) },
            },
          ],
        });
      }
      if (u.includes('spending_by_award_count')) {
        expect(String(init?.body)).toContain('"district_current":"10"');
        return mockFetchResponse({
          results: { contracts: 8268, grants: 1319, loans: 11077, direct_payments: 8133 },
        });
      }
      if (u.includes('spending_by_award')) {
        return mockFetchResponse({
          results: [
            {
              internal_id: 1,
              'Award ID': 'W15QKN19C0032',
              'Recipient Name': 'RDZM, LLC',
              'Award Amount': 48315012,
              'Award Type': 'Definitive Contract',
              'Awarding Agency': 'Department of Defense',
              'Start Date': '2019-01-01',
              Description: 'Cartridge production',
              generated_internal_id: 'CONT_AWD_1',
            },
          ],
        });
      }
      return Promise.reject(new Error('unreachable'));
    });

    const response = await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/TX-10/government-spending'),
      makeParams('TX-10')
    );
    const body = await response.json();

    const { federalInvestment } = body.government;
    expect(federalInvestment.totalAnnualSpending).toBe(3647514226.44);
    expect(federalInvestment.spendingPerCapita).toBe(4703.17);
    expect(federalInvestment.population).toBe(775543);
    // Contracts + grants only — loans and direct payments are not awards we label as such
    expect(federalInvestment.contractsAndGrants).toBe(8268 + 1319);
    expect(federalInvestment.majorProjects[0]).toMatchObject({
      title: 'RDZM, LLC',
      amount: 48315012,
      agency: 'Department of Defense',
      awardId: 'CONT_AWD_1',
    });
    // Infrastructure obligations = PSC Y+Z contract total (12M) + DOT/EPA-SRF
    // grant total (3M), from the documented INFRASTRUCTURE_CODE_SET — a real,
    // labeled figure, not a keyword heuristic.
    expect(federalInvestment.infrastructureInvestment).toBe(12000000 + 3000000);
  });

  it('lists district-relevant bills without fabricating an impactLevel', async () => {
    failAllFetches();
    (getDistrictBills as jest.Mock).mockResolvedValue({
      bills: [
        { type: 'HR', number: '1234', title: 'A Real Bill', latestActionText: 'Referred' },
        { type: 'S', number: '99', title: 'Another Bill', latestActionText: 'Passed Senate' },
      ],
    });

    const response = await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/DC-AL/government-spending'),
      makeParams('DC-AL')
    );
    const body = await response.json();

    // The district, not a bioguide ID, drives the lookup
    expect(getDistrictBills).toHaveBeenCalledWith('DC', 'AL', 10);
    const bills = body.government.representation.billsAffectingDistrict;
    expect(bills).toEqual([
      { billNumber: 'HR 1234', title: 'A Real Bill', status: 'Referred', impactLevel: null },
      { billNumber: 'S 99', title: 'Another Bill', status: 'Passed Senate', impactLevel: null },
    ]);
  });

  it('returns all-null profile (not zeros) for an unrecognized state prefix', async () => {
    failAllFetches();

    const response = await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/ZZ-01/government-spending'),
      makeParams('ZZ-01')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.government.federalInvestment.totalAnnualSpending).toBeNull();
    expect(body.government.representation.appropriationsSecured).toBeNull();
  });
});

describe('/api/districts/[districtId]/government-spending partial failures', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (govCache.get as jest.Mock).mockResolvedValue(null);
    (getDistrictBills as jest.Mock).mockResolvedValue(emptyBillsJoin);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // jest.setup's NextResponse mock drops headers; read what the route passed.
  function cacheControlSent(): string | undefined {
    const calls = (NextResponse.json as jest.Mock).mock.calls;
    const init = calls[calls.length - 1]?.[1] as { headers?: Record<string, string> } | undefined;
    return init?.headers?.['Cache-Control'];
  }

  function mockCompleteUpstreams() {
    (fetchMedicaidEnrollment as jest.Mock).mockResolvedValueOnce({
      totalMedicaidAndChip: 1000,
      reportingPeriod: '2026-05',
      preliminary: false,
    });
    (fetchVeteranPopulation as jest.Mock).mockResolvedValueOnce({ count: 500, fiscalYear: 2025 });
    global.fetch = jest.fn().mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('spending_by_geography')) {
        return mockFetchResponse({
          results: [{ aggregated_amount: 5, per_capita: 1, population: 5 }],
        });
      }
      if (u.includes('spending_over_time')) {
        return mockFetchResponse({
          results: [
            {
              aggregated_amount: 5,
              time_period: { fiscal_year: String(currentFederalFiscalYear()) },
            },
          ],
        });
      }
      if (u.includes('spending_by_award_count')) {
        return mockFetchResponse({ results: { contracts: 1, grants: 1 } });
      }
      if (u.includes('spending_by_award')) {
        return mockFetchResponse({ results: [], page_metadata: { hasNext: false } });
      }
      return mockFetchResponse([]);
    });
  }

  it('caches a complete profile for a day', async () => {
    mockCompleteUpstreams();

    const response = await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/DC-AL/government-spending'),
      makeParams('DC-AL')
    );

    expect(govCache.set).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(cacheControlSent()).toContain('s-maxage=86400');
  });

  it('serves but never caches a profile with a failed source', async () => {
    failAllFetches();

    const response = await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/DC-AL/government-spending'),
      makeParams('DC-AL')
    );

    expect(response.status).toBe(200);
    expect(govCache.set).not.toHaveBeenCalled();
    expect(cacheControlSent()).toBe('public, s-maxage=300');
  });

  it('does not cache when the bills join is incomplete', async () => {
    mockCompleteUpstreams();
    (getDistrictBills as jest.Mock).mockResolvedValue({ bills: [], incomplete: true });

    await getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/DC-AL/government-spending'),
      makeParams('DC-AL')
    );

    expect(govCache.set).not.toHaveBeenCalled();
    expect(cacheControlSent()).toBe('public, s-maxage=300');
  });

  it('keeps spending totals when only the infrastructure sum is slow', async () => {
    jest.useFakeTimers();
    mockCompleteUpstreams();
    const answered = global.fetch as jest.Mock;
    global.fetch = jest.fn().mockImplementation((url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      // Infrastructure pages (PSC / assistance-listing filters) never answer
      if (body.includes('psc_codes') || body.includes('program_numbers')) {
        return new Promise(() => {});
      }
      return answered(url, init);
    });

    const pending = getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/DC-AL/government-spending'),
      makeParams('DC-AL')
    );
    await jest.advanceTimersByTimeAsync(12000);
    const body = await (await pending).json();

    const { federalInvestment } = body.government;
    expect(federalInvestment.totalAnnualSpending).toBe(5);
    expect(federalInvestment.contractsAndGrants).toBe(2);
    expect(federalInvestment.infrastructureInvestment).toBeNull();
    expect(govCache.set).not.toHaveBeenCalled();
    expect(cacheControlSent()).toBe('public, s-maxage=300');
  });

  it('answers within its deadline when USASpending hangs', async () => {
    jest.useFakeTimers();
    mockCompleteUpstreams();
    const answered = jest
      .fn()
      .mockImplementation((url: string) =>
        String(url).includes('usaspending') ? new Promise(() => {}) : mockFetchResponse([])
      );
    global.fetch = answered;

    const pending = getGovernmentSpending(
      createMockRequest('http://localhost:3000/api/districts/DC-AL/government-spending'),
      makeParams('DC-AL')
    );
    await jest.advanceTimersByTimeAsync(12000);
    const response = await pending;
    const body = await response.json();

    expect(body.government.federalInvestment.totalAnnualSpending).toBeNull();
    expect(govCache.set).not.toHaveBeenCalled();
    expect(cacheControlSent()).toBe('public, s-maxage=300');
  });
});

describe('/api/districts/[districtId]/economic-profile null integrity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (govCache.get as jest.Mock).mockResolvedValue(null);
  });

  function expectAllNull(section: Record<string, unknown>) {
    for (const [field, value] of Object.entries(section)) {
      if (field === 'majorIndustries') {
        expect(value).toEqual([]);
      } else {
        expect({ field, value }).toEqual({ field, value: null });
      }
    }
  }

  it('emits null (never 0) for every metric when all upstream APIs fail', async () => {
    failAllFetches();

    const response = await getEconomicProfile(
      createMockRequest('http://localhost:3000/api/districts/TX-10/economic-profile'),
      makeParams('TX-10')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expectAllNull(body.economic.employment);
    expectAllNull(body.economic.infrastructure);
    expectAllNull(body.economic.connectivity);
  });

  it('passes real BLS values through while sourceless metrics stay null', async () => {
    global.fetch = jest.fn().mockImplementation((url: string) => {
      const u = String(url);
      if (u.includes('api.bls.gov')) {
        // LAUS series: unemployment (003) vs labor force participation (006)
        const value = u.endsWith('03') ? '4.2' : '63.1';
        return mockFetchResponse({
          status: 'REQUEST_SUCCEEDED',
          Results: { series: [{ data: [{ value }] }] },
        });
      }
      if (u.includes('data.bls.gov/cew')) {
        const csv = '"area_fips","industry_code","avg_wkly_wage"\n"48000","10","1250"';
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(csv),
          json: () => Promise.reject(new Error('CSV response')),
        } as unknown as Response);
      }
      return Promise.reject(new Error('unreachable'));
    });

    const response = await getEconomicProfile(
      createMockRequest('http://localhost:3000/api/districts/TX-10/economic-profile'),
      makeParams('TX-10')
    );
    const body = await response.json();

    expect(body.economic.employment.unemploymentRate).toBe(4.2);
    expect(body.economic.employment.laborForceParticipation).toBe(63.1);
    expect(body.economic.employment.averageWage).toBe(1250 * 52);
    // Fields with no honest source stay null even when BLS fetches succeed
    expect(body.economic.employment.jobGrowthRate).toBeNull();
    expectAllNull(body.economic.infrastructure);
    expectAllNull(body.economic.connectivity);
  });

  it('returns all-null profile (not zeros) for an invalid district id', async () => {
    failAllFetches();

    const response = await getEconomicProfile(
      createMockRequest('http://localhost:3000/api/districts/ZZ-01/economic-profile'),
      makeParams('ZZ-01')
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expectAllNull(body.economic.employment);
    expect(govCache.set).not.toHaveBeenCalled();
  });
});
