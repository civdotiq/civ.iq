/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Record Card Data Composition (server-side)
 *
 * Assembles every section of the Incumbent Record Card from existing
 * services via direct imports — no internal HTTP. Each section resolves
 * independently and is null on failure so the UI renders its designed
 * empty state; a missing FEC filing must never surface as "$0".
 *
 * All values are facts from government records. Percentages are simple
 * shares of FEC-reported totals; comparisons come from chamber baselines
 * (see chamber-baselines.ts). No AI text on this card.
 */

import { currentFederalFiscalYear } from '@/lib/helpers/federal-fiscal-year';
import { getEnhancedRepresentative } from '@/features/representatives/services/congress.service';
import type { EnhancedRepresentative } from '@/types/representative';
import { batchVotingService } from '@/features/representatives/services/batch-voting-service';
import { trackVoteLoad } from '@/features/representatives/services/vote-load';
import {
  getChamberBaselines,
  type ChamberBaselines,
  type MemberVoteStats,
} from '@/lib/intelligence/analyzers/chamber-baselines';
import { getCurrentCongressNumber } from '@/lib/data/congressional-constants';
import { getGeneralElectionDay, nextGeneralElectionYear } from '@/lib/data/election-dates';
import {
  getVoterRegistration2026,
  summarizeRegistrationDeadline,
} from '@/lib/data/voter-registration';
import { raceId2026 as buildRaceId2026 } from '@/lib/elections/race-id';
import { aggregateFinanceDataFromAggregates } from '@/lib/fec/finance-aggregator';
import { fecApiService } from '@/lib/fec/fec-api-service';
import { getCurrentElectionCycle } from '@/lib/fec/election-cycle';
import { validateFECMapping } from '@/lib/api/finance-helpers';
import {
  cachedStaleWhileRevalidate,
  refreshStaleWhileRevalidate,
  type SwrOptions,
} from '@/services/cache/unified-cache.service';
import { getDistrictSpending, getStateSpendingTotal } from '@/lib/services/spending.service';
import { censusCongressionalDistrictCode } from '@/lib/data/us-states';
import logger from '@/lib/logging/simple-logger';
import { getLegislationRollup, type LegislationRollup } from './legislation-rollup';
import { writeMoneyIndexEntry } from './money-index';

// ── Types ────────────────────────────────────────────────────────────

export interface RecordCardMember {
  bioguideId: string;
  name: string;
  party: string;
  state: string;
  district?: string;
  chamber: 'House' | 'Senate';
  imageUrl?: string;
  /** First year of continuous service (earliest term start). */
  inOfficeSince: string | null;
  /** 1-based term count ("6th term"). */
  termNumber: number;
  /** Senate class (1–3) when known. */
  senateClass?: number;
  /** Next general election year for this seat, from term-end date math. */
  nextElectionYear: number | null;
  /** True when the seat is on the next general-election ballot. */
  onNextBallot: boolean;
  /** Election day (e.g. "Nov 3, 2026") for the next election year. */
  electionDayLabel: string | null;
  /** 'retired' etc. when congressional-vacancies data flags a status. */
  status?: string;
  statusDetail?: string;
  /** Main committees only; subcommittee assignments are counted, not listed. */
  committees: Array<{ name: string; id?: string }>;
  subcommitteeCount: number;
  currentCongress: number;
}

export interface VotingSection {
  /** This member's stats from the chamber sweep. */
  stats: MemberVoteStats;
  /** Roll calls analyzed (the member's personal denominator is stats.appearances). */
  rollCallsAnalyzed: number;
  fullCoverage: boolean;
  /** e.g. "119th Congress to date". */
  coverageLabel: string;
  medianMissedPct: number | null;
  /** Median alignment for this member's party. */
  medianPartyAlignmentPct: number | null;
  partyLabel: 'Democratic' | 'Republican' | null;
  dataAsOf: string;
  methodology: string;
}

