/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * District Spending Service
 *
 * Shared service for fetching federal spending data from USASpending.gov.
 * Used by both the spending API route and the spending narrative API
 * (eliminates self-referencing HTTP fetches).
 */

import { cachedFetch } from '@/lib/cache';
import {
  currentFederalFiscalYear,
  currentFederalFiscalYearWindow,
} from '@/lib/helpers/federal-fiscal-year';
import logger from '@/lib/logging/simple-logger';
import type {
  FederalAward,
  USASpendingAwardResponse,
  USASpendingAwardResult,
} from '@/types/spending';
import { censusCongressionalDistrictCode, STATE_FIPS_TO_CODE } from '@/lib/data/us-states';
import { CONTRACT_AWARD_CODES, GRANT_AWARD_CODES } from '@/lib/data/usaspending-award-codes';

const USASPENDING_API = 'https://api.usaspending.gov/api/v2';

// USASpending answers repeat queries in ~0.5s but can hang 40s+ on a cold
// one. Bound each call so a caller's function budget survives; the next
// request usually lands on USASpending's warm cache.
const USASPENDING_TIMEOUT_MS = 8000;

// The spending_by_geography endpoint identifies districts by FIPS-based
// shape codes (e.g. TX-10 = "4810"), not by state postal codes.
// All 50 states + DC + territories, from the shared table (a local copy
// omitted DC, which made every DC lookup through it fail).
const STATE_FIPS: Record<string, string> = Object.fromEntries(
  Object.entries(STATE_FIPS_TO_CODE).map(([fips, code]) => [code, fips])
);

/**
 * Parse district ID (e.g., "MI-05", "CA-5", "AK-AL") into state and district number.
 * Returns null for invalid formats.
 */
export function parseDistrictId(districtId: string): { state: string; district: string } | null {
  const match = districtId.match(/^([A-Z]{2})-(\d{1,2}|AL|00)$/i);
  if (!match) return null;
  const state = match[1]?.toUpperCase() ?? '';
  return { state, district: censusCongressionalDistrictCode(state, match[2] ?? '') };
}

function transformAward(award: USASpendingAwardResult, type: 'contract' | 'grant'): FederalAward {
  return {
    id: award['Award ID'],
    internalId: award.internal_id,
    recipientName: award['Recipient Name'],
    amount: award['Award Amount'],
    type,
    typeDescription: award['Award Type'],
    agency: award['Awarding Agency'],
    agencySlug: award.agency_slug,
    startDate: award['Start Date'],
    description: award.Description || 'No description available',
    url: `https://www.usaspending.gov/award/${award.generated_internal_id}`,
    generatedId: award.generated_internal_id,
  };
}

