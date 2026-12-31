/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * House roll calls kept in the shared cache, so every server and every member
 * page reuses one download. All House members share the same recent roll calls;
 * without this each server fetched 50 full rosters (109 KB each) again.
 *
 * Stored small: a position per member, party totals and the vote's own facts.
 */

import { getRedisCache } from '@/lib/cache/redis-client';
import type { VotePosition } from '@/lib/votes/vote-by-name';
import type { StandardizedVote, VoteListItem } from './batch-voting-service';

const HOUR = 60 * 60;
const DAY = 24 * HOUR;
/** The Clerk may correct a new vote, so recheck it daily; older ones weekly. */
const SETTLED_AFTER_DAYS = 7;
const LIST_TTL_SECONDS = 15 * 60;
/** Newest votes kept in the shared list; a longer request reads the full list. */
export const SHARED_LIST_SIZE = 60;
/** Most roll calls one request reads from the shared cache: what the analyses use. */
export const MAX_SHARED_ROLLS = 200;
/** Roll calls per read (about 5 KB each). */
const READ_BATCH = 50;

type Position = Exclude<VotePosition, 'By name'>;

export interface VotePartyCount {
  yes: number;
  no: number;
  not_voting: number;
  present: number;
}

export interface HouseRoll {
  voteId: string;
  session: number;
  rollCallNumber: number;
  date: string;
  question: string;
  result: string;
  bill?: StandardizedVote['bill'];
  /** Title of the bill an amendment vote was on; those votes have no `bill`. */
  amendedBillTitle?: string;
  /** Bioguide IDs by position. */
  positions: Record<Position, string[]>;
  /** Votes cast by name (electing the Speaker): Bioguide IDs by candidate. */
  byName?: Record<string, string[]>;
  /** Counted from the roster, keyed by party letter (D, R, I). */
  partyTotals: Record<string, VotePartyCount>;
}

const COUNT_KEY: Record<Position, keyof VotePartyCount> = {
  Yea: 'yes',
  Nay: 'no',
  Present: 'present',
  'Not Voting': 'not_voting',
};

export function toHouseRoll(vote: StandardizedVote, amendedBillTitle?: string): HouseRoll {
  const positions: HouseRoll['positions'] = { Yea: [], Nay: [], Present: [], 'Not Voting': [] };
  const partyTotals: HouseRoll['partyTotals'] = {};
  const byName: Record<string, string[]> = {};
  for (const member of vote.memberVotes) {
    if (member.position === 'By name') {
      (byName[member.votedFor ?? ''] ??= []).push(member.bioguideId);
      continue;
    }
    positions[member.position].push(member.bioguideId);
    const party = (partyTotals[member.party] ??= { yes: 0, no: 0, not_voting: 0, present: 0 });
    party[COUNT_KEY[member.position]]++;
  }
  return {
    voteId: vote.voteId,
    session: vote.session,
    rollCallNumber: vote.rollCallNumber,
    date: vote.date,
    question: vote.question,
    result: vote.result,
    ...(vote.bill ? { bill: vote.bill } : {}),
    ...(amendedBillTitle ? { amendedBillTitle } : {}),
    positions,
    ...(Object.keys(byName).length > 0 ? { byName } : {}),
    partyTotals,
  };
}

/** What the member did, or null when the roll call does not list them. */
export function voteCastBy(
  roll: HouseRoll,
  bioguideId: string
): { position: VotePosition; votedFor?: string } | null {
  for (const position of Object.keys(roll.positions) as Position[]) {
    if (roll.positions[position].includes(bioguideId)) return { position };
  }
  for (const [votedFor, ids] of Object.entries(roll.byName ?? {})) {
    if (ids.includes(bioguideId)) return { position: 'By name', votedFor };
  }
  return null;
}

/** True when nobody voted yes or no: a vote cast by name, a quorum call, or a bad read. */
export function hasNoYeaOrNay(roll: HouseRoll): boolean {
  return roll.positions.Yea.length === 0 && roll.positions.Nay.length === 0;
}

/** A bill whose title could not be loaded carries "HR 123" as its title. */
export function hasPlaceholderTitle(bill: StandardizedVote['bill']): boolean {
  return Boolean(bill && bill.title === `${bill.type} ${bill.number}`);
}

// v2: v1 kept some bills without their subjects.
const rollKey = (congress: number, session: number, roll: number) =>
  `house-roll:v2:${congress}:${session}:${roll}`;
const listKey = (congress: number) => `house-roll-list:v1:${congress}`;

export async function readHouseRolls(
  congress: number,
  rolls: Array<{ session: number; rollCallNumber: number }>
): Promise<Array<HouseRoll | null>> {
  const keys = rolls.map(r => rollKey(congress, r.session, r.rollCallNumber));
  const batches: string[][] = [];
  for (let i = 0; i < keys.length; i += READ_BATCH) batches.push(keys.slice(i, i + READ_BATCH));
  const cache = getRedisCache();
  return (await Promise.all(batches.map(batch => cache.mget<HouseRoll>(batch)))).flat();
}

export async function saveHouseRolls(
  congress: number,
  rolls: HouseRoll[],
  /** True for a roll missing a detail worth asking for again soon. */
  isPartial: (roll: HouseRoll) => boolean = () => false
): Promise<void> {
  const cache = getRedisCache();
  await Promise.allSettled(
    rolls.map(roll => {
      const ageDays = (Date.now() - new Date(roll.date).getTime()) / (DAY * 1000);
      const ttl = isPartial(roll) ? HOUR : ageDays > SETTLED_AFTER_DAYS ? 7 * DAY : DAY;
      return cache.set(rollKey(congress, roll.session, roll.rollCallNumber), roll, ttl);
    })
  );
}

export async function readRecentHouseList(congress: number): Promise<VoteListItem[] | null> {
  const list = await getRedisCache().get<VoteListItem[]>(listKey(congress));
  return Array.isArray(list) && list.length > 0 ? list : null;
}

export async function saveRecentHouseList(congress: number, list: VoteListItem[]): Promise<void> {
  if (list.length === 0) return;
  await getRedisCache().set(listKey(congress), list.slice(0, SHARED_LIST_SIZE), LIST_TTL_SECONDS);
}