export interface MoneySection {
  cycle: number;
  totalRaised: number;
  /** Dollar shares of totalRaised, 0–100; null when the input is missing. */
  smallDonorPct: number | null;
  pacPct: number | null;
  largeIndividualPct: number | null;
  inStatePct: number | null;
  outOfStatePct: number | null;
  topSectors: Array<{ sector: string; amount: number }>;
  fecCandidateId: string;
  /** When these totals were fetched from the FEC. */
  dataAsOf: string;
  /**
   * End of the latest FEC report period in totalRaised (YYYY-MM-DD). Senators
   * not on the ballot file semiannually, so this can trail House members by a
   * quarter. Absent on cache entries written before this field existed.
   */
  coverageEnd?: string | null;
}

/**
 * Why `money` is null. 'none' = the FEC answered and the member has no
 * receipts this cycle (or no FEC id); 'unavailable' = the FEC could not be
 * reached (usually a 429). The card must never show one as the other.
 */
export type MoneyStatus = 'ok' | 'none' | 'unavailable';

export interface DistrictMoneySection {
  /** 'district' for House members; 'state' (statewide) for senators. */
  scope: 'district' | 'state';
  totalSpending: number;
  fiscalYear: number;
  /** District id ("MI-06") or state postal code ("MI") per scope. */
  areaId: string;
}

export interface KeyVote {
  voteId: string;
  date: string;
  question: string;
  position: string;
  result: string;
  /** Canonical bill slug for BillLink, e.g. "hr4312-119". */
  billId?: string;
  billNumber?: string;
  billTitle?: string;
}

/**
 * STOCK Act disclosure counts, mirroring the stock-trades tab's semantics:
 * parsed transactions and unparseable paper filings are never conflated.
 * Coverage is the House Clerk index for the last 5 years, not one Congress.
 */
export interface PtrSection {
  /** Individual transactions parsed from electronic PTR filings. */
  transactions: number;
  /** Paper (scanned) PTR filings that cannot be machine-read. */
  paperFilings: number;
  coverageYears: number;
}

export interface RecordCardData {
  member: RecordCardMember;
  legislation: LegislationRollup | null;
  voting: VotingSection | null;
  money: MoneySection | null;
  moneyStatus: MoneyStatus;
  districtMoney: DistrictMoneySection | null;
  keyVotes: KeyVote[];
  /** Some recent votes failed to load, so `keyVotes` may skip one. */
  keyVotesIncomplete: boolean;
  /** null = lookup failed (omit the line); zeros are true absences. */
  ptr: PtrSection | null;
  generatedAt: string;
}

// ── Member framing ───────────────────────────────────────────────────

export { getGeneralElectionDay as electionDay } from '@/lib/data/election-dates';

function ordinal(n: number): string {
  const rem10 = n % 10;
  const rem100 = n % 100;
  if (rem10 === 1 && rem100 !== 11) return `${n}st`;
  if (rem10 === 2 && rem100 !== 12) return `${n}nd`;
  if (rem10 === 3 && rem100 !== 13) return `${n}rd`;
  return `${n}th`;
}

export function termOrdinal(termNumber: number): string {
  return `${ordinal(termNumber)} term`;
}

// ── Section fetchers (each fails to null, never to fake data) ────────

async function fetchVotingSection(
  bioguideId: string,
  chamber: 'House' | 'Senate',
  party: string
): Promise<VotingSection | null> {
  let baselines: ChamberBaselines | null = null;
  try {
    baselines = await getChamberBaselines(chamber);
  } catch (error) {
    logger.warn('Record card: baselines read failed', { bioguideId, error });
  }
  if (!baselines) return null;

  const stats = baselines.members[bioguideId];
  if (!stats) return null;

  const p = party.trim().toUpperCase();
  const partyLabel = p.startsWith('D') ? 'Democratic' : p.startsWith('R') ? 'Republican' : null;
  const medianPartyAlignmentPct =
    partyLabel === 'Democratic'
      ? baselines.medianAlignmentByParty.Democratic
      : partyLabel === 'Republican'
        ? baselines.medianAlignmentByParty.Republican
        : null;

  return {
    stats,
    rollCallsAnalyzed: baselines.rollCallsAnalyzed,
    fullCoverage: baselines.fullCoverage,
    coverageLabel: baselines.coverageLabel ?? '',
    medianMissedPct: baselines.medianMissedPct,
    medianPartyAlignmentPct,
    partyLabel,
    dataAsOf: baselines.dataAsOf,
    methodology: baselines.methodology,
  };
}