async function fetchDistrictAwards(
  state: string,
  district: string,
  awardCodes: string[],
  limit: number = 10
): Promise<FederalAward[] | null> {
  const { startDate, endDate } = currentFederalFiscalYearWindow();

  try {
    const response = await fetch(`${USASPENDING_API}/search/spending_by_award/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
      },
      body: JSON.stringify({
        subawards: false,
        limit,
        fields: [
          'Award ID',
          'Recipient Name',
          'Award Amount',
          'Award Type',
          'Awarding Agency',
          'Start Date',
          'Description',
        ],
        sort: 'Award Amount',
        order: 'desc',
        filters: {
          place_of_performance_locations: [{ country: 'USA', state, district_current: district }],
          time_period: [{ start_date: startDate, end_date: endDate }],
          award_type_codes: awardCodes,
        },
      }),
      signal: AbortSignal.timeout(USASPENDING_TIMEOUT_MS),
    });

    if (!response.ok) {
      logger.error('USAspending API error', new Error(`HTTP ${response.status}`));
      return null;
    }

    const data: USASpendingAwardResponse = await response.json();
    const type = awardCodes === CONTRACT_AWARD_CODES ? 'contract' : 'grant';
    return data.results.map(award => transformAward(award, type));
  } catch (error) {
    logger.error('Error fetching district awards', error as Error);
    return null;
  }
}

/** Obligations in a district this fiscal year to date, by kind of award. */
export interface DistrictObligations {
  total: number;
  contracts: number;
  grants: number;
  directPayments: number;
  loans: number;
  other: number;
}

/**
 * Exact obligations for a district, current fiscal year to date. USASpending
 * does the adding up, so there is no paging, no cap and no partial sum. This is
 * NOT the sum of 'Award Amount' over awards: that field is an award's whole
 * value across all its years, which showed $20.7B of contracts in a district
 * that received $481M in total. null = unavailable.
 */
async function fetchDistrictObligations(
  state: string,
  district: string,
  extraFilters: Record<string, unknown> = {}
): Promise<DistrictObligations | null> {
  const { startDate, endDate } = currentFederalFiscalYearWindow();

  const fetchOnce = () =>
    fetch(`${USASPENDING_API}/search/spending_over_time/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
      },
      body: JSON.stringify({
        group: 'fiscal_year',
        filters: {
          place_of_performance_locations: [{ country: 'USA', state, district_current: district }],
          time_period: [{ start_date: startDate, end_date: endDate }],
          ...extraFilters,
        },
      }),
      signal: AbortSignal.timeout(USASPENDING_TIMEOUT_MS),
    });

  try {
    // Cold queries can time out or 5xx, then succeed on a second ask.
    let response = await fetchOnce().catch(() => null);
    if (!response || response.status >= 500) response = await fetchOnce();
    if (!response.ok) {
      logger.warn('USASpending obligations request failed', {
        state,
        district,
        status: response.status,
      });
      return null;
    }

    const data = await response.json();
    const fiscalYear = String(currentFederalFiscalYear());
    const row = (data.results ?? []).find(
      (r: { time_period?: { fiscal_year?: string } }) =>
        String(r.time_period?.fiscal_year) === fiscalYear
    );
    if (typeof row?.aggregated_amount !== 'number') return null;

    const amount = (key: string): number => (typeof row[key] === 'number' ? row[key] : 0);
    return {
      total: row.aggregated_amount,
      contracts: amount('Contract_Obligations') + amount('Idv_Obligations'),
      grants: amount('Grant_Obligations'),
      directPayments: amount('Direct_Obligations'),
      loans: amount('Loan_Obligations'),
      other: amount('Other_Obligations'),
    };
  } catch (error) {
    logger.error('Error fetching district obligations', error as Error, { state, district });
    return null;
  }
}

