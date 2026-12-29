/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import file from '@/data/members-elect-120.json';
import type { CongressLegislator } from '@/features/representatives/services/congress.service';
import { goesByName } from '@/features/representatives/utils/common-name';
import { rosterTtl } from '@/lib/cache/roster-ttl';
import { chamberPartyCounts } from '@/lib/data/party-counts';
import { CONGRESS_120_CONVENES_MS } from '@/lib/census-vintage';
import { applyHouseHandoff } from '@/lib/data-sources/members-elect/house-handoff';
import type { MembersElectFile } from '@/lib/data-sources/members-elect/parse-clerk';

const list = file as MembersElectFile;
const NOON = new Date(CONGRESS_120_CONVENES_MS);
const BEFORE = new Date(CONGRESS_120_CONVENES_MS - 1);

function rep(
  bioguide: string,
  state: string,
  district: number,
  start = '2025-01-03'
): CongressLegislator {
  const end = start === '2025-01-03' ? '2027-01-03' : '2029-01-03';
  return {
    id: { bioguide },
    name: { first: 'A', last: bioguide },
    bio: {},
    terms: [{ type: 'rep', start, end, state, district, party: 'Republican', url: 'https://x' }],
  };
}
const senator: CongressLegislator = {
  ...rep('S000001', 'LA', 0),
  terms: [{ type: 'sen', start: '2021-01-03', end: '2027-01-03', state: 'LA', party: 'Democrat' }],
};
// Johnson keeps LA-04; Fields (LA-06) leaves; Pelosi's CA-11 changes hands.
const roster = [
  rep('J000299', 'LA', 4),
  rep('F000110', 'LA', 6),
  rep('P000197', 'CA', 11),
  senator,
];
const ids = (members: CongressLegislator[]) => members.map(m => m.id.bioguide);
const holder = (members: CongressLegislator[], state: string, district: number) =>
  members.filter(m => {
    const term = m.terms[m.terms.length - 1];
    return term?.type === 'rep' && term.state === state && term.district === district;
  });

describe('applyHouseHandoff', () => {
  it('changes nothing until noon ET on January 3', () => {
    expect(applyHouseHandoff(roster, BEFORE)).toEqual({ current: roster, departed: [] });
  });

  it('fills all 441 seats at noon, one member each, and leaves senators alone', () => {
    const { current, departed } = applyHouseHandoff(roster, NOON);
    expect(ids(departed)).toEqual(['F000110', 'P000197']);
    expect(current).toContain(senator);
    const house = current.filter(m => m !== senator);
    expect(house).toHaveLength(441);
    expect(new Set(ids(house)).size).toBe(441);
    expect(ids(holder(current, 'CA', 11))).toEqual([list.seats['CA-11']?.bioguideId]);
  });

  it('gives a returning member a new term and keeps their history and website', () => {
    const johnson = applyHouseHandoff(roster, NOON).current.find(m => m.id.bioguide === 'J000299');
    expect(johnson?.terms).toHaveLength(2);
    expect(johnson?.terms[1]).toMatchObject({ start: '2027-01-03', district: 4, url: 'https://x' });
    expect(johnson?.fromClerkList).toBeUndefined();
  });

  it('keeps earlier service of someone returning after a gap', () => {
    const [allred] = holder(applyHouseHandoff(roster, NOON).current, 'TX', 33);
    expect(allred?.id.bioguide).toBe('A000376');
    expect(allred?.terms.map(t => t.start.slice(0, 4))).toEqual(['2019', '2021', '2023', '2027']);
    expect(allred?.terms.at(-1)?.url).toBeUndefined();
    expect(allred?.fromClerkList?.published).toBe(list.published);
  });

  it('prefers the roster for any seat it has already updated', () => {
    const special = rep('Z000001', 'CA', 11, '2027-01-03');
    const { current } = applyHouseHandoff([...roster, special], NOON);
    expect(ids(holder(current, 'CA', 11))).toEqual(['Z000001']);
    expect(holder(current, 'LA', 6)).toHaveLength(1);
  });

  it('steps aside once the roster has the new House, so an empty seat stays empty', () => {
    const updated = Object.entries(list.seats)
      .filter(([seat]) => seat !== 'CA-11')
      .map(([seat, m]) => {
        const [state = '', d = ''] = seat.split('-');
        return rep(m.bioguideId, state, d === 'AL' ? 0 : Number(d), '2027-01-03');
      });
    expect(applyHouseHandoff(updated, NOON)).toEqual({ current: updated, departed: [] });
  });

  it('treats an empty roster as an outage, not a new House', () => {
    expect(applyHouseHandoff([], NOON).current).toEqual([]);
  });
});

describe('committed list', () => {
  it('has a phone and office for every seat and a record for everyone who served before', () => {
    for (const m of Object.values(list.seats)) {
      expect(m.phone).toMatch(/^202-\d{3}-\d{4}$/);
      expect(m.office).toMatch(/House Office Building$/);
    }
    expect(Object.keys(list.returning)).toHaveLength(6);
  });

  it('names new members as their profile will', () => {
    const differ = Object.values(list.seats)
      .filter(m => m.priorCongress === null)
      .map(m => [
        m.name,
        goesByName({ ...m.nameParts, official_full: m.nameParts.official }, m.bioguideId),
      ])
      .filter(([a, b]) => a !== b);
    expect(differ).toEqual([]);
  });
});

describe('chamberPartyCounts', () => {
  const m = (chamber: string, party: string, votingMember = true) => ({
    chamber,
    party,
    votingMember,
  });
  it('counts voting members of one chamber and leaves delegates out', () => {
    const roster = [
      m('House', 'Democrat'),
      m('House', 'Republican'),
      m('House', 'Independent'),
      m('House', 'Democrat', false),
      m('Senate', 'Republican'),
    ];
    expect(chamberPartyCounts(roster, 'House')).toEqual({
      democrats: 1,
      republicans: 1,
      independents: 1,
    });
    expect(chamberPartyCounts([], 'House')).toBeNull();
  });
});

describe('rosterTtl', () => {
  const HOUR = 3600;
  it('keeps the normal lifetime mid-Congress', () => {
    expect(rosterTtl(86400, new Date('2026-06-01T00:00:00Z'))).toBe(86400);
  });
  it('never lets a copy outlive the sitting Congress', () => {
    const tenMinutesBefore = new Date(CONGRESS_120_CONVENES_MS - 600_000);
    expect(rosterTtl(86400, tenMinutesBefore)).toBe(600);
  });
  it('holds copies to an hour while the roster fills in', () => {
    expect(rosterTtl(7 * 86400, NOON)).toBe(HOUR);
    expect(rosterTtl(300, NOON)).toBe(300);
    expect(rosterTtl(86400, new Date('2027-02-01T00:00:00Z'))).toBe(86400);
  });
});
