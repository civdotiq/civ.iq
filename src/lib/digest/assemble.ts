/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Weekly digest assembler.
 *
 * Composes one DigestIssue for a complete ISO week from existing services:
 * roll-call votes (Senate corpus + House via Congress.gov), bills that had
 * floor/committee action, and the featured delegation's new FEC filings.
 * Only complete weeks assemble, and a settled one caches long. Sections that
 * fail upstream are listed in `unavailable` and render as "data unavailable" —
 * never faked, never silently dropped, and an issue with a gap is never saved.
 */

import { countCandidates } from '@/lib/votes/vote-by-name';
import { cachedFetch } from '@/lib/cache';
import { getRedisCache } from '@/lib/cache/redis-client';
import { BillSummaryCache } from '@/features/legislation/services/ai/bill-summary-cache';
import { attachVoteMeanings, attachCachedVoteMeanings } from './vote-meaning';
import {
  getCongressDateRange,
  getCurrentCongressNumber,
  getCurrentSessionNumber,
} from '@/lib/data/congressional-constants';
import { getFECIdFromBioguide } from '@/lib/data/bioguide-fec-mapping';
import { isValidStateCode, getStateName } from '@/lib/data/us-states';
import { fecApiService } from '@/lib/fec/fec-api-service';
import { batchVotingService } from '@/features/representatives/services/batch-voting-service';
import type { StandardizedVote } from '@/features/representatives/services/batch-voting-service';
import { getEnhancedRepresentative } from '@/features/representatives/services/congress.service';
import { getSenateVoteFreshness } from '@/features/representatives/services/senate-vote-freshness';
import type { EnhancedRepresentative } from '@/types/representative';
import { RepresentativesCoreService } from '@/services/core/representatives-core.service';
import logger from '@/lib/logging/simple-logger';
import { orderBills } from './curate';
import { congressesInWeek, isCompleteWeek, isInWeek, parseWeekId, type WeekRange } from './week';
import type {
  DigestBill,
  DigestDelegationMember,
  DigestFiling,
  DigestIssue,
  DigestVote,
} from './types';

/**
 * Canonical default state while the digest is Michigan-first (growth
 * strategy: MI beachhead before the 50-state wire-service rollout). Used
 * for the legacy `/digest/{week}` redirect and the email cron.
 */
export const DEFAULT_DIGEST_STATE = 'MI';
/**
 * States the warming cron pre-assembles each week so a real visitor never
 * eats the cold ~40s build. Michigan first: it populates the national
 * vote/bill/meaning caches every other state then reuses, so the rest only
 * pay their delegation + FEC lookups. This is the deliberate pilot set
 * (MI + high-population states); widen it as the rollout expands.
 */
export const DIGEST_WARM_STATES = [
  'MI',
  'CA',
  'TX',
  'FL',
  'NY',
  'PA',
  'IL',
  'OH',
  'GA',
  'NC',
] as const;
/** A finished week's records don't change; cache the assembled issue for 30 days. */
const ISSUE_TTL_SECONDS = 30 * 24 * 60 * 60;
/** But Congress.gov can publish a vote a day or two late, so look again at first. */
const RECENT_ISSUE_TTL_SECONDS = 6 * 60 * 60;
const RECENT_DAYS = 4;
/** A week's bills are read once and kept until the week leaves the 12-week archive. */
const ARCHIVE_BILLS_TTL_SECONDS = 100 * 24 * 60 * 60;
/** An empty Senate list is believable only this soon after a Congress begins. */
const NEW_CONGRESS_DAYS = 45;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_BILLS = 15;
const BILL_PAGE_SIZE = 250;
const BILL_PAGE_CONCURRENCY = 6;
/** More than a whole Congress of bills (about 70 pages). */
const MAX_BILL_PAGES = 100;
/** Look further back in the vote list for older archive weeks. */
const VOTE_LOOKBACK_BASE = 60;
const VOTE_LOOKBACK_PER_WEEK = 30;
const VOTE_LOOKBACK_MAX = 250;

const BILL_SLUGS: Record<string, string> = {
  hr: 'house-bill',
  s: 'senate-bill',
  hjres: 'house-joint-resolution',
  sjres: 'senate-joint-resolution',
  hconres: 'house-concurrent-resolution',
  sconres: 'senate-concurrent-resolution',
  hres: 'house-resolution',
  sres: 'senate-resolution',
};

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function weeksAgo(weekStart: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - weekStart.getTime()) / (7 * 24 * 60 * 60 * 1000)));
}