// FEC totals move with monthly and quarterly filings. A cold ISR render reads
// this Redis copy instead of making ~6 FEC calls against a 60/min key.
const MONEY_SWR: SwrOptions = {
  freshMs: 24 * 60 * 60 * 1000,
  maxStaleMs: 30 * 24 * 60 * 60 * 1000,
  source: 'fec',
};

// Visitor reads treat any cached money section as fresh for its whole Redis
// life, so page traffic never makes FEC calls. Otherwise every view of an
// entry older than 24h fired a background refresh at live priority; those
// hit the 60/min shared key, failed with 429s (~600/day), and ate the budget
// the warm-record-money cron needs. Only the cron refreshes (MONEY_SWR).
// A true cache miss still computes inline.
const MONEY_VISITOR_SWR: SwrOptions = {
  ...MONEY_SWR,
  freshMs: MONEY_SWR.maxStaleMs,
};

function moneyCacheKey(candidateId: string, cycle: number): string {
  return `record-card:money:v1:${candidateId}:${cycle}`;
}

/**
 * The FEC answered with totals but a breakdown came back empty. The FEC
 * service turns a throttled breakdown call into [], so this is usually a
 * 429, not a real absence. The partial section is safe to render (nothing is
 * invented) but must not be cached as the member's record.
 */
class IncompleteMoneyError extends Error {
  constructor(readonly partial: MoneySection) {
    super('FEC money breakdowns incomplete');
  }
}

/** Throws on FEC errors; resolves null only when the FEC reports no receipts. */
async function computeMoneySection(
  candidateId: string,
  cycle: number,
  state: string
): Promise<MoneySection | null> {
  const [finance, bySize] = await Promise.all([
    aggregateFinanceDataFromAggregates(candidateId, cycle, state),
    fecApiService.getContributionsBySize(candidateId, cycle),
  ]);

  if (!finance || !finance.totalRaised || finance.totalRaised <= 0) return null;

  const total = finance.totalRaised;
  // FEC schedule_a/by_size: bucket floor 0 is the <=$200 small-donor bucket.
  const smallBucket = bySize.find(b => b.size === 0)?.total ?? null;
  const smallDonorPct = smallBucket !== null ? (smallBucket / total) * 100 : null;
  const pacPct =
    typeof finance.pacContributions === 'number' ? (finance.pacContributions / total) * 100 : null;
  const largeIndividualPct =
    smallBucket !== null && typeof finance.individualContributions === 'number'
      ? (Math.max(0, finance.individualContributions - smallBucket) / total) * 100
      : null;

  const home = finance.geographicBreakdown.find(g => g.isHomeState);
  const inStatePct = home ? home.percentage : null;
  const outOfStatePct = inStatePct !== null ? 100 - inStatePct : null;

  const topSectors = finance.industryBreakdown
    .slice(0, 3)
    .map(i => ({ sector: i.industry, amount: i.amount }));

  const section: MoneySection = {
    cycle,
    totalRaised: total,
    smallDonorPct,
    pacPct,
    largeIndividualPct,
    inStatePct,
    outOfStatePct,
    topSectors,
    fecCandidateId: candidateId,
    dataAsOf: finance.lastUpdated,
    coverageEnd: finance.coverageEndDate ?? null,
  };

  const complete =
    bySize.length > 0 &&
    finance.geographicBreakdown.length > 0 &&
    finance.industryBreakdown.length > 0;
  if (!complete) throw new IncompleteMoneyError(section);
  return section;
}

