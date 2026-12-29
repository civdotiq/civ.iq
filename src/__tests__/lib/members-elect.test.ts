/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { incomingHouseMember } from '@/lib/data-sources/members-elect';
import { parseMembersElect } from '@/lib/data-sources/members-elect/parse-clerk';
import { CONGRESS_120_CONVENES_MS } from '@/lib/census-vintage';
import file from '@/data/members-elect-120.json';
import type { MembersElectFile } from '@/lib/data-sources/members-elect/parse-clerk';

const list = file as MembersElectFile;
const before = new Date(CONGRESS_120_CONVENES_MS - 1);

describe('committed member-elect list', () => {
  it('has every House seat once, each with a name, party and Bioguide ID', () => {
    const seats = Object.values(list.seats);
    expect(seats).toHaveLength(441);
    expect(new Set(seats.map(s => s.bioguideId)).size).toBe(441);
    expect(seats.every(s => s.name && s.party)).toBe(true);
    for (const id of ['DC-AL', 'PR-AL', 'AS-AL', 'AK-AL', 'LA-04']) {
      expect(list.seats[id]).toBeDefined();
    }
  });

  it('drops lone middle initials but keeps a middle name someone goes by', () => {
    expect(list.seats['AL-01']?.name).toBe('Jerry Carl');
    expect(list.seats['AR-02']?.name).toBe('J. French Hill');
  });
});

describe('incomingHouseMember', () => {
  const sitting = [{ bioguideId: 'J000299', name: 'Mike Johnson' }];

  it('marks a sitting member, a returning one and a new one apart', () => {
    expect(incomingHouseMember({ districtId: 'LA-04' }, sitting, before)).toMatchObject({
      name: 'Mike Johnson',
      servingNow: true,
      servedBefore: false,
    });
    expect(incomingHouseMember({ districtId: 'TX-33' }, sitting, before)).toMatchObject({
      name: 'Colin Allred',
      servingNow: false,
      servedBefore: true,
    });
    expect(incomingHouseMember({ districtId: 'LA-06' }, sitting, before)).toMatchObject({
      servingNow: false,
      servedBefore: false,
    });
  });

  it('stops the moment the new Congress convenes', () => {
    const at = new Date(CONGRESS_120_CONVENES_MS);
    expect(incomingHouseMember({ districtId: 'LA-04' }, sitting, at)).toBeNull();
  });

  it('says nothing when the new district or today’s roster is unknown', () => {
    expect(incomingHouseMember(null, sitting, before)).toBeNull();
    expect(incomingHouseMember({ districtId: 'LA-04' }, null, before)).toBeNull();
    expect(incomingHouseMember({ districtId: 'ZZ-99' }, sitting, before)).toBeNull();
  });
});

describe('parseMembersElect', () => {
  const xml = (congress: string) =>
    `<MemberData publish-date="December 17, 2026"><title-info><congress-num>${congress}</congress-num></title-info><members><member><statedistrict>AK00</statedistrict><member-info><bioguideID>B001323</bioguideID><firstname>Nicholas</firstname><middlename>J.</middlename><lastname>Begich</lastname><party>R</party><prior-congress>119</prior-congress></member-info></member></members></MemberData>`;

  it('refuses another Congress or a short list', () => {
    expect(() => parseMembersElect(xml('119'), 'x')).toThrow('Expected the 120th Congress');
    expect(() => parseMembersElect(xml('120'), 'x')).toThrow('Expected 441 seats, got 1');
  });
});
