/**
 * The public ZIP lookups on both sides of noon ET, January 3, 2027, when Texas
 * and nine other states get new House districts. Uses the real ZIP table.
 */
import { NextRequest } from 'next/server';

const member = (bioguideId: string, chamber: string, state: string, district?: string) => ({
  bioguideId,
  name: bioguideId,
  party: 'D',
  state,
  district,
  chamber,
  title: chamber,
  terms: [],
  committees: [],
});
const mockRoster = [
  member('TX-SEN-1', 'Senate', 'TX'),
  member('TX-SEN-2', 'Senate', 'TX'),
  member('TX-37', 'House', 'TX', '37'),
  member('TX-1', 'House', 'TX', '1'),
  member('MI-SEN-1', 'Senate', 'MI'),
  member('MI-13', 'House', 'MI', '13'),
];

jest.mock('@/services/core/representatives-core.service', () => ({
  RepresentativesCoreService: { getAllRepresentatives: jest.fn(async () => mockRoster) },
}));
jest.mock('@/features/representatives/services/congress.service', () => ({
  getAllEnhancedRepresentatives: jest.fn(async () => mockRoster),
}));
jest.mock('@/services/cache', () => ({
  govCache: { get: jest.fn(async () => null), set: jest.fn(async () => undefined) },
}));

// Pulls in the AI SDK, which this test environment can't load.
jest.mock('@/lib/intelligence/analyzers/shared', () => ({
  withTimeout: <T>(promise: Promise<T>) => promise,
}));

import { GET as addressReps } from '@/app/api/intelligence/address/representatives/route';
import { GET as reps } from '@/app/api/representatives/route';
import { GET as multi } from '@/app/api/representatives-multi-district/route';
import { GET as v2 } from '@/app/api/v2/representatives/route';
import { GET as zips } from '@/app/api/districts/[districtId]/zips/route';

const routes: Array<[string, (r: NextRequest) => Promise<Response>, string]> = [
  ['intelligence/address/representatives', addressReps, ''],
  ['representatives', reps, ''],
  ['representatives-multi-district', multi, ''],
  ['representatives-multi-district, old district picked', multi, '&district=TX-37'],
  ['v2/representatives', v2, ''],
  ['v2/representatives, all districts', v2, '&includeMultiDistrict=true'],
];

async function ask(get: (r: NextRequest) => Promise<Response>, zip: string, extra: string) {
  const res = await get(new NextRequest(`http://localhost/api/x?zip=${zip}${extra}`));
  const body = await res.json();
  const list = body.data?.representatives ?? body.representatives;
  return {
    status: res.status,
    ids: list.map((r: { bioguideId: string }) => r.bioguideId).sort(),
    note: body.accuracyNote as string | undefined,
  };
}

describe('ZIP lookups at the change of Congress', () => {
  beforeAll(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] }));
  afterAll(() => jest.useRealTimers());

  it.each(routes)('%s: House member before noon, senators only after', async (_n, get, extra) => {
    jest.setSystemTime(new Date('2027-01-03T16:59:00Z'));
    expect((await ask(get, '78701', extra)).ids).toEqual(['TX-37', 'TX-SEN-1', 'TX-SEN-2']);

    jest.setSystemTime(new Date('2027-01-03T17:00:00Z'));
    const after = await ask(get, '78701', extra);
    expect(after).toMatchObject({ status: 200, ids: ['TX-SEN-1', 'TX-SEN-2'] });
    expect(after.note).toMatch(/Texas has new U\.S\. House districts.*full street address/);
  });

  it.each(routes.filter(r => !r[2].includes('TX-37')))(
    '%s: Michigan keeps its House member',
    async (_n, get, extra) => {
      jest.setSystemTime(new Date('2027-01-03T18:00:00Z'));
      expect((await ask(get, '48201', extra)).ids).toEqual(['MI-13', 'MI-SEN-1']);
    }
  );

  it('the ZIP list of a district with new lines says data unavailable', async () => {
    const list = async (id: string) =>
      (
        await zips(new NextRequest('http://localhost/'), {
          params: Promise.resolve({ districtId: id }),
        })
      ).json();
    jest.setSystemTime(new Date('2027-01-03T16:59:00Z'));
    expect((await list('TX-37')).zips.length).toBeGreaterThan(20);
    jest.setSystemTime(new Date('2027-01-03T17:00:00Z'));
    expect(await list('TX-37')).toMatchObject({
      zips: [],
      metadata: { total: 0, note: expect.stringMatching(/^Data unavailable/) },
    });
    expect((await list('MI-13')).zips.length).toBeGreaterThan(5);
  });
});