type MoneyResult = { money: MoneySection | null; moneyStatus: MoneyStatus };

async function fetchMoneySection(bioguideId: string, state: string): Promise<MoneyResult> {
  const mapping = validateFECMapping(bioguideId);
  if (!mapping.success) return { money: null, moneyStatus: 'none' };
  const candidateId = mapping.mapping.fecId;
  const cycle = getCurrentElectionCycle();

  try {
    const { data } = await cachedStaleWhileRevalidate(
      moneyCacheKey(candidateId, cycle),
      () => computeMoneySection(candidateId, cycle, state),
      MONEY_VISITOR_SWR
    );
    return data ? { money: data, moneyStatus: 'ok' } : { money: null, moneyStatus: 'none' };
  } catch (error) {
    if (error instanceof IncompleteMoneyError) return { money: error.partial, moneyStatus: 'ok' };
    logger.warn('Record card: money section failed', { bioguideId, error });
    return { money: null, moneyStatus: 'unavailable' };
  }
}

/**
 * Refresh one member's cached money section for the warming cron. Throws on
 * FEC errors so the cron stops its slice; an incomplete result is reported,
 * not cached.
 */
export async function warmRecordCardMoney(
  bioguideId: string,
  state: string
): Promise<'fresh' | 'refreshed' | 'locked' | 'none' | 'incomplete'> {
  const cycle = getCurrentElectionCycle();
  const mapping = validateFECMapping(bioguideId);
  if (!mapping.success) {
    await indexMoney(bioguideId, cycle, null);
    return 'none';
  }
  const candidateId = mapping.mapping.fecId;
  const key = moneyCacheKey(candidateId, cycle);
  const compute = () => computeMoneySection(candidateId, cycle, state);

  let computed: MoneySection | null = null;
  try {
    const status = await refreshStaleWhileRevalidate(
      key,
      async () => (computed = await compute()),
      MONEY_SWR
    );
    if (status === 'refreshed') {
      await indexMoney(bioguideId, cycle, computed);
    } else if (status === 'fresh') {
      // A fresh entry is served from Redis without an FEC call.
      const { data } = await cachedStaleWhileRevalidate(key, compute, MONEY_SWR);
      await indexMoney(bioguideId, cycle, data);
    }
    return status;
  } catch (error) {
    if (error instanceof IncompleteMoneyError) {
      // Totals are real FEC numbers and the card shows them; only breakdowns are missing.
      await indexMoney(bioguideId, cycle, error.partial);
      return 'incomplete';
    }
    throw error;
  }
}

/** Mirror the card's money headline into the search index; never throws. */
async function indexMoney(
  bioguideId: string,
  cycle: number,
  money: MoneySection | null
): Promise<void> {
  try {
    await writeMoneyIndexEntry(bioguideId, {
      raised: money ? money.totalRaised : null,
      status: money ? 'ok' : 'none',
      cycle,
      coverageEnd: money?.coverageEnd ?? null,
      asOf: new Date().toISOString(),
    });
  } catch (error) {
    logger.warn('Record card: money index write failed', { bioguideId, error });
  }
}