/** Everything known about the people who held the state's seats that week. */
interface WeekDelegation {
  members: DigestDelegationMember[];
  /** A member's House district in a given Congress. */
  districtIn: (bioguideId: string, congress: number) => string | undefined;
}

function toDigestVote(
  vote: StandardizedVote,
  delegation: WeekDelegation,
  state: string
): DigestVote {
  const delegationPositions = vote.memberVotes
    .filter(m => m.state === state)
    .map(m => ({
      bioguideId: m.bioguideId,
      name: m.name,
      party: m.party,
      district:
        vote.chamber === 'House' ? delegation.districtIn(m.bioguideId, vote.congress) : undefined,
      position: m.position,
      ...(m.votedFor ? { votedFor: m.votedFor } : {}),
    }))
    .sort((a, b) => (a.district ?? '0').localeCompare(b.district ?? '0', 'en', { numeric: true }));

  const candidates = countCandidates(vote.memberVotes);
  const { yea, nay, present } = vote.totals;
  const isQuorumCall = yea + nay === 0 && present > 0 && candidates.length === 0;

  return {
    voteId: vote.voteId,
    chamber: vote.chamber,
    date: vote.date,
    question: vote.question,
    result: vote.result,
    yeas: yea,
    nays: nay,
    ...(candidates.length > 0 ? { candidates } : {}),
    ...(isQuorumCall ? { present } : {}),
    bill: vote.bill
      ? {
          billId: `${vote.bill.congress}-${vote.bill.type.toLowerCase()}-${vote.bill.number}`,
          title: vote.bill.title,
        }
      : undefined,
    sourceUrl: vote.sourceUrl,
    delegationPositions,
  };
}

interface WeekRolls {
  /** The week's roll calls, newest first. */
  rolls: StandardizedVote[];
  /** One earlier roll call per chamber of a past Congress: who served then. */
  rosterRolls: StandardizedVote[];
  /** Chambers where some or all of the week's roll calls did not load. */
  incomplete: Array<'House' | 'Senate'>;
  /** True when a load failed and there is no vote to show: we can't say there were none. */
  failed: boolean;
  /** False when a later look could find more than this one did. */
  settled: boolean;
}

async function fetchWeekRolls(range: WeekRange, congresses: number[]): Promise<WeekRolls> {
  const now = new Date();
  const lookback = Math.min(
    VOTE_LOOKBACK_MAX,
    VOTE_LOOKBACK_BASE + VOTE_LOOKBACK_PER_WEEK * weeksAgo(range.start, now)
  );
  const isPast = congresses.every(c => c < getCurrentCongressNumber(now));
  const inWeek = (vote: { date: string }) => isInWeek(range, vote.date);
  const beforeWeek = (vote: { date: string }) => Date.parse(vote.date) < range.start.getTime();

  const parts = await Promise.all(
    congresses.flatMap(congress => [
      (async () => {
        const house = { chamber: 'House' as const, loaded: false, settled: false };
        try {
          const { rolls, missing, settled } = await batchVotingService.getHouseRollCallsFor(
            congress,
            list => {
              const week = list.filter(inWeek);
              return week.length === 0 && isPast ? list.filter(beforeWeek).slice(0, 1) : week;
            }
          );
          return { ...house, rolls, loaded: missing === 0, settled };
        } catch {
          return { ...house, rolls: [] };
        }
      })(),
      (async () => {
        const day = getCurrentCongressNumber(range.end) === congress ? range.end : range.start;
        const rolls = await batchVotingService
          .getSenateChamberRollCalls(congress, getCurrentSessionNumber(day), lookback)
          .catch(() => []);
        const age = (now.getTime() - getCongressDateRange(congress).start.getTime()) / MS_PER_DAY;
        const loaded = rolls.length > 0 || age < NEW_CONGRESS_DAYS;
        const week = rolls.filter(inWeek);
        return {
          chamber: 'Senate' as const,
          rolls: week.length === 0 && isPast ? rolls.filter(beforeWeek).slice(0, 1) : week,
          loaded,
          settled: loaded,
        };
      })(),
    ])
  );

  const all = parts.flatMap(part => part.rolls);
  const rolls = all.filter(inWeek).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return {
    rolls,
    rosterRolls: all.filter(vote => !inWeek(vote)),
    incomplete: [...new Set(parts.filter(part => !part.loaded).map(part => part.chamber))],
    failed: rolls.length === 0 && parts.some(part => !part.loaded),
    settled: parts.every(part => part.settled),
  };
}