async function fetchDistrictAggregate(
  state: string,
  district: string
): Promise<{ total: number; perCapita: number | null; population: number | null } | null> {
  const { startDate, endDate } = currentFederalFiscalYearWindow();

  const stateFips = STATE_FIPS[state];
  if (!stateFips) {
    logger.warn('No FIPS code for state in district aggregate lookup', { state });
    return null;
  }

  try {
    const response = await fetch(`${USASPENDING_API}/search/spending_by_geography/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
      },
      body: JSON.stringify({
        scope: 'place_of_performance',
        geo_layer: 'district',
        geo_layer_filters: [`${stateFips}${district}`],
        filters: {
          time_period: [{ start_date: startDate, end_date: endDate }],
        },
      }),
      signal: AbortSignal.timeout(USASPENDING_TIMEOUT_MS),
    });

    if (!response.ok) return null;

    const data = await response.json();
    const result = data.results?.[0];
    // No aggregated amount = data unavailable, not $0 (null-honesty)
    if (!result || typeof result.aggregated_amount !== 'number') return null;

    return {
      total: result.aggregated_amount,
      perCapita: result.per_capita ?? null,
      population: result.population ?? null,
    };
  } catch (error) {
    logger.error('Error fetching district aggregate', error as Error);
    return null;
  }
}

/**
 * Documented, auditable code set defining "infrastructure" for the district
 * infrastructure obligation figure. Kept as a named constant so the definition
 * is transparent and one-line-editable — never a fuzzy keyword match.
 *
 * Contract dimension: PSC (Product/Service Code) families Y and Z. NAICS and PSC
 * describe the SAME procurement universe (every contract carries both), so we
 * pick ONE — PSC, because it describes what the money bought/built:
 *   Y = Construction of Structures and Facilities
 *   Z = Maintenance, Repair, and Alteration of Real Property
 * Grant dimension (disjoint from contracts): DOT + EPA State Revolving Fund
 * assistance listings. Energy (81.xxx) is intentionally excluded from v1 — most
 * 81.xxx listings are R&D, not built infrastructure.
 */
export const INFRASTRUCTURE_CODE_SET = {
  pscFamilies: ['Y', 'Z'] as const,
  grantCfda: ['20.106', '20.205', '20.500', '20.507', '66.458', '66.468'] as const,
  label:
    'Federal construction & infrastructure obligations — procurement for construction and ' +
    'real-property work (PSC Y & Z) plus DOT/EPA-SRF infrastructure grants ' +
    '(assistance listings 20.106/20.205/20.500/20.507, 66.458, 66.468). Place of performance ' +
    'in this district, current fiscal year to date. Source: USASpending.gov.',
};

/** Contract-side infrastructure obligations: PSC Y+Z procurement. */
async function fetchInfrastructureContractObligations(
  state: string,
  district: string
): Promise<number | null> {
  const obligations = await fetchDistrictObligations(state, district, {
    award_type_codes: CONTRACT_AWARD_CODES,
    psc_codes: { require: INFRASTRUCTURE_CODE_SET.pscFamilies.map(f => ['Service', f]) },
  });
  return obligations?.total ?? null;
}

/** Grant-side infrastructure obligations: DOT + EPA-SRF assistance listings. */
async function fetchInfrastructureGrantObligations(
  state: string,
  district: string
): Promise<number | null> {
  const obligations = await fetchDistrictObligations(state, district, {
    award_type_codes: GRANT_AWARD_CODES,
    program_numbers: [...INFRASTRUCTURE_CODE_SET.grantCfda],
  });
  return obligations?.total ?? null;
}

/** District infrastructure obligations, split by dimension. */
export interface DistrictInfrastructureSpending {
  /** contract + grant obligations; null when queried but none found (see reason). */
  total: number | null;
  contractObligations: number | null; // PSC Y+Z
  grantObligations: number | null; // DOT/EPA-SRF assistance listings
  codeSetLabel: string;
  reason?: string; // present when total is null
}

/**
 * Federal construction & infrastructure obligations for a district, current FY
 * to date, from the documented INFRASTRUCTURE_CODE_SET. Returns null (not
 * cached, retried) when a code family fails; returns an object with total null +
 * reason when the query succeeds but finds nothing. Cached 6h on success.
 */
export async function getDistrictInfrastructureSpending(
  state: string,
  district: string
): Promise<DistrictInfrastructureSpending | null> {
  // v2: v1 summed whole-award values and missed grants under the FY2027 codes
  const cacheKey = `spending-district-infra-v2-${state}-${district}`;

  return cachedFetch(
    cacheKey,
    async () => {
      const [contractObligations, grantObligations] = await Promise.all([
        fetchInfrastructureContractObligations(state, district),
        fetchInfrastructureGrantObligations(state, district),
      ]);

      // Either family failing means the combined total would be incomplete —
      // return null (unavailable, retried) rather than a misleading partial sum.
      if (contractObligations === null || grantObligations === null) return null;

      const sum = contractObligations + grantObligations;
      const base = {
        contractObligations,
        grantObligations,
        codeSetLabel: INFRASTRUCTURE_CODE_SET.label,
      };
      if (sum <= 0) {
        return {
          ...base,
          total: null,
          reason:
            'Queried USASpending; no matching construction or infrastructure obligations (net of cancellations) for the current fiscal year to date',
        };
      }
      return { ...base, total: sum };
    },
    6 * 60 * 60
  );
}

/**
 * Statewide federal spending total for the current fiscal year
 * (place-of-performance, all award types). Powers the senator variant of
 * the Record Card's "Their office, your money" section. Null-honesty:
 * no aggregated amount = unavailable, never $0.
 */
export async function getStateSpendingTotal(
  state: string
): Promise<{ total: number; perCapita: number | null } | null> {
  // Unlike the district layer (FIPS+district shape codes), the state
  // geo_layer filters by postal code — FIPS returns empty results.
  if (!/^[A-Z]{2}$/.test(state)) {
    logger.warn('Invalid state code in state aggregate lookup', { state });
    return null;
  }

  return cachedFetch(
    `spending-state-total-${state}`,
    async () => {
      const { startDate, endDate } = currentFederalFiscalYearWindow();

      const response = await fetch(`${USASPENDING_API}/search/spending_by_geography/`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
        },
        body: JSON.stringify({
          scope: 'place_of_performance',
          geo_layer: 'state',
          geo_layer_filters: [state],
          filters: {
            time_period: [{ start_date: startDate, end_date: endDate }],
          },
        }),
      });

      if (!response.ok) return null;

      const data = await response.json();
      const result = data.results?.[0];
      if (!result || typeof result.aggregated_amount !== 'number') return null;

      return {
        total: result.aggregated_amount,
        perCapita: result.per_capita ?? null,
      };
    },
    6 * 60 * 60
  );
}

/** Award counts for a district in the current fiscal year, by award family */
export interface DistrictAwardCounts {
  contracts: number;
  grants: number;
}

async function fetchDistrictAwardCounts(
  state: string,
  district: string
): Promise<DistrictAwardCounts | null> {
  const { startDate, endDate } = currentFederalFiscalYearWindow();

  try {
    const response = await fetch(`${USASPENDING_API}/search/spending_by_award_count/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
      },
      body: JSON.stringify({
        filters: {
          place_of_performance_locations: [{ country: 'USA', state, district_current: district }],
          time_period: [{ start_date: startDate, end_date: endDate }],
        },
      }),
      signal: AbortSignal.timeout(USASPENDING_TIMEOUT_MS),
    });

    if (!response.ok) return null;

    const data = await response.json();
    const results = data.results;
    if (typeof results?.contracts !== 'number' || typeof results?.grants !== 'number') {
      return null;
    }

    return { contracts: results.contracts, grants: results.grants };
  } catch (error) {
    logger.error('Error fetching district award counts', error as Error);
    return null;
  }
}