async function fetchDistrictMoneySection(
  state: string,
  district: string | undefined,
  chamber: 'House' | 'Senate'
): Promise<DistrictMoneySection | null> {
  // Both spending queries use the federal fiscal-year window (Oct–Sep).
  const fiscalYear = currentFederalFiscalYear();

  // Senators: statewide place-of-performance total (all award types).
  if (chamber === 'Senate') {
    try {
      const stateTotal = await getStateSpendingTotal(state);
      if (!stateTotal || stateTotal.total <= 0) return null;
      return {
        scope: 'state',
        totalSpending: stateTotal.total,
        fiscalYear,
        areaId: state,
      };
    } catch (error) {
      logger.warn('Record card: state spending failed', { state, error });
      return null;
    }
  }

  if (!district) return null;

  try {
    // Delegate seats (DC, PR...) are district 98 to USASpending, 00 to us.
    const result = await getDistrictSpending(
      state,
      censusCongressionalDistrictCode(state, district)
    );
    // Only the full total. The card says "unavailable" rather than show a part.
    const totalSpending = result.aggregate?.total ?? null;
    if (totalSpending === null || totalSpending <= 0) return null;

    return {
      scope: 'district',
      totalSpending,
      fiscalYear,
      areaId: `${state}-${district.padStart(2, '0')}`,
    };
  } catch (error) {
    logger.warn('Record card: district spending failed', { state, district, error });
    return null;
  }
}

async function fetchKeyVotes(
  bioguideId: string,
  chamber: 'House' | 'Senate',
  congress: number
): Promise<{ keyVotes: KeyVote[]; incomplete: boolean }> {
  const load = trackVoteLoad();
  try {
    // Senate reads come from the cheap mirrored corpus, so a deeper window
    // is free — and needed, since nomination votes (no bill) dominate the
    // Senate's recent roll calls and would starve the substantive filter.
    const votes =
      chamber === 'House'
        ? await batchVotingService.getHouseMemberVotes(
            bioguideId,
            congress,
            undefined,
            20,
            false,
            load.onIncomplete
          )
        : await batchVotingService.getSenateMemberVotes(bioguideId, congress, undefined, 60);

    // Rule-based selection, no editorial judgment: the member's most recent
    // substantive (Yea/Nay) roll calls attached to a bill, preferring final
    // passage questions over procedural rule votes.
    const substantive = votes.filter(
      v => (v.position === 'Yea' || v.position === 'Nay') && v.bill?.title
    );
    const passage = substantive.filter(v => /passage/i.test(v.question));
    const pool = passage.length >= 3 ? passage : substantive;
    const keyVotes = pool.slice(0, 3).map(v => ({
      voteId: v.voteId,
      date: v.date,
      question: v.question,
      position: v.position,
      result: v.result,
      billId: v.bill
        ? `${v.bill.type}${v.bill.number}-${v.bill.congress || congress}`.toLowerCase()
        : undefined,
      billNumber: v.bill ? `${v.bill.type} ${v.bill.number}` : undefined,
      billTitle: v.bill?.title,
    }));
    return { keyVotes, incomplete: !load.isComplete() };
  } catch (error) {
    logger.warn('Record card: key votes failed', { bioguideId, error });
    return { keyVotes: [], incomplete: true };
  }
}

// ── Assembly ─────────────────────────────────────────────────────────

/** Seat/ballot framing from term-end date math (election-year convention:
 *  term ending Jan 2027 → seat on the Nov 2026 ballot). */
export interface BallotStatus {
  bioguideId: string;
  name: string;
  party: string;
  state: string;
  district?: string;
  chamber: 'House' | 'Senate';
  nextElectionYear: number | null;
  onNextBallot: boolean;
  electionDayLabel: string | null;
  /** Vacancy-derived status ('active' unless the seat data says otherwise). */
  status?: string;
  /**
   * True when the member's own FEC registration (Form 2, Statement of
   * Candidacy) covers the next election year. NOT ballot access, and not
   * proof they are running — filers sometimes withdraw or retire.
   * null = no FEC id or lookup failed; we claim nothing either way.
   */
  incumbentFiled: boolean | null;
  /** /elections/[id] race id for the seat's 2026 race, when it is up in 2026. */
  raceId2026: string | null;
  /**
   * One-line voter-registration deadline summary for the member's state,
   * from the hand-verified 2026 corpus. null = state unverified or not
   * covered — the UI says nothing rather than guessing.
   */
  registrationDeadline: string | null;
  /** Official registration page for the member's state, when link-checked. */
  registrationUrl: string | null;
}

