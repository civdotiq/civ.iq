/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Shared USASpending searches, for callers that are not district totals
 * (those live in spending.service.ts).
 *
 * Every function returns null when USASpending refuses or fails, so a caller
 * can say "unavailable" instead of showing $0 or an empty list as a fact.
 */

import { CONTRACT_AWARD_CODES, GRANT_AWARD_CODES } from '@/lib/data/usaspending-award-codes';
import { censusCongressionalDistrictCode } from '@/lib/data/us-states';
import { currentFederalFiscalYearWindow } from '@/lib/helpers/federal-fiscal-year';
import logger from '@/lib/logging/simple-logger';
import type { USASpendingAwardResponse, USASpendingAwardResult } from '@/types/spending';

const USASPENDING_API = 'https://api.usaspending.gov/api/v2';
const TIMEOUT_MS = 8_000;

const AWARD_FIELDS = [
  'Award ID',
  'Recipient Name',
  'Award Amount',
  'Award Type',
  'Awarding Agency',
  'Start Date',
  'Description',
];

export interface AgencyFilter {
  type: 'awarding' | 'funding';
  tier: 'toptier' | 'subtier';
  name: string;
  toptier_name?: string;
}

const HHS = 'Department of Health and Human Services';

/**
 * Our agency slugs → the names USASpending files awards under. It matches the
 * exact name only: an unknown one returns nothing, without an error.
 *
 * Left out because USASpending lists no awards made by them: the Army Corps of
 * Engineers (inside the Department of Defense's figures), the Office of
 * Management and Budget, and the Federal Reserve System.
 */
const AGENCIES: Record<string, { name: string; parent?: string }> = {
  'agency-for-international-development': { name: 'Agency for International Development' },
  'centers-for-medicare-and-medicaid-services': {
    name: 'Centers for Medicare and Medicaid Services',
    parent: HHS,
  },
  'consumer-financial-protection-bureau': { name: 'Consumer Financial Protection Bureau' },
  'department-of-agriculture': { name: 'Department of Agriculture' },
  'department-of-commerce': { name: 'Department of Commerce' },
  'department-of-defense': { name: 'Department of Defense' },
  'department-of-education': { name: 'Department of Education' },
  'department-of-energy': { name: 'Department of Energy' },
  'department-of-health-and-human-services': { name: HHS },
  'department-of-homeland-security': { name: 'Department of Homeland Security' },
  'department-of-housing-and-urban-development': {
    name: 'Department of Housing and Urban Development',
  },
  'department-of-justice': { name: 'Department of Justice' },
  'department-of-labor': { name: 'Department of Labor' },
  'department-of-state': { name: 'Department of State' },
  'department-of-the-interior': { name: 'Department of the Interior' },
  'department-of-the-treasury': { name: 'Department of the Treasury' },
  'department-of-transportation': { name: 'Department of Transportation' },
  'department-of-veterans-affairs': { name: 'Department of Veterans Affairs' },
  'energy-information-administration': {
    name: 'Energy Information Administration',
    parent: 'Department of Energy',
  },
  'environmental-protection-agency': { name: 'Environmental Protection Agency' },
  'federal-communications-commission': { name: 'Federal Communications Commission' },
  'federal-deposit-insurance-corporation': { name: 'Federal Deposit Insurance Corporation' },
  'federal-trade-commission': { name: 'Federal Trade Commission' },
  'general-services-administration': { name: 'General Services Administration' },
  'national-aeronautics-and-space-administration': {
    name: 'National Aeronautics and Space Administration',
  },
  'national-institutes-of-health': { name: 'National Institutes of Health', parent: HHS },
  'national-oceanic-and-atmospheric-administration': {
    name: 'National Oceanic and Atmospheric Administration',
    parent: 'Department of Commerce',
  },
  'national-science-foundation': { name: 'National Science Foundation' },
  'office-of-personnel-management': { name: 'Office of Personnel Management' },
  'securities-and-exchange-commission': { name: 'Securities and Exchange Commission' },
  'small-business-administration': { name: 'Small Business Administration' },
  'social-security-administration': { name: 'Social Security Administration' },
};

/**
 * Awarding-agency filters for our slugs. A bureau is dropped when its
 * department is asked for too: the department's figures already include it.
 */
export function awardingAgencyFilters(slugs: string[]): AgencyFilter[] {
  const known = [...new Set(slugs)].flatMap(slug => AGENCIES[slug] ?? []);
  const departments = new Set(known.filter(a => !a.parent).map(a => a.name));
  return known
    .filter(a => !a.parent || !departments.has(a.parent))
    .map(a =>
      a.parent
        ? { type: 'awarding', tier: 'subtier', name: a.name, toptier_name: a.parent }
        : { type: 'awarding', tier: 'toptier', name: a.name }
    );
}

/** Place filter for a whole state, or one of its House districts. */
export function placeOfPerformance(state: string, district?: string) {
  const code = state.toUpperCase();
  return [
    {
      country: 'USA',
      state: code,
      ...(district ? { district_current: censusCongressionalDistrictCode(code, district) } : {}),
    },
  ];
}

async function post<T>(path: string, body: unknown): Promise<T | null> {
  try {
    const response = await fetch(`${USASPENDING_API}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn('USASpending refused a search', { path, status: response.status });
      return null;
    }
    return (await response.json()) as T;
  } catch (error) {
    logger.warn('USASpending search failed', { path, error: (error as Error).message });
    return null;
  }
}

export interface AgencyObligations {
  total: number;
  agencies: Array<{ name: string; amount: number }>;
}

/**
 * Obligations this fiscal year to date, every award type, by awarding agency.
 * USASpending does the adding up; `total` is the sum of the agencies listed.
 */
export async function fetchAgencyObligations(
  filters: AgencyFilter[]
): Promise<AgencyObligations | null> {
  if (filters.length === 0) return { total: 0, agencies: [] };

  const { startDate, endDate } = currentFederalFiscalYearWindow();
  const data = await post<{ results?: Array<{ name: string; amount: number }> }>(
    '/search/spending_by_category/awarding_agency/',
    {
      limit: 100,
      page: 1,
      filters: {
        agencies: filters,
        time_period: [{ start_date: startDate, end_date: endDate }],
      },
    }
  );
  if (!data?.results) return null;

  const agencies = data.results
    .map(({ name, amount }) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount);
  return { total: agencies.reduce((sum, a) => sum + a.amount, 0), agencies };
}

export type TypedAward = USASpendingAwardResult & { type: 'contract' | 'grant' };

/**
 * The largest contracts and grants matching `filters`, by the award's whole
 * value across all its years. Never add these up as spending for one year.
 *
 * One request per kind, because USASpending refuses a request that mixes them.
 */
export async function fetchLargestAwards(
  filters: Record<string, unknown>,
  limit: number
): Promise<TypedAward[] | null> {
  const search = async (type: TypedAward['type'], codes: string[]) => {
    const data = await post<USASpendingAwardResponse>('/search/spending_by_award/', {
      subawards: false,
      limit,
      page: 1,
      fields: AWARD_FIELDS,
      sort: 'Award Amount',
      order: 'desc',
      filters: { ...filters, award_type_codes: codes },
    });
    return data?.results?.map(award => ({ ...award, type })) ?? null;
  };

  const [contracts, grants] = await Promise.all([
    search('contract', CONTRACT_AWARD_CODES),
    search('grant', GRANT_AWARD_CODES),
  ]);
  if (!contracts || !grants) return null;

  return [...contracts, ...grants]
    .sort((a, b) => b['Award Amount'] - a['Award Amount'])
    .slice(0, limit);
}
