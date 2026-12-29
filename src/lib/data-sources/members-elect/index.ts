/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Who takes a House seat when the 120th Congress convenes at noon ET on
 * January 3, 2027, from the House Clerk's unofficial member-elect list
 * (src/data/members-elect-120.json, built by scripts/sync-members-elect.ts).
 *
 * The list is unofficial and covers the House only, so every place that shows
 * it says both. From the moment the new Congress convenes this returns null
 * and the ordinary roster answers instead.
 */

import membersElect from '@/data/members-elect-120.json';
import { CONGRESS_120_CONVENES_MS } from '@/lib/census-vintage';
import type { BallotDistrict2026 } from '@/lib/data-sources/cd120-districts/ballot-district';
import type { MembersElectFile } from './parse-clerk';

const list = membersElect as MembersElectFile;

export interface IncomingHouseMember {
  /** The address's district in the new Congress: "LA-04", "AK-AL". */
  districtId: string;
  bioguideId: string;
  name: string;
  party: string;
  /** Holds a House seat today, for this district or another. */
  servingNow: boolean;
  /** Served in an earlier Congress but holds no seat today. */
  servedBefore: boolean;
  /** The list this came from, and the Clerk's publish date (YYYY-MM-DD). */
  source: string;
  published: string;
}

/**
 * Null once the new Congress convenes, or when the new district or today's
 * roster is unknown: without either, "who takes over" would be a guess.
 */
export function incomingHouseMember(
  ballot: Pick<BallotDistrict2026, 'districtId'> | null,
  sitting: ReadonlyArray<{ bioguideId: string; name: string }> | null,
  now: Date = new Date()
): IncomingHouseMember | null {
  if (now.getTime() >= CONGRESS_120_CONVENES_MS || !ballot || !sitting) return null;
  const elect = list.seats[ballot.districtId];
  if (!elect) return null;

  const current = sitting.find(m => m.bioguideId === elect.bioguideId);
  return {
    districtId: ballot.districtId,
    bioguideId: elect.bioguideId,
    // Sitting members keep the name the rest of the site uses for them.
    name: current?.name ?? elect.name,
    party: elect.party,
    servingNow: current !== undefined,
    servedBefore: current === undefined && elect.priorCongress !== null,
    source: list.source,
    published: list.published,
  };
}