function officeAwareFecId(
  fecIds: string[] | undefined,
  chamber: 'House' | 'Senate'
): string | null {
  if (!fecIds?.length) return null;
  const prefix = chamber === 'Senate' ? 'S' : 'H';
  return fecIds.find(id => id.startsWith(prefix)) ?? fecIds[0] ?? null;
}

/** Lightweight ballot status for one member (powers the your-reps ballot box). */
export async function getMemberBallotStatus(bioguideId: string): Promise<BallotStatus | null> {
  const rep = await getEnhancedRepresentative(bioguideId.toUpperCase());
  if (!rep) return null;
  const framing = deriveBallotFraming(rep.currentTerm?.end ?? rep.terms?.[0]?.endYear ?? null);

  // The incumbent's own FEC registration is real data: election_years on
  // /candidate/{id}/ lists the cycles a Form 2 covers. Absence of a filing
  // is NOT evidence of retirement, so null keeps the seats-only framing.
  let incumbentFiled: boolean | null = null;
  if (framing.onNextBallot && framing.nextElectionYear) {
    const fecId = officeAwareFecId(rep.ids?.fec, rep.chamber);
    if (fecId) {
      try {
        const info = await fecApiService.getCandidateInfo(fecId);
        const electionYears = info?.election_years;
        incumbentFiled = Array.isArray(electionYears)
          ? electionYears.includes(framing.nextElectionYear)
          : null;
      } catch {
        incumbentFiled = null;
      }
    }
  }

  const registration = framing.onNextBallot ? getVoterRegistration2026(rep.state) : null;

  return {
    bioguideId: rep.bioguideId,
    name: rep.name,
    party: rep.party,
    state: rep.state,
    district: rep.district,
    chamber: rep.chamber,
    ...framing,
    status: rep.status,
    incumbentFiled,
    raceId2026:
      framing.nextElectionYear === 2026
        ? buildRaceId2026(rep.chamber, rep.state, rep.district ?? null)
        : null,
    registrationDeadline: registration ? summarizeRegistrationDeadline(registration) : null,
    registrationUrl: registration
      ? (registration.registrationUrl ?? registration.infoUrl ?? registration.electionOfficeUrl)
      : null,
  };
}

function deriveBallotFraming(currentTermEnd: string | null | undefined): {
  nextElectionYear: number | null;
  onNextBallot: boolean;
  electionDayLabel: string | null;
} {
  const endYear = currentTermEnd ? parseInt(String(currentTermEnd).slice(0, 4), 10) : NaN;
  const nextElectionYear = Number.isFinite(endYear) ? endYear - 1 : null;

  const onNextBallot = nextElectionYear === nextGeneralElectionYear();

  const electionDayLabel = nextElectionYear
    ? getGeneralElectionDay(nextElectionYear).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : null;

  return { nextElectionYear, onNextBallot, electionDayLabel };
}

export interface RecordCardHeadline {
  legislation: LegislationRollup | null;
  voting: VotingSection | null;
}

/**
 * Headline stats only (bills + votes) for the profile stat band, share cards
 * and the summary API. Same functions as the full card, so the numbers agree
 * with /record — without the FEC, USASpending and PTR fan-out those surfaces
 * never display. The summary used to build the whole card for two fields,
 * which pushed long-tenured members past the 30s function ceiling.
 */
export async function getRecordCardHeadline(
  bioguideId: string,
  /** Pass an already-resolved member to skip the second corpus lookup. */
  resolved?: EnhancedRepresentative | null
): Promise<RecordCardHeadline | null> {
  const rep = resolved ?? (await getEnhancedRepresentative(bioguideId.toUpperCase()));
  if (!rep) return null;

  const [legislation, voting] = await Promise.all([
    getLegislationRollup(rep.bioguideId),
    fetchVotingSection(rep.bioguideId, rep.chamber, rep.party),
  ]);

  return { legislation, voting };
}

