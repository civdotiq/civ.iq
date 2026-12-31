/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { GET as getRelated } from '@/app/api/spending/awards/[id]/related/route';
import { GET as getTransactions } from '@/app/api/spending/awards/[id]/transactions/route';
import {
  awardingAgencyFilters,
  fetchLargestAwards,
  placeOfPerformance,
} from '@/lib/services/usaspending-search.service';
import { getAllPolicyAreas, getAgencySlugsForPolicyArea } from '@/lib/connections/policy-area-map';
import { ALL_COMMITTEE_MAPPINGS } from '@/lib/connections/committee-agency-map';
import { createMockRequest } from '../../utils/test-helpers';

jest.mock('@/lib/logging/simple-logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

interface SearchBody {
  sort: string;
  filters: { award_type_codes: string[] };
}

const GROUPS: Record<string, string[]> = {
  contract: ['A', 'B', 'C', 'D'],
  grant: ['02', '03', '04', '05', 'F001', 'F002'],
  payment: ['06', '10', 'F006', 'F007'],
  loan: ['07', '08', 'F003', 'F004'],
  other: ['09', '11', '-1', 'F005', 'F008', 'F009', 'F010'],
};
const groupsOf = (codes: string[]) =>
  Object.keys(GROUPS).filter(g => codes.some(c => GROUPS[g]!.includes(c)));

let bodies: SearchBody[] = [];
let failGroup: string | null = null;

// Behaves like USASpending: 422 for mixed groups, 400 for loans by Award Amount.
beforeEach(() => {
  bodies = [];
  failGroup = null;
  global.fetch = jest.fn().mockImplementation((_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as SearchBody;
    bodies.push(body);
    const [group, ...rest] = groupsOf(body.filters.award_type_codes);
    let status = 200;
    if (rest.length > 0) status = 422;
    else if ((group === 'loan') !== (body.sort === 'Loan Value')) status = 400;
    else if (group === failGroup) status = 503;
    const amount = { contract: 5, grant: 40, payment: 30, loan: 20, other: 10 }[group!];
    return Promise.resolve({
      ok: status === 200,
      status,
      json: () =>
        Promise.resolve({
          results: [{ generated_internal_id: `ID_${group}`, [body.sort]: amount }],
        }),
    });
  }) as unknown as typeof fetch;
});

const related = (id: string) =>
  getRelated(
    createMockRequest(`http://localhost:3000/api/spending/awards/${id}/related?uei=U1&agency=X`),
    { params: Promise.resolve({ id }) }
  );

describe('related awards', () => {
  it('finds peers of a grant across every kind of assistance', async () => {
    const response = await related('ASST_NON_123_012');
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(
      data.related.map((r: Record<string, unknown>) => [r.generated_internal_id, r['Award Amount']])
    ).toEqual([
      ['ID_grant', 40],
      ['ID_payment', 30],
      ['ID_loan', 20],
      ['ID_other', 10],
    ]);
  });

  it('still asks once, for contracts, when the award is a contract', async () => {
    const data = await (await related('CONT_AWD_123_9700')).json();
    expect(bodies).toHaveLength(1);
    expect(data.related).toHaveLength(1);
  });

  it('reports a failure instead of a partial list', async () => {
    failGroup = 'payment';
    const response = await related('ASST_NON_123_012');
    expect(response.status).toBe(502);
    expect((await response.json()).related).toEqual([]);
  });
});

describe('award transactions', () => {
  it('asks for the new assistance codes and umbrella contracts', async () => {
    await getTransactions(
      createMockRequest('http://localhost:3000/api/spending/awards/ASST_NON_123_012/transactions'),
      { params: Promise.resolve({ id: 'ASST_NON_123_012' }) }
    );
    expect(bodies[0]!.filters.award_type_codes).toEqual(
      expect.arrayContaining(['A', '02', 'F001', 'F002', 'F006', 'IDV_A', 'IDV_B_B'])
    );
  });
});

describe('usaspending search helpers', () => {
  it('returns null, not a partial list, when one kind of award fails', async () => {
    failGroup = 'grant';
    expect(await fetchLargestAwards({}, 5)).toBeNull();
    failGroup = null;
    expect((await fetchLargestAwards({}, 5))?.map(a => a.type)).toEqual(['grant', 'contract']);
  });

  it('drops a bureau when its department is asked for too', () => {
    const nih = 'national-institutes-of-health';
    const hhs = 'department-of-health-and-human-services';
    expect(awardingAgencyFilters([nih, hhs]).map(a => a.name)).toEqual([
      'Department of Health and Human Services',
    ]);
    expect(awardingAgencyFilters([nih])[0]).toMatchObject({
      tier: 'subtier',
      toptier_name: 'Department of Health and Human Services',
    });
  });

  it('knows every agency our maps use, except the three USASpending does not list', () => {
    const slugs = new Set([
      ...getAllPolicyAreas().flatMap(getAgencySlugsForPolicyArea),
      ...ALL_COMMITTEE_MAPPINGS.flatMap(c => c.agencies.map(a => a.slug)),
    ]);
    const unknown = [...slugs].filter(s => awardingAgencyFilters([s]).length === 0).sort();
    expect(unknown).toEqual([
      'army-corps-of-engineers',
      'federal-reserve-system',
      'office-of-management-and-budget',
    ]);
  });

  it('names districts the way USASpending does', () => {
    expect(placeOfPerformance('mi', '5')[0]).toMatchObject({ state: 'MI', district_current: '05' });
    expect(placeOfPerformance('WY', 'AL')[0]).toMatchObject({ district_current: '00' });
    expect(placeOfPerformance('DC', '0')[0]).toMatchObject({ district_current: '98' });
    expect(placeOfPerformance('MI')[0]).not.toHaveProperty('district_current');
  });
});
