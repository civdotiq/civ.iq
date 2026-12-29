/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import {
  congressOrdinal,
  currentCongressLabel,
  currentCongressYears,
  newCongressEmptyNote,
} from '@/lib/data/congressional-constants';
import { congressStatistics } from '@/lib/data/congress-statistics';
import { memberRecordCongress } from '@/features/representatives/utils/former-member';

const BEFORE = new Date('2027-01-03T16:59:59Z');
const AFTER = new Date('2027-01-03T17:00:00Z');

describe('naming the sitting Congress', () => {
  it('changes at noon Eastern on January 3', () => {
    expect(currentCongressLabel(BEFORE)).toBe('119th Congress');
    expect(currentCongressLabel(AFTER)).toBe('120th Congress');
    expect(currentCongressYears(BEFORE)).toEqual({ start: 2025, end: 2027 });
    expect(currentCongressYears(AFTER)).toEqual({ start: 2027, end: 2029 });
  });

  it('explains an empty record only while the Congress is new', () => {
    expect(newCongressEmptyNote('roll-call votes', AFTER)).toBe(
      'We have no roll-call votes from the 120th Congress yet. It began on January 3, 2027.'
    );
    expect(newCongressEmptyNote('roll-call votes', BEFORE)).toBeNull();
    expect(newCongressEmptyNote('roll-call votes', new Date('2027-03-01T12:00:00Z'))).toBeNull();
  });

  it('uses the right ending', () => {
    expect([111, 112, 113, 120, 121, 122, 123].map(congressOrdinal)).toEqual([
      '111th',
      '112th',
      '113th',
      '120th',
      '121st',
      '122nd',
      '123rd',
    ]);
  });
});

describe('memberRecordCongress', () => {
  const member = {
    chamber: 'House' as const,
    terms: [{ startYear: '2025', endYear: '2027', chamber: 'House' }],
    currentTerm: { start: '2025-01-03', end: '2027-01-03' },
  };

  it('keeps a departed member on the Congress they served in', () => {
    expect(memberRecordCongress({ ...member, status: 'retired' }, AFTER)).toBe(119);
  });

  it('moves sitting members to the new Congress', () => {
    expect(memberRecordCongress({ ...member, status: 'active' }, BEFORE)).toBe(119);
    expect(memberRecordCongress({ ...member, status: 'active' }, AFTER)).toBe(120);
  });
});

describe('congressStatistics', () => {
  const member = (
    chamber: 'House' | 'Senate',
    party: string,
    state: string,
    bio?: { gender?: 'M' | 'F'; birthday?: string }
  ) => ({ chamber, party, state, bio });

  it('counts the roster it is given', () => {
    const stats = congressStatistics(
      [
        member('House', 'Democrat', 'MI', { gender: 'F', birthday: '1967-01-03' }),
        member('House', 'Republican', 'MI', { gender: 'M', birthday: '1977-01-03' }),
        member('Senate', 'Independent', 'VT', { gender: 'M', birthday: '1957-01-03' }),
      ],
      AFTER
    );
    expect(stats.total).toEqual({ members: 3, house: 2, senate: 1 });
    expect(stats.byParty.independent).toEqual({ total: 1, house: 0, senate: 1 });
    expect(stats.byState).toEqual({ totalStates: 2, representationCounts: { MI: 2, VT: 1 } });
    expect(stats.demographics.averageAge).toBeCloseTo(60, 0);
    expect(stats.demographics.genderDistribution).toEqual({ male: 2, female: 1, unknown: 0 });
    expect(stats.session.congress).toBe('120th');
    expect(stats.session.period).toBe('2027-2029');
  });

  it('gives no average age when a birthday is missing', () => {
    const stats = congressStatistics([
      member('House', 'Democrat', 'MI', { birthday: '1967-01-03' }),
      member('House', 'Democrat', 'MI'),
    ]);
    expect(stats.demographics.averageAge).toBeUndefined();
    expect(stats.demographics.genderDistribution?.unknown).toBe(2);
  });
});
