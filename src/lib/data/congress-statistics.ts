/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import type { EnhancedRepresentative } from '@/types/representative';
import {
  congressOrdinal,
  currentCongressYears,
  getCurrentCongressNumber,
} from '@/lib/data/congressional-constants';

interface ChamberCounts {
  total: number;
  house: number;
  senate: number;
}

export interface CongressStatistics {
  total: { members: number; house: number; senate: number };
  byParty: { democrat: ChamberCounts; republican: ChamberCounts; independent: ChamberCounts };
  byState: { totalStates: number; representationCounts: Record<string, number> };
  demographics: {
    averageAge?: number;
    genderDistribution?: { male: number; female: number; unknown: number };
  };
  session: { congress: string; period: string; startDate: string; endDate: string };
}

type Member = Pick<EnhancedRepresentative, 'chamber' | 'party' | 'state' | 'bio'>;

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/** Counts of the sitting Congress from its roster, non-voting delegates included. */
export function congressStatistics(
  roster: readonly Member[],
  now: Date = new Date()
): CongressStatistics {
  const count = (test: (m: Member) => boolean): ChamberCounts => {
    const matching = roster.filter(test);
    const house = matching.filter(m => m.chamber === 'House').length;
    return { total: matching.length, house, senate: matching.length - house };
  };
  const all = count(() => true);

  const representationCounts: Record<string, number> = {};
  for (const m of roster) representationCounts[m.state] = (representationCounts[m.state] ?? 0) + 1;

  // An average that skips members would be wrong, so show one only when every
  // birthday is known (new members have none until their records are filled in).
  const births = roster.map(m => Date.parse(m.bio?.birthday ?? ''));
  const averageAge =
    births.length > 0 && births.every(b => Number.isFinite(b))
      ? births.reduce((sum, b) => sum + (now.getTime() - b) / YEAR_MS, 0) / births.length
      : undefined;
  const male = roster.filter(m => m.bio?.gender === 'M').length;
  const female = roster.filter(m => m.bio?.gender === 'F').length;

  const { start, end } = currentCongressYears(now);
  return {
    total: { members: all.total, house: all.house, senate: all.senate },
    byParty: {
      democrat: count(m => m.party === 'Democrat'),
      republican: count(m => m.party === 'Republican'),
      independent: count(m => m.party === 'Independent'),
    },
    byState: { totalStates: Object.keys(representationCounts).length, representationCounts },
    demographics: {
      ...(averageAge === undefined ? {} : { averageAge }),
      genderDistribution: { male, female, unknown: roster.length - male - female },
    },
    session: {
      congress: congressOrdinal(getCurrentCongressNumber(now)),
      period: `${start}-${end}`,
      startDate: `January 3, ${start}`,
      endDate: `January 3, ${end}`,
    },
  };
}
