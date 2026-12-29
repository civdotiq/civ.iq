/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Phase 3: Unified Data Models - Consistent House & Senate Voting Records
 *
 * This endpoint fetches real voting data with unified JSON structure.
 * - House: Uses Congress.gov API with standardized Vote interface
 * - Senate: Parses official Senate XML feed with bioguide mapping
 * - Both: Return identical Vote objects with consistent field structure
 */

import { isVoteByName } from '@/lib/votes/vote-by-name';
import {
  getCurrentCongressNumber,
  getCurrentSessionNumber,
} from '@/lib/data/congressional-constants';
import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logging/simple-logger';
import type { MemberVoteRecord } from '@/features/representatives/services/batch-voting-service';
import { memberRecordCongress } from '@/features/representatives/utils/former-member';
import { getEnhancedRepresentative } from '@/features/representatives/services/congress.service';
import { cachedFetch, govCache as _govCache } from '@/services/cache';
import {
  senateVoteFreshnessFields,
  type VoteFreshnessFields,
} from '@/features/representatives/services/senate-vote-freshness';
import {
  categorizeVote,
  determineKeyVote,
  getSenateApiVotes,
  type MemberApiVote as Vote,
} from '@/features/representatives/services/member-api-votes';

// Vercel serverless function configuration
export const maxDuration = 30; // 30 seconds for vote enrichment
export const dynamic = 'force-dynamic';

interface VoteResponse {
  votes: Vote[];
  totalResults: number;
  member: {
    bioguideId: string;
    name: string;
    chamber: string;
  };
  dataSource: string;
  success: boolean;
  error?: string;
  /** Senators: how current the stored Senate votes are (read outside the cache). */
  voteFreshness?: VoteFreshnessFields;
  metadata: {
    timestamp: string;
    phase: string;
    crashProof: boolean;
    cached?: boolean;
    backgroundProcessing?: boolean;
    cacheKey?: string;
  };
}

/**
 * Generate Congress.gov URL for a vote
 */
function generateCongressUrl(
  chamber: 'House' | 'Senate',
  congress: string,
  rollNumber: number
): string {
  const congressNum = congress || String(getCurrentCongressNumber());
  const chamberSlug = chamber.toLowerCase() === 'house' ? 'house' : 'senate';

  if (rollNumber && rollNumber > 0) {
    return `https://www.congress.gov/vote/${congressNum}th-congress/${chamberSlug}-vote/${rollNumber}`;
  }

  // Fallback to general votes page
  return `https://www.congress.gov/search?q={"source":["rollcallvote"],"congress":"${congressNum}","chamber":"${chamber.toLowerCase()}"}`;
}

/**
 * Safely determine member chamber with fallback logic
 */
async function getMemberInfo(bioguideId: string): Promise<{
  chamber: 'House' | 'Senate';
  name: string;
  congress: number;
} | null> {
  try {
    // Method 1: Use enhanced representative service
    const enhancedRep = await getEnhancedRepresentative(bioguideId);
    if (enhancedRep?.chamber && enhancedRep?.name) {
      logger.info('Chamber determined from enhanced representative', {
        bioguideId,
        chamber: enhancedRep.chamber,
        name: enhancedRep.name,
      });
      return {
        chamber: enhancedRep.chamber as 'House' | 'Senate',
        name: enhancedRep.name,
        congress: memberRecordCongress(enhancedRep),
      };
    }

    // Method 2: Heuristic fallback based on bioguide ID pattern
    // Senate IDs often start with specific patterns
    const chamber = bioguideId.match(/^[A-Z]\d{6}$/) ? 'House' : 'Senate';

    logger.warn('Using heuristic chamber determination', {
      bioguideId,
      chamber,
      method: 'pattern-matching',
    });

    return {
      chamber,
      name: 'Unknown Representative',
      congress: getCurrentCongressNumber(),
    };
  } catch (error) {
    logger.error('Error determining member info', error as Error, { bioguideId });

    // Ultimate fallback: assume House if we can't determine
    return {
      chamber: 'House',
      name: 'Unknown Representative',
      congress: getCurrentCongressNumber(),
    };
  }
}

/**
 * Optimized Senate votes fetching using batch voting service
 * Provides caching, parallel processing, and <2 second response times
 */
async function getSenateVotes(
  bioguideId: string,
  congress: number,
  limit: number = 10
): Promise<Vote[]> {
  try {
    const votes = await getSenateApiVotes(bioguideId, limit, congress);
    logger.info('Optimized Senate votes retrieved successfully', {
      bioguideId,
      votesCount: votes.length,
      method: 'batch-voting-service',
    });
    return votes;
  } catch (error) {
    logger.error('Error fetching optimized Senate votes', error as Error, { bioguideId });
    return [];
  }
}