interface CongressBillListItem {
  number: string;
  title: string;
  type: string;
  congress: number;
  introducedDate?: string;
  latestAction?: { actionDate?: string; text?: string };
}

interface WeekBills {
  bills: DigestBill[];
  failed: boolean;
  /** False when part of the list did not load: show it, but ask again. */
  settled: boolean;
}

/**
 * The bills that got furthest, of those whose latest action was in the week.
 * At most MAX_BILLS of what can be hundreds: a selection, never a count.
 */
async function fetchWeekBills(
  weekStart: Date,
  weekEnd: Date,
  congresses: number[],
  ttlSeconds: number
): Promise<WeekBills> {
  const parts = await Promise.all(
    congresses.map(async (congress): Promise<WeekBills> => {
      let settled = true;
      try {
        // The same for every state, so it is read once per week.
        const bills = await cachedFetch<DigestBill[]>(
          `digest:week-bills:v1:${congress}:${isoDate(weekStart)}`,
          async () => {
            const read = await fetchCongressBills(weekStart, weekEnd, congress);
            settled = read.complete;
            return furthestBills(read.bills);
          },
          ttlSeconds,
          () => settled
        );
        return { bills, failed: bills.length === 0 && !settled, settled };
      } catch (error) {
        logger.warn('Digest bills fetch failed', {
          congress,
          error: error instanceof Error ? error.message : String(error),
        });
        return { bills: [], failed: true, settled: false };
      }
    })
  );
  const bills = await attachBillSummaries(furthestBills(parts.flatMap(part => part.bills)));
  return {
    bills,
    failed: bills.length === 0 && parts.some(part => part.failed),
    settled: parts.every(part => part.settled),
  };
}

/**
 * Read a past week's bills into the shared cache. They take 24 to 51 s from
 * Congress.gov, too long for the first visitor to an older issue.
 */
export async function warmWeekBills(weekId: string): Promise<boolean> {
  const range = parseWeekId(weekId);
  if (!range || !isCompleteWeek(weekId)) return false;
  const { settled } = await fetchWeekBills(
    range.start,
    range.end,
    congressesInWeek(range),
    ARCHIVE_BILLS_TTL_SECONDS
  );
  return settled;
}

function furthestBills(bills: DigestBill[]): DigestBill[] {
  return orderBills(bills)
    .slice(0, MAX_BILLS)
    .map(({ stage: _, ...bill }) => bill);
}

/**
 * Every bill whose latest action fell in the week. Congress.gov can't filter by
 * action date, but a bill is always updated on or after its latest action, so
 * reading everything updated since the week began misses none.
 * Throws when the first page can't be read.
 */
