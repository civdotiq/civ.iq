import { getAllDistrictsForZip, getDistrictForZip } from '@/lib/data/zip-district-mapping-119th';
import {
  getAllCongressionalDistrictsForZip,
  getCongressionalDistrictForZip,
  isZipMultiDistrict,
  ZIP_TO_DISTRICT_MAP,
} from '@/lib/data/zip-district-mapping';
import { dropOutdatedDistricts } from '@/lib/data/zip-redrawn-districts';
import { zipAccuracyNoteFor, ZIP_ACCURACY_NOTE } from '@/lib/backbone/zip-accuracy';
import { rosterCacheControl } from '@/lib/cache/roster-ttl';

const BEFORE = new Date('2027-01-03T16:59:59Z');
const AFTER = new Date('2027-01-03T17:00:00Z');

// One process crosses noon, as a running server does: its saved lookups must not leak.
describe('ZIP lookups when ten states get new House districts', () => {
  beforeAll(() => jest.useFakeTimers());
  afterAll(() => jest.useRealTimers());

  it.each([
    ['78701', 'TX', '37'],
    ['94110', 'CA', '11'],
    ['43215', 'OH', '15'],
  ])('%s names a district until noon ET and only the state after', (zip, state, district) => {
    jest.setSystemTime(BEFORE);
    expect(getAllCongressionalDistrictsForZip(zip).map(d => d.district)).toContain(district);
    expect(getAllDistrictsForZip(zip).map(d => d.district)).toContain(district);
    jest.setSystemTime(AFTER);
    for (const all of [getAllCongressionalDistrictsForZip(zip), getAllDistrictsForZip(zip)]) {
      expect(all.map(d => [d.state, d.district])).toEqual([[state, '']]);
    }
    expect(getCongressionalDistrictForZip(zip)?.district).toBe('');
    expect(ZIP_TO_DISTRICT_MAP[zip]?.district).toBe('');
    expect(getDistrictForZip(zip)).toMatchObject({ state, district: '' });
    expect(isZipMultiDistrict(zip)).toBe(false);
  });

  it('leaves states with the same lines alone', () => {
    jest.setSystemTime(BEFORE);
    const before = getAllCongressionalDistrictsForZip('48201');
    jest.setSystemTime(AFTER);
    expect(getAllCongressionalDistrictsForZip('48201')).toEqual(before);
    expect(before[0]).toMatchObject({ state: 'MI', district: '13' });
    expect(zipAccuracyNoteFor('MI')).toBe(ZIP_ACCURACY_NOTE);
    expect(zipAccuracyNoteFor('TX')).toMatch(/Texas has new U\.S\. House districts/);
  });

  it('keeps the unchanged side of a ZIP that crosses a state line', () => {
    const entries = [
      { state: 'KS', district: '03', primary: true },
      { state: 'MO', district: '05' },
      { state: 'MO', district: '04' },
    ];
    expect(dropOutdatedDistricts(entries, AFTER)).toEqual([
      entries[0],
      { state: 'MO', district: '' },
    ]);
  });

  it('gives no shared copy a life past noon', () => {
    const life = (h: string) =>
      [...h.matchAll(/=(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect(rosterCacheControl(86400, 3600, new Date('2026-12-30T12:00:00Z'))).toBe(
      'public, s-maxage=86400, stale-while-revalidate=3600'
    );
    expect(life(rosterCacheControl(86400, 3600, new Date('2027-01-03T16:30:00Z')))).toBe(1800);
    expect(life(rosterCacheControl(86400, 3600, AFTER))).toBe(3600);
  });
});