/** Some roll calls failed to load: show what there is, but don't keep it. */
class IncompleteVotesError extends Error {
  constructor(readonly votes: Vote[]) {
    super(`Only ${votes.length} votes loaded`);
  }
}

/** Chamber and party counts in the response's shape. */
function voteCounts(
  partyTotals: MemberVoteRecord['partyTotals']
): Pick<Vote, 'total' | 'party_breakdown'> {
  if (!partyTotals) return {};
  const none = { yes: 0, no: 0, not_voting: 0, present: 0 };
  const total = Object.values(partyTotals).reduce(
    (sum, party) => ({
      yes: sum.yes + party.yes,
      no: sum.no + party.no,
      not_voting: sum.not_voting + party.not_voting,
      present: sum.present + party.present,
    }),
    none
  );
  return {
    total,
    party_breakdown: {
      democratic: partyTotals.D ?? none,
      republican: partyTotals.R ?? none,
      ...(partyTotals.I ? { independent: partyTotals.I } : {}),
    },
  };
}

/**
 * A House member's newest votes, with the chamber's counts and the bill title.
 */
async function getHouseVotes(
  bioguideId: string,
  congress: number,
  limit: number = 20,
  bypassCache = false,
  onIncomplete?: () => void
): Promise<Vote[]> {
  try {
    const { batchVotingService } =
      await import('@/features/representatives/services/batch-voting-service');

    const memberVotes = await batchVotingService.getHouseMemberVotes(
      bioguideId,
      congress,
      undefined, // newest votes across both sessions
      limit,
      bypassCache,
      onIncomplete
    );

    return memberVotes.map(vote => {
      const question = vote.question || 'Unknown Question';
      const result = vote.result || 'Unknown';
      const rollNumber = vote.rollCallNumber || 0;
      const billCongress = String(vote.bill?.congress || congress);
      const counts = voteCounts(vote.partyTotals);

      return {
        voteId: vote.voteId,
        bill: {
          number: String(vote.bill?.number || 'N/A'),
          title:
            vote.bill?.title ||
            vote.amendedBillTitle ||
            (isVoteByName(question) ? question : 'Vote without associated bill'),
          congress: billCongress,
          type: vote.bill?.type || 'House Resolution',
          url: vote.bill?.url,
        },
        question,
        result,
        date: vote.date,
        position: vote.position as Vote['position'],
        ...(vote.votedFor ? { votedFor: vote.votedFor } : {}),
        chamber: 'House' as const,
        rollNumber,
        description: question,
        congressUrl: generateCongressUrl('House', billCongress, rollNumber),
        category: categorizeVote(question),
        isKeyVote: determineKeyVote(question, result),
        ...counts,
        metadata: {
          source: 'house-congress-api' as const,
          confidence: counts.total ? ('high' as const) : ('medium' as const),
          processingDate: new Date().toISOString(),
        },
      };
    });
  } catch (error) {
    logger.error('Error fetching House votes', error as Error, { bioguideId });
    return [];
  }
}