/**
 * Count of contracts and grants awarded in a congressional district in the
 * current fiscal year. null = data unavailable (never fabricated).
 * Cached separately from getDistrictSpending so existing cache entries keep
 * their shape; failed fetches (null) are not served from cache.
 */
export async function getDistrictAwardCounts(
  state: string,
  district: string
): Promise<DistrictAwardCounts | null> {
  const cacheKey = `spending-district-counts-${state}-${district}`;

  return cachedFetch(cacheKey, () => fetchDistrictAwardCounts(state, district), 6 * 60 * 60);
}

/** Result from getDistrictSpending — same shape the API route returns in its JSON body */
export interface DistrictSpendingResult {
  /** Largest awards active this year. `amount` is each award's whole value, not this year's. */
  contracts: FederalAward[];
  grants: FederalAward[];
  /** Full total, or null when USASpending didn't answer. Never a sum of the lists above. */
  aggregate: { total: number; perCapita: number | null; population: number | null } | null;
  /** The total split by kind of award; null when unavailable. */
  obligations: DistrictObligations | null;
  /** true when a sub-fetch failed; such results are never cached */
  incomplete?: boolean;
}

/**
 * Fetch federal spending data for a congressional district.
 * Calls USASpending.gov directly (no self-referencing HTTP).
 * Results are cached for 6 hours.
 */
export async function getDistrictSpending(
  state: string,
  district: string
): Promise<DistrictSpendingResult> {
  // v2: v1 entries could hold a failed fetch cached as "no aggregate"
  // v3: awards gained `generatedId` (the /spending/awards/[id] link key);
  //     v2 entries would serve link-less rows for up to 6h after deploy
  // v4: `obligations` replaced top-10 sums; v3 lists had no grants
  const cacheKey = `spending-district-v4-${state}-${district}`;

  return cachedFetch(
    cacheKey,
    async () => {
      const [contracts, grants, geography, obligations] = await Promise.all([
        fetchDistrictAwards(state, district, CONTRACT_AWARD_CODES, 10),
        fetchDistrictAwards(state, district, GRANT_AWARD_CODES, 10),
        fetchDistrictAggregate(state, district),
        fetchDistrictObligations(state, district),
      ]);

      // Two USASpending endpoints report the same full total. Geography adds
      // population but can take 9s+ cold; either one is enough for the total.
      const aggregate =
        geography ??
        (obligations && { total: obligations.total, perCapita: null, population: null });

      const result: DistrictSpendingResult = {
        contracts: contracts ?? [],
        grants: grants ?? [],
        aggregate,
        obligations,
      };
      // A null aggregate is also how "no data" looks, so a district with no
      // aggregate retries each time; cheap, and never pins a timeout for 6h.
      if (contracts === null || grants === null || geography === null || obligations === null) {
        result.incomplete = true;
      }
      return result;
    },
    // cachedFetch TTL is in seconds; this was previously 6h * 1000 (~250 days)
    6 * 60 * 60,
    result => !result.incomplete
  );
}