export async function getRecordCardData(bioguideId: string): Promise<RecordCardData | null> {
  const rep = await getEnhancedRepresentative(bioguideId.toUpperCase());
  if (!rep) return null;

  const currentCongress = getCurrentCongressNumber();
  const terms = rep.terms ?? [];
  // Terms are sorted most-recent-first; count only same-chamber terms so a
  // House-to-Senate member's Senate term number is honest.
  const chamberTerms = terms.filter(
    t => !t.chamber || t.chamber.toLowerCase().includes(rep.chamber.toLowerCase())
  );
  const inOfficeSince = chamberTerms[chamberTerms.length - 1]?.startYear ?? null;
  const termNumber = Math.max(1, chamberTerms.length);

  const { nextElectionYear, onNextBallot, electionDayLabel } = deriveBallotFraming(
    rep.currentTerm?.end ?? terms[0]?.endYear ?? null
  );

  // The committees array mixes main committees with subcommittee entries
  // whose name is a bare thomas code (e.g. "HSII06" — parent code + 2
  // digits). List mains; count subcommittees.
  const SUBCOMMITTEE_CODE = /^[A-Z]{4,5}\d{2}$/;
  const allCommittees = (rep.committees ?? []).map(c => ({
    name: c.name,
    id: ('id' in c ? (c as { id?: string }).id : undefined) ?? undefined,
  }));
  const mainCommittees = allCommittees.filter(c => !SUBCOMMITTEE_CODE.test(c.name.trim()));
  const subcommitteeCount = allCommittees.length - mainCommittees.length;

  const member: RecordCardMember = {
    bioguideId: rep.bioguideId,
    name: rep.name,
    party: rep.party,
    state: rep.state,
    district: rep.district,
    chamber: rep.chamber,
    imageUrl: rep.imageUrl,
    inOfficeSince,
    termNumber,
    senateClass: rep.currentTerm?.class,
    nextElectionYear,
    onNextBallot,
    electionDayLabel,
    status: rep.status,
    statusDetail: rep.statusDetail,
    committees: mainCommittees,
    subcommitteeCount,
    currentCongress,
  };

  const [legislation, voting, { money, moneyStatus }, districtMoney, votes, ptr] =
    await Promise.all([
      getLegislationRollup(rep.bioguideId),
      fetchVotingSection(rep.bioguideId, rep.chamber, rep.party),
      fetchMoneySection(rep.bioguideId, rep.state),
      fetchDistrictMoneySection(rep.state, rep.district, rep.chamber),
      fetchKeyVotes(rep.bioguideId, rep.chamber, currentCongress),
      fetchPtrSection(rep.bioguideId, rep.chamber),
    ]);

  return {
    member,
    legislation,
    voting,
    money,
    moneyStatus,
    districtMoney,
    keyVotes: votes.keyVotes,
    keyVotesIncomplete: votes.incomplete,
    ptr,
    generatedAt: new Date().toISOString(),
  };
}

/**
 * STOCK Act PTR counts (House Clerk disclosures; House members only).
 * Splits parsed transactions from paper-filing placeholders exactly as the
 * stock-trades tab does — conflating them inflated Dingell's count to 34
 * when the parseable number was far lower.
 */
async function fetchPtrSection(
  bioguideId: string,
  chamber: 'House' | 'Senate'
): Promise<PtrSection | null> {
  if (chamber !== 'House') return null;
  try {
    const { congressTradingMonitor } = await import('@/lib/data-sources/senate-disclosure-service');
    const trades = await congressTradingMonitor.getTradesForRepresentative(bioguideId);
    const paperFilings = trades.filter(t => t.isPaperFiling).length;
    return {
      transactions: trades.length - paperFilings,
      paperFilings,
      // CTM covers electronic filings from 2015 to present, not a 5-year window.
      coverageYears: new Date().getFullYear() - 2015 + 1,
    };
  } catch (error) {
    logger.warn('Record card: PTR lookup failed', { bioguideId, error });
    return null;
  }
}