async function fetchCongressBills(
  weekStart: Date,
  weekEnd: Date,
  congress: number
): Promise<{ bills: DigestBill[]; complete: boolean }> {
  const apiKey = process.env.CONGRESS_API_KEY;
  if (!apiKey) throw new Error('CONGRESS_API_KEY is not set');

  const startIso = isoDate(weekStart);
  const endIso = isoDate(weekEnd);

  const readPage = async (page: number) => {
    const url =
      `https://api.congress.gov/v3/bill/${congress}?limit=${BILL_PAGE_SIZE}` +
      `&offset=${page * BILL_PAGE_SIZE}&sort=updateDate+asc` +
      `&fromDateTime=${startIso}T00:00:00Z&format=json`;
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url, {
          headers: { 'X-API-Key': apiKey },
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error(`Congress.gov answered ${response.status}`);
        return (await response.json()) as {
          bills?: CongressBillListItem[];
          pagination?: { count?: number };
        };
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
  };

  const first = await readPage(0);
  const pageCount = Math.ceil((first.pagination?.count ?? 0) / BILL_PAGE_SIZE);
  const items = [...(first.bills ?? [])];
  let complete = pageCount <= MAX_BILL_PAGES;
  for (let page = 1; page < Math.min(pageCount, MAX_BILL_PAGES); page += BILL_PAGE_CONCURRENCY) {
    const wave = Array.from(
      { length: Math.min(BILL_PAGE_CONCURRENCY, Math.min(pageCount, MAX_BILL_PAGES) - page) },
      (_, i) => readPage(page + i).catch(() => null)
    );
    for (const result of await Promise.all(wave)) {
      if (result?.bills) items.push(...result.bills);
      else complete = false;
    }
  }

  // A bill updated while we read can appear on two pages.
  const bills = new Map<string, DigestBill>();
  for (const b of items) {
    const action = b.latestAction?.actionDate;
    if (!action || action < startIso || action > endIso) continue;
    const type = b.type.toLowerCase();
    const slug = BILL_SLUGS[type];
    const billId = `${b.congress}-${type}-${b.number}`;
    bills.set(billId, {
      billId,
      congress: b.congress,
      type: b.type,
      number: b.number,
      title: b.title,
      latestActionDate: action,
      latestActionText: b.latestAction?.text ?? '',
      introducedDate: b.introducedDate,
      congressDotGovUrl: slug
        ? `https://www.congress.gov/bill/${b.congress}th-congress/${slug}/${b.number}`
        : undefined,
    });
  }
  return { bills: [...bills.values()], complete };
}

/**
 * Attach plain-language summaries already cached by the summary pipeline
 * (keys are the canonical `${congress}-${type}-${number}` billId — verified
 * against live cache contents 2026-07-07). Read-only: bills without a
 * cached summary simply carry none — the digest never triggers generation.
 */
async function attachBillSummaries(bills: DigestBill[]): Promise<DigestBill[]> {
  if (bills.length === 0) return bills;
  try {
    const cacheIds = bills.map(b => b.billId);
    const summaries = await BillSummaryCache.getBatchSummaries(cacheIds);
    return bills.map((bill, i) => {
      const summary = summaries.get(cacheIds[i] ?? '');
      if (!summary?.whatItDoes) return bill;
      return {
        ...bill,
        aiSummary: {
          whatItDoes: summary.whatItDoes,
          confidence: summary.confidence,
          source: summary.source,
          lastUpdated: summary.lastUpdated,
        },
      };
    });
  } catch (error) {
    logger.warn('Digest bill summaries unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return bills;
  }
}

/**
 * Filings are a secondary section, so they must never dominate assembly.
 * Two guards: fetch in small concurrent waves (a 54-member delegation's
 * calls sit under the shared 60/min wall, so this is latency- not
 * rate-bound), and cap each call — normal FEC latency is well under a
 * second, but a call that hangs to the service's 30s timeout would stall
 * its whole wave, which is what turned a big-state cold load into ~68s.
 */
const FILING_FETCH_CONCURRENCY = 6;
const FILING_CALL_TIMEOUT_MS = 8000;

/** Resolve to `fallback` if `p` hasn't settled within `ms`; clears its timer. */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

async function fetchWeekFilings(
  weekStart: Date,
  weekEnd: Date,
  delegation: DigestDelegationMember[]
): Promise<{ filings: DigestFiling[]; failed: boolean; incomplete: boolean }> {
  const start = isoDate(weekStart);
  const end = isoDate(weekEnd);
  // Only members we can map to an FEC id are worth a call.
  const targets = delegation.flatMap(member => {
    const fecId = getFECIdFromBioguide(member.bioguideId);
    return fecId ? [{ member, fecId }] : [];
  });

  const filings: DigestFiling[] = [];
  let errors = 0;

  for (let i = 0; i < targets.length; i += FILING_FETCH_CONCURRENCY) {
    const wave = targets.slice(i, i + FILING_FETCH_CONCURRENCY);
    const settled = await Promise.all(
      wave.map(async ({ member, fecId }) => {
        // null = call errored OR blew the per-call cap; either way, skip it.
        const records = await withTimeout(
          fecApiService.getFilingsByDateRange(fecId, start, end).catch(() => null),
          FILING_CALL_TIMEOUT_MS,
          null
        );
        return records ? { member, records } : null;
      })
    );
    for (const result of settled) {
      if (!result) {
        errors++;
        continue;
      }
      for (const record of result.records) {
        if (!record.receipt_date) continue;
        filings.push({
          fileNumber: record.file_number,
          committeeId: record.committee_id,
          committeeName: record.committee_name ?? undefined,
          bioguideId: result.member.bioguideId,
          memberName: result.member.name,
          party: result.member.party,
          chamber: result.member.chamber,
          formType: record.form_type ?? undefined,
          reportType: record.report_type_full ?? record.report_type ?? undefined,
          receiptDate: record.receipt_date,
          coverageStart: record.coverage_start_date ?? undefined,
          coverageEnd: record.coverage_end_date ?? undefined,
          totalReceipts: record.total_receipts ?? undefined,
          totalDisbursements: record.total_disbursements ?? undefined,
          fecUrl: `https://www.fec.gov/data/filings/?file_number=${record.file_number}`,
        });
      }
    }
  }

  filings.sort((a, b) => b.receiptDate.localeCompare(a.receiptDate));
  // With a member unread and nothing to show, we can't say nothing was filed.
  return { filings, failed: errors > 0 && filings.length === 0, incomplete: errors > 0 };
}

/**
 * Who held the state's seats during the week. That is today's roster plus
 * anyone who voted that week and has left since. For a Congress that has ended,
 * today's roster is the wrong one, so it is whoever its roll calls name.
 * Null when the roster can't be read.
 */
async function fetchDelegation(
  state: string,
  congresses: number[],
  rolls: StandardizedVote[]
): Promise<WeekDelegation | null> {
  const roster = await RepresentativesCoreService.getRepresentativesByState(state);
  if (roster.length === 0) return null;

  const voters = new Map<string, { chamber: 'House' | 'Senate'; name: string; party: string }>();
  for (const vote of rolls) {
    for (const m of vote.memberVotes) {
      if (m.state === state && m.bioguideId && !voters.has(m.bioguideId)) {
        voters.set(m.bioguideId, { chamber: vote.chamber, name: m.name, party: m.party });
      }
    }
  }

  const people = new Map<string, EnhancedRepresentative>(roster.map(r => [r.bioguideId, r]));
  const gone = [...voters.keys()].filter(id => !people.has(id));
  const found = await Promise.all(gone.map(id => getEnhancedRepresentative(id).catch(() => null)));
  for (const rep of found) if (rep) people.set(rep.bioguideId, rep);

  const districtIn = (bioguideId: string, congress: number) => {
    const rep = people.get(bioguideId);
    const term = rep?.terms?.find(t => t.congress === String(congress) && t.chamber === 'House');
    return term?.district ?? (rep?.chamber === 'House' ? rep.district : undefined);
  };

  const congress = congresses[congresses.length - 1] ?? getCurrentCongressNumber();
  const usesRoster = congress === getCurrentCongressNumber() || voters.size === 0;
  const ids = new Set([...(usesRoster ? roster.map(r => r.bioguideId) : []), ...voters.keys()]);
  const members = [...ids]
    .flatMap((bioguideId): DigestDelegationMember[] => {
      const rep = people.get(bioguideId);
      const voter = voters.get(bioguideId);
      const chamber = usesRoster ? (rep?.chamber ?? voter?.chamber) : voter?.chamber;
      if (!chamber) return [];
      return [
        {
          bioguideId,
          name: rep?.name ?? voter?.name ?? bioguideId,
          party: rep?.party ?? voter?.party ?? '',
          chamber,
          district: chamber === 'House' ? districtIn(bioguideId, congress) : undefined,
        },
      ];
    })
    .sort((a, b) => {
      if (a.chamber !== b.chamber) return a.chamber === 'Senate' ? -1 : 1;
      return (a.district ?? '0').localeCompare(b.district ?? '0', 'en', { numeric: true });
    });
  return { members, districtIn };
}

function issueCacheKey(stateCode: string, weekId: string): string {
  return `digest:issue:v8:${stateCode}:${weekId}`;
}

/**
 * Read an already-assembled issue straight from cache — no upstream
 * assembly, so it's safe on fast/high-traffic surfaces (the digest index
 * hero) that must never pay the cold build. Returns null on a cache miss;
 * the warming cron keeps the featured week populated in production.
 */
export async function getCachedDigestIssue(
  state: string,
  weekId: string
): Promise<DigestIssue | null> {
  if (!isValidStateCode(state)) return null;
  const stateCode = state.toUpperCase();
  const range = parseWeekId(weekId);
  if (!range || !isCompleteWeek(weekId)) return null;

  const base = await getRedisCache()
    .get<DigestIssue>(issueCacheKey(stateCode, weekId))
    .catch(() => null);
  if (!base) return null;

  const votes = await attachCachedVoteMeanings(base.votes);
  return { ...base, votes };
}

/**
 * Assemble (or read from cache) the digest issue for one state and a
 * complete ISO week. Returns null for invalid state codes, malformed ids,
 * and weeks that haven't finished yet.
 *
 * The cached base carries no AI vote meanings — generating them means many
 * LLM calls, which on the render path blows the function timeout (a cold
 * week was a 504 in production). Instead the base assembles fast (votes,
 * bills, filings) and meanings are attached afterward: cache-only on the
 * render path, or generated when `generateMeanings` is set (the crons).
 * Meanings cache per-voteId for a year and are shared across states, so a
 * week generated once — by warming or the email cron — reads back instantly
 * for every state and every later visit.
 */
export async function getDigestIssue(
  state: string,
  weekId: string,
  opts: { generateMeanings?: boolean } = {}
): Promise<DigestIssue | null> {
  if (!isValidStateCode(state)) return null;
  const stateCode = state.toUpperCase();
  const stateName = getStateName(stateCode);
  if (!stateName) return null;

  const range = parseWeekId(weekId);
  if (!range || !isCompleteWeek(weekId)) return null;

  const congresses = congressesInWeek(range);
  const freshness = await Promise.all(congresses.map(c => getSenateVoteFreshness(c)));
  const mayChange =
    Date.now() - range.end.getTime() < RECENT_DAYS * MS_PER_DAY ||
    // Senate votes we know of but don't hold yet may belong to this week.
    freshness.some(
      f => f?.missing && f.missing.recordIssueDate >= range.start.toISOString().slice(0, 10)
    );
  const ttl = mayChange ? RECENT_ISSUE_TTL_SECONDS : ISSUE_TTL_SECONDS;
  let settled = false;
  const base = await cachedFetch<DigestIssue | null>(
    // v8: v7 read only the newest 250 bills, so past weeks lost theirs.
    // v7: v6 could hold a failed House load as "no votes".
    // v6: base issue no longer bakes in AI meanings (attached at read time
    // from the national per-voteId cache). Vote-meaning and bill-summary
    // caches stay national — shared across every state, which is what keeps
    // per-state assembly cheap. Bump on shape changes to regenerate.
    issueCacheKey(stateCode, weekId),
    async () => {
      const [week, billResult] = await Promise.all([
        fetchWeekRolls(range, congresses),
        fetchWeekBills(range.start, range.end, congresses, ttl),
      ]);

      const delegation = await fetchDelegation(stateCode, congresses, [
        ...week.rolls,
        ...week.rosterRolls,
      ]);
      if (!delegation) {
        // Without the delegation there is no issue worth publishing.
        logger.error('Digest assembly aborted — empty delegation', new Error('no delegation'), {
          state: stateCode,
        });
        return null;
      }
      const filingResult = await fetchWeekFilings(range.start, range.end, delegation.members);

      const unavailable: DigestIssue['unavailable'] = [];
      if (week.failed) unavailable.push('votes');
      if (billResult.failed) unavailable.push('bills');
      if (filingResult.failed) unavailable.push('filings');
      settled =
        week.settled && billResult.settled && unavailable.length === 0 && !filingResult.incomplete;

      // A fully-failed issue must not cache for 30 days — null is never
      // cached by cachedFetch, so the next request retries upstream.
      if (unavailable.length === 3) {
        logger.error('Digest assembly failed — all sections unavailable', new Error('all failed'));
        return null;
      }

      return {
        weekId,
        weekStart: range.start.toISOString(),
        weekEnd: range.end.toISOString(),
        state: stateCode,
        stateName,
        delegation: delegation.members,
        votes: week.rolls.map(vote => toDigestVote(vote, delegation, stateCode)),
        bills: billResult.bills,
        filings: filingResult.filings,
        unavailable,
        ...(!filingResult.failed && filingResult.incomplete ? { filingsIncomplete: true } : {}),
        ...(!week.failed && week.incomplete.length > 0 ? { votesIncomplete: week.incomplete } : {}),
        generatedAt: new Date().toISOString(),
      };
    },
    ttl,
    // Shown once, then asked for again: a gap must not stay for 30 days.
    () => settled
  );

  if (!base) return null;

  // Attach meanings outside the base cache: generate (crons) or read-only
  // (render path). Either way each vote ends up with its cached meaning or
  // none, and the base issue stays reusable across states.
  const votes = opts.generateMeanings
    ? await attachVoteMeanings(base.votes)
    : await attachCachedVoteMeanings(base.votes);
  return { ...base, votes };
}
