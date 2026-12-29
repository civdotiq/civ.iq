/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Seats the new House at noon ET on January 3, 2027, until congress-legislators
 * does. Every House term in that roster ends that day, but the roster only
 * drops departing members and adds new ones when its volunteers publish the
 * results (about 3 hours after noon in 2023, 9 hours in 2025). In between, the
 * House Clerk's unofficial member-elect list says who holds each seat.
 *
 * Seat by seat, the roster wins as soon as it shows a new term, and once it has
 * nearly the whole House the list is ignored: a seat it leaves empty then is a
 * real vacancy. House only: there is no official list of senators-elect.
 */

import membersElect from '@/data/members-elect-120.json';
import { CONGRESS_120_CONVENES_MS } from '@/lib/census-vintage';
import type {
  CongressLegislator,
  CongressLegislatorTerm,
} from '@/features/representatives/services/congress.service';
import type { MemberElect, MembersElectFile } from './parse-clerk';

const list = membersElect as MembersElectFile;

/** Party names as congress-legislators writes them. */
const ROSTER_PARTY: Record<string, string> = { D: 'Democrat', R: 'Republican', I: 'Independent' };

const TERM = { start: '2027-01-03', end: '2029-01-03' } as const;

/** Of 441 seats. With this many new terms, the roster has been updated. */
const ROSTER_UPDATED_AT = 400;

export interface HouseHandoff {
  /** Everyone serving now. */
  current: CongressLegislator[];
  /** Members whose House term just ended and who hold no House seat now. */
  departed: CongressLegislator[];
}

function seatId(term: CongressLegislatorTerm): string {
  return `${term.state}-${term.district ? String(term.district).padStart(2, '0') : 'AL'}`;
}

function newTerm(seat: string, elect: MemberElect, last?: CongressLegislatorTerm) {
  const [state = '', district = ''] = seat.split('-');
  // Contact pages and websites belong to the member's own office, so they
  // carry over only from a House term that ended today.
  const office = elect.office ?? last?.office;
  const term: CongressLegislatorTerm = {
    ...(last ?? {}),
    type: 'rep',
    ...TERM,
    state,
    district: district === 'AL' ? 0 : Number(district),
    party: ROSTER_PARTY[elect.party] ?? elect.party,
    office,
    address: office && `${office} Washington DC 20515`,
    phone: elect.phone ?? last?.phone,
  };
  return term;
}

export function applyHouseHandoff(
  roster: CongressLegislator[],
  now: Date = new Date()
): HouseHandoff {
  const unchanged = { current: roster, departed: [] };
  // An empty roster is an outage, not a House without members.
  if (now.getTime() < CONGRESS_120_CONVENES_MS || roster.length === 0) return unchanged;

  const lastTerm = (l: CongressLegislator) => l.terms[l.terms.length - 1];
  const updated = roster.filter(l => (lastTerm(l)?.start ?? '') >= TERM.start);
  const filled = new Set(
    updated.flatMap(l => {
      const term = lastTerm(l);
      return term?.type === 'rep' ? [seatId(term)] : [];
    })
  );
  if (filled.size >= ROSTER_UPDATED_AT) return unchanged;

  const settled = new Set(updated.map(l => l.id.bioguide));
  const open = new Map(
    Object.entries(list.seats)
      .filter(([seat, elect]) => !filled.has(seat) && !settled.has(elect.bioguideId))
      .map(([seat, elect]) => [elect.bioguideId, { seat, elect }])
  );
  const fromList = { source: list.source, published: list.published };

  const current: CongressLegislator[] = [];
  const departed: CongressLegislator[] = [];
  for (const legislator of roster) {
    const last = lastTerm(legislator);
    if (last?.type !== 'rep' || settled.has(legislator.id.bioguide)) {
      current.push(legislator);
      continue;
    }
    const win = open.get(legislator.id.bioguide);
    if (!win) {
      departed.push(legislator);
      continue;
    }
    open.delete(legislator.id.bioguide);
    current.push({
      ...legislator,
      terms: [...legislator.terms, newTerm(win.seat, win.elect, last)],
      // The same member in the same seat needs no caveat.
      ...(seatId(last) === win.seat ? {} : { fromClerkList: fromList }),
    });
  }

  for (const [bioguide, { seat, elect }] of open) {
    const earlier = list.returning[bioguide];
    const { official, ...name } = elect.nameParts;
    current.push({
      ...(earlier ?? { id: { bioguide }, name: { ...name, official_full: official }, bio: {} }),
      terms: [...(earlier?.terms ?? []), newTerm(seat, elect)],
      fromClerkList: fromList,
    });
  }
  return { current, departed };
}