/**
 * Main API route handler with crash prevention
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ bioguideId: string }> }
) {
  const startTime = Date.now();
  let bioguideId = '';

  try {
    // Safely extract parameters
    const resolvedParams = await params;
    bioguideId = resolvedParams?.bioguideId?.toUpperCase() || '';

    // Validate bioguide ID
    if (!bioguideId || typeof bioguideId !== 'string') {
      logger.warn('Invalid bioguide ID provided', { bioguideId });
      return NextResponse.json(
        {
          votes: [],
          totalResults: 0,
          member: {
            bioguideId: bioguideId || 'UNKNOWN',
            name: 'Unknown',
            chamber: 'Unknown',
          },
          dataSource: 'validation-error',
          success: false,
          error: 'Invalid bioguide ID',
          metadata: {
            timestamp: new Date().toISOString(),
            phase: 'Phase 3 - Roll-call Enriched (N+1 Pattern)',
            crashProof: true,
          },
        } satisfies VoteResponse,
        { status: 400 }
      );
    }

    logger.info('Votes API called (Phase 1)', { bioguideId });

    // Get member info safely
    const memberInfo = await getMemberInfo(bioguideId);
    if (!memberInfo) {
      logger.warn('Could not determine member info', { bioguideId });
      return NextResponse.json(
        {
          votes: [],
          totalResults: 0,
          member: {
            bioguideId,
            name: 'Unknown Representative',
            chamber: 'Unknown',
          },
          dataSource: 'member-info-error',
          success: false,
          error: 'Could not determine member information',
          metadata: {
            timestamp: new Date().toISOString(),
            phase: 'Phase 3 - Roll-call Enriched (N+1 Pattern)',
            crashProof: true,
          },
        } satisfies VoteResponse,
        { status: 200 }
      );
    }

    const { chamber, name, congress } = memberInfo;
    const { searchParams } = request.nextUrl;
    // NaN would poison the votes cache key below — fall back to the default instead
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '10', 10) || 10, 1), 50);
    const bypassCache =
      searchParams.get('bypassCache') === 'true' || searchParams.get('nocache') === 'true';

    let votes: Vote[] = [];
    let dataSource = '';
    let cached = false;

    // Background processing with aggressive caching for heavy votes endpoint
    // Include Congress and session in cache key so changes in January invalidate stale data
    const currentSession =
      congress === getCurrentCongressNumber()
        ? `${congress}-${getCurrentSessionNumber()}`
        : `${congress}`;
    // v2: holds the bare list, so the cache's own guard refuses to keep an empty
    // one. A failed fetch used to be kept and shown as "no votes" for 15 minutes.
    // v3: v2 could hold a short list, which the CDN would then keep for an hour.
    const cacheKey = `votes:v3:${bioguideId}:${chamber}:${currentSession}:${limit}`;
    let incomplete = false;
    const fetchVotes = async () => {
      if (chamber === 'Senate') return getSenateVotes(bioguideId, congress, limit);
      let missing = false;
      const houseVotes = await getHouseVotes(bioguideId, congress, limit, bypassCache, () => {
        missing = true;
      });
      // Thrown, so the cache keeps nothing; caught below, where it is shown.
      if (missing) throw new IncompleteVotesError(houseVotes);
      return houseVotes;
    };
    const votesSource = chamber === 'Senate' ? 'senate-xml-feed' : 'house-congress-api-enriched';

    try {
      votes = bypassCache
        ? await fetchVotes()
        : await cachedFetch(cacheKey, fetchVotes, {
            dataType: 'votes', // Use 15-minute cache for fresh voting data
            source: 'votes-enriched-processing',
          });
      dataSource = votesSource;
      cached = !bypassCache;
    } catch (error) {
      cached = false;
      if (error instanceof IncompleteVotesError) {
        votes = error.votes;
        dataSource = votesSource;
        incomplete = true;
      } else {
        logger.error('Vote processing failed, answering with no votes', error as Error, {
          bioguideId,
          chamber,
        });
        votes = [];
        dataSource = `${chamber.toLowerCase()}-fallback-error`;
      }
    }

    const voteFreshness = await senateVoteFreshnessFields(chamber);
    const response: VoteResponse = {
      votes,
      totalResults: votes.length,
      member: {
        bioguideId,
        name,
        chamber,
      },
      dataSource,
      success: true,
      ...(voteFreshness ? { voteFreshness } : {}),
      metadata: {
        timestamp: new Date().toISOString(),
        phase: 'Phase 3 - Roll-call Enriched (N+1 Pattern)',
        crashProof: true,
        cached,
        backgroundProcessing: true,
        cacheKey,
      },
    };

    logger.info('Votes API completed successfully', {
      bioguideId,
      chamber,
      votesCount: votes.length,
      responseTime: Date.now() - startTime,
      phase: 1,
    });

    return NextResponse.json(response, {
      status: 200,
      headers: {
        'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=7200',
        // An empty or short list may be a failed fetch: ask again on the next visit.
        ...(votes.length === 0 || incomplete ? { 'CDN-Cache-Control': 'no-store' } : {}),
      },
    });
  } catch (error) {
    // Ultimate crash prevention - this should never throw
    logger.error('Unexpected error in votes API (Phase 1)', error as Error, { bioguideId });

    const errorResponse: VoteResponse = {
      votes: [],
      totalResults: 0,
      member: {
        bioguideId: bioguideId || 'UNKNOWN',
        name: 'Unknown Representative',
        chamber: 'Unknown',
      },
      dataSource: 'error-fallback',
      success: false,
      error: 'Internal server error - safely handled',
      metadata: {
        timestamp: new Date().toISOString(),
        phase: 'Phase 2 - Senate XML Integrated',
        crashProof: true,
      },
    };

    return NextResponse.json(errorResponse, { status: 500 });
  }
}
