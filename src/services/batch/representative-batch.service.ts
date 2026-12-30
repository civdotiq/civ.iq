/**
 * Proper Batch Service Layer
 * Calls services directly instead of making HTTP requests
 */

import { isVoteByName } from '@/lib/votes/vote-by-name';
import { getCurrentCongressNumber } from '@/lib/data/congressional-constants';
import logger from '@/lib/logging/simple-logger';
import { govCache } from '@/services/cache';
import {
  getComprehensiveBillsByMember,
  getBillsSummary,
} from '@/services/congress/optimized-congress.service';
import { createLegacyResponse } from '@/services/congress/bill-response-utils';
import { fecApiService } from '@/lib/fec/fec-api-service';
import { findNewestCycleWithData, getRecentElectionCycles } from '@/lib/fec/election-cycle';

export interface BatchRequest {
  bioguideId: string;
  endpoints: string[];
  options?: {
    bills?: {
      limit?: number;
      page?: number;
      summaryOnly?: boolean;
    };
    votes?: {
      limit?: number;
    };
    finance?: {
      summaryOnly?: boolean;
    };
  };
}

export interface BatchResponse {
  success: boolean;
  data: Record<string, unknown>;
  metadata: {
    bioguideId: string;
    requestedEndpoints: string[];
    successfulEndpoints: string[];
    failedEndpoints: string[];
    executionTime: number;
    cached: boolean;
    timestamp: string;
  };
  errors?: Record<string, { code: string; message: string }>;
}

interface EndpointComputation {
  result: unknown;
  cacheable: boolean;
}

/**
 * Per-endpoint caching + in-flight coalescing.
 *
 * The profile page issues overlapping batch requests concurrently (the
 * summary GET and the overview POST both need finance, votes, bills), but
 * their combo-level cache keys differ, so each one recomputed every shared
 * endpoint from upstream. Caching at endpoint granularity — keyed only by
 * the options that change that endpoint's output — lets overlapping batches
 * reuse each other's work, and the in-flight map collapses concurrent
 * fetches of the same endpoint into a single upstream call.
 */
const inFlightEndpointFetches = new Map<string, Promise<EndpointComputation>>();

const ENDPOINT_CACHE_DATATYPE = {
  bills: 'bills',
  votes: 'votes',
  finance: 'finance',
  committees: 'committees',
} as const;

function endpointCacheKey(
  bioguideId: string,
  endpointName: string,
  options: BatchRequest['options'] = {}
): string | null {
  switch (endpointName) {
    case 'bills':
      return options.bills?.summaryOnly
        ? `batch-endpoint:${bioguideId}:bills:summary`
        : `batch-endpoint:${bioguideId}:bills:${options.bills?.limit || 25}:${options.bills?.page || 1}`;
    case 'votes':
      return `batch-endpoint:${bioguideId}:votes:${getCurrentCongressNumber()}:${options.votes?.limit || 10}`;
    case 'finance':
      // The finance handler ignores per-request options — one result per member.
      return `batch-endpoint:${bioguideId}:finance`;
    case 'committees':
      return `batch-endpoint:${bioguideId}:committees`;
    default:
      return null;
  }
}

/**
 * Execute batch request using direct service calls
 * Much faster than HTTP-to-HTTP calls
 */
export async function executeBatchRequest(request: BatchRequest): Promise<BatchResponse> {
  const startTime = Date.now();
  const { bioguideId, endpoints, options = {} } = request;

  // Check if we have a cached batch response
  const cacheKey = `batch:${bioguideId}:${endpoints.sort().join(',')}:${JSON.stringify(options)}`;
  const cached = await govCache.get<BatchResponse>(cacheKey);

  if (cached) {
    logger.info('Batch cache hit', { bioguideId, endpoints, cacheKey });
    return {
      ...cached,
      metadata: { ...cached.metadata, cached: true },
    };
  }

  const data: Record<string, unknown> = {};
  const errors: Record<string, { code: string; message: string }> = {};
  const successfulEndpoints: string[] = [];
  const failedEndpoints: string[] = [];

  // Enhanced request queue with exponential backoff
  const maxConcurrent = 8; // Increased from 3 to 8 for better throughput
  const queue: Array<{ endpoint: string; resolve: () => void; retryCount: number }> = [];
  let runningRequests = 0;

  const executeWithBackoff = async (endpointName: string, retryCount = 0): Promise<void> => {
    const maxRetries = 3;
    const baseDelayMs = 1000; // 1 second base delay

    try {
      await processEndpoint(endpointName);
    } catch (error) {
      if (retryCount < maxRetries && shouldRetry(error)) {
        const delayMs = baseDelayMs * Math.pow(2, retryCount); // Exponential backoff
        logger.warn(
          `Retrying ${endpointName} after ${delayMs}ms (attempt ${retryCount + 1}/${maxRetries + 1})`,
          {
            bioguideId,
            error: error instanceof Error ? error.message : 'Unknown error',
          }
        );

        await new Promise(resolve => setTimeout(resolve, delayMs));
        return executeWithBackoff(endpointName, retryCount + 1);
      }
      throw error;
    }
  };

  const shouldRetry = (error: unknown): boolean => {
    if (error instanceof Error) {
      const message = error.message.toLowerCase();
      return (
        message.includes('timeout') ||
        message.includes('network') ||
        message.includes('econnreset') ||
        message.includes('503') ||
        message.includes('502')
      );
    }
    return false;
  };

  const executeEndpoint = async (endpoint: string): Promise<void> => {
    // Wait for available slot with queue management
    if (runningRequests >= maxConcurrent) {
      await new Promise<void>(resolve => {
        queue.push({ endpoint, resolve, retryCount: 0 });
      });
    }

    runningRequests++;

    const processNext = () => {
      runningRequests--;
      if (queue.length > 0) {
        const next = queue.shift();
        if (next) {
          setImmediate(() => {
            runningRequests++;
            next.resolve();
          });
        }
      }
    };

    try {
      await executeWithBackoff(endpoint);
      successfulEndpoints.push(endpoint);
    } catch (error) {
      logger.error(`Batch endpoint ${endpoint} failed`, error as Error, { bioguideId });
      failedEndpoints.push(endpoint);
      errors[endpoint] = {
        code: 'EXECUTION_ERROR',
        message: error instanceof Error ? error.message : 'Unknown error',
      };
    } finally {
      processNext();
    }
  };

  const computeEndpoint = async (endpointName: string): Promise<EndpointComputation> => {
    let result;
    // Flipped off in catch / not-found branches so transient upstream
    // failures are never cached at the endpoint level.
    let cacheable = true;

    switch (endpointName) {
      case 'bills': {
        if (options.bills?.summaryOnly) {
          result = await getBillsSummary(bioguideId);
        } else {
          const billsResult = await getComprehensiveBillsByMember({
            bioguideId,
            limit: options.bills?.limit || 25,
            page: options.bills?.page || 1,
          });

          result = createLegacyResponse(billsResult, getCurrentCongressNumber());
        }
        break;
      }

      case 'votes': {
        try {
          logger.info(`Batch votes: Starting for ${bioguideId}`);

          // Get representative chamber info for proper API routing
          const { getEnhancedRepresentative } =
            await import('@/features/representatives/services/congress.service');
          const representative = await getEnhancedRepresentative(bioguideId);
          if (!representative) {
            logger.error('Representative not found for votes', { bioguideId });
            cacheable = false;
            result = {
              votes: [],
              totalResults: 0,
              member: {
                bioguideId,
                name: 'Unknown',
                chamber: 'Unknown',
              },
              dataSource: 'member-not-found',
              success: false,
            };
            break;
          }
          const { chamber, name } = representative;

          logger.info(`Fetching ${chamber} votes for ${bioguideId}`, {
            bioguideId,
            chamber,
          });

          // Use the same optimized batch voting service as the direct votes endpoint
          const limit = options.votes?.limit || 10;
          let votes = [];
          let dataSource = '';

          const { batchVotingService } =
            await import('@/features/representatives/services/batch-voting-service');

          if (chamber === 'Senate') {
            // Shared with /api/representative/[id]/votes so both carry the
            // amendment, nomination, majority requirement and display title.
            const { getSenateApiVotes } =
              await import('@/features/representatives/services/member-api-votes');
            votes = await getSenateApiVotes(bioguideId, limit);
            // The stored Senate votes read as empty when they can't be reached.
            if (votes.length === 0) cacheable = false;
            dataSource = 'senate-xml-feed';
          } else {
            const memberVotes = await batchVotingService.getHouseMemberVotes(
              bioguideId,
              getCurrentCongressNumber(),
              undefined, // newest votes across both sessions
              limit,
              false,
              // Shown once, but not saved: the next visit asks again.
              () => {
                cacheable = false;
              }
            );
            // Nothing at all loaded: the profile says the votes are unavailable
            // instead of showing a member with no votes.
            if (memberVotes.length === 0 && !cacheable) {
              throw new Error('House votes could not be loaded');
            }

            // Transform to the same Vote format as the direct endpoint
            votes = memberVotes.map(vote => ({
              voteId: vote.voteId,
              bill: vote.bill || {
                number: 'N/A',
                title: isVoteByName(vote.question) ? vote.question : 'Vote without associated bill',
                congress: String(getCurrentCongressNumber()),
                type: 'House Resolution',
              },
              question: vote.question || 'Unknown Question',
              result: vote.result || 'Unknown',
              date: vote.date,
              position: vote.position,
              ...(vote.votedFor ? { votedFor: vote.votedFor } : {}),
              chamber: 'House' as const,
              rollNumber: vote.rollCallNumber || 0,
              description: vote.question || 'Unknown Question',
              category: 'Other',
              isKeyVote: false,
              metadata: {
                source: 'house-congress-api',
                confidence: 'high',
                processingDate: new Date().toISOString(),
              },
            }));
            dataSource = 'house-congress-api';
          }

          // Return in the same format as the direct votes endpoint
          result = {
            votes,
            totalResults: votes.length,
            member: {
              bioguideId,
              name,
              chamber,
            },
            dataSource,
            success: true,
          };

          logger.info(`Batch votes completed for ${bioguideId}`, {
            count: votes.length,
            chamber,
          });
        } catch (error) {
          logger.error(`Batch votes error for ${bioguideId}:`, error);
          cacheable = false;
          // Return proper error format matching the direct endpoint
          result = {
            votes: [],
            totalResults: 0,
            member: {
              bioguideId,
              name: 'Unknown',
              chamber: 'Unknown',
            },
            dataSource: 'batch-error',
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
          };
        }

        break;
      }

      case 'finance': {
        try {
          logger.info(`Batch finance: Starting for ${bioguideId}`);

          // Import FEC mapping
          const { bioguideToFECMapping } = await import('@/lib/data/bioguide-fec-mapping');
          const fecMapping = bioguideToFECMapping[bioguideId];

          logger.info(`FEC mapping lookup for ${bioguideId}:`, {
            hasFecMapping: !!fecMapping,
            fecId: fecMapping?.fecId || 'none',
            name: fecMapping?.name || 'unknown',
          });

          if (!fecMapping || !fecMapping.fecId) {
            // Return empty structure for representatives without FEC data
            logger.info(`No FEC mapping for ${bioguideId}`);
            result = {
              totalRaised: 0,
              totalSpent: 0,
              cashOnHand: 0,
              individualContributions: 0,
              pacContributions: 0,
              partyContributions: 0,
              candidateContributions: 0,
              metadata: {
                note: 'No FEC data available for this representative',
                bioguideId,
              },
            };
            break;
          }

          // Current cycle first; an older cycle only when the member has no
          // filings in it. A failed call throws to the catch below
          // ("temporarily unavailable"), never an older cycle's totals.
          const candidateId = fecMapping.fecId;
          const newest = await findNewestCycleWithData(getRecentElectionCycles(4), cycle =>
            fecApiService.getFinancialSummary(candidateId, cycle)
          );
          const summaryData = newest?.data ?? null;
          const matchedCycle = newest?.cycle;

          if (!summaryData) {
            logger.warn(`No financial data returned from FEC for ${candidateId} (${bioguideId})`);
            result = {
              totalRaised: 0,
              totalSpent: 0,
              cashOnHand: 0,
              individualContributions: 0,
              pacContributions: 0,
              partyContributions: 0,
              candidateContributions: 0,
              metadata: {
                note: 'No financial data found in FEC records',
                candidateId,
                bioguideId,
              },
            };
            break;
          }

          // Process financial data with proper types (interface now matches API response)
          logger.info(`Processing financial data for ${bioguideId}:`, {
            receipts: summaryData.receipts,
            disbursements: summaryData.disbursements,
            cashOnHand: summaryData.last_cash_on_hand_end_period,
            individualContributions: summaryData.individual_contributions,
          });

          // Transform to expected format using proper field names
          result = {
            totalRaised: summaryData.receipts || 0,
            totalSpent: summaryData.disbursements || 0,
            cashOnHand: summaryData.last_cash_on_hand_end_period || 0,
            individualContributions: summaryData.individual_contributions || 0,
            pacContributions: summaryData.other_political_committee_contributions || 0,
            partyContributions: summaryData.political_party_committee_contributions || 0,
            candidateContributions: summaryData.candidate_contribution || 0,

            metadata: {
              candidateId,
              matchedCycle,
              lastUpdated: new Date().toISOString(),
              // End of the latest FEC report period in these totals.
              coverageEndDate: summaryData.coverage_end_date || undefined,
              bioguideId,
            },
          };

          logger.info(`Finance data retrieved for ${bioguideId}`, {
            totalRaised: result.totalRaised,
            hasFECMapping: true,
          });
        } catch (error) {
          logger.error(`Finance error for ${bioguideId}:`, error);
          cacheable = false;
          // Return empty data on error
          result = {
            totalRaised: 0,
            totalSpent: 0,
            cashOnHand: 0,
            individualContributions: 0,
            pacContributions: 0,
            partyContributions: 0,
            candidateContributions: 0,
            metadata: {
              note: 'Finance data temporarily unavailable',
              bioguideId,
              error: error instanceof Error ? error.message : 'Unknown error',
            },
          };
        }

        break;
      }

      case 'committees': {
        try {
          logger.info(`Batch committees: Starting for ${bioguideId}`);

          // Use the existing enhanced representative service which has real committee data
          const { getEnhancedRepresentative } =
            await import('@/features/representatives/services/congress.service');

          const representative = await getEnhancedRepresentative(bioguideId);

          if (!representative) {
            logger.warn(`Representative not found for committees: ${bioguideId}`);
            cacheable = false;
            result = {
              committees: [],
              count: 0,
              metadata: {
                note: 'Representative not found',
                bioguideId,
                source: 'congress-legislators',
              },
            };
            break;
          }

          const committees = representative.committees || [];

          result = {
            committees,
            count: committees.length,
            metadata: {
              bioguideId,
              source: 'congress-legislators YAML',
              lastUpdated: new Date().toISOString(),
              representativeName:
                representative.fullName?.first + ' ' + representative.fullName?.last,
            },
          };

          logger.info(`Committees retrieved for ${bioguideId}`, {
            count: committees.length,
            representativeName:
              representative.fullName?.first + ' ' + representative.fullName?.last,
          });
        } catch (error) {
          logger.error(`Committees error for ${bioguideId}:`, error);
          cacheable = false;
          result = {
            committees: [],
            count: 0,
            metadata: {
              note: 'Committee data temporarily unavailable',
              bioguideId,
              source: 'congress-legislators',
              error: error instanceof Error ? error.message : 'Unknown error',
            },
          };
        }

        break;
      }

      default:
        throw new Error(`Unknown endpoint: ${endpointName}`);
    }

    return { result, cacheable };
  };

  // An endpoint that failed (e.g. an FEC 429) must not ride into the
  // whole-response cache either, or the failure is served for 30 minutes.
  let batchCacheable = true;

  const processEndpoint = async (endpointName: string): Promise<void> => {
    const epCacheKey = endpointCacheKey(bioguideId, endpointName, options);

    let result: unknown;

    const cachedResult = epCacheKey ? await govCache.get<unknown>(epCacheKey) : null;
    if (cachedResult !== null && cachedResult !== undefined) {
      result = cachedResult;
    } else {
      const inFlight = epCacheKey ? inFlightEndpointFetches.get(epCacheKey) : undefined;
      if (inFlight) {
        const computed = await inFlight;
        if (!computed.cacheable) batchCacheable = false;
        result = computed.result;
      } else {
        const computation = computeEndpoint(endpointName).then(computed => {
          if (epCacheKey && computed.cacheable) {
            govCache.set(epCacheKey, computed.result, {
              dataType:
                ENDPOINT_CACHE_DATATYPE[endpointName as keyof typeof ENDPOINT_CACHE_DATATYPE],
              source: 'batch-service',
            });
          }
          return computed;
        });
        if (epCacheKey) {
          inFlightEndpointFetches.set(epCacheKey, computation);
          // Always clear the in-flight slot; swallow only the cleanup chain's
          // rejection — callers still see the original failure via `await`.
          computation
            .finally(() => inFlightEndpointFetches.delete(epCacheKey))
            .catch(() => undefined);
        }
        const computed = await computation;
        if (!computed.cacheable) batchCacheable = false;
        result = computed.result;
      }
    }

    data[endpointName] = result;

    logger.info(`Batch endpoint ${endpointName} completed`, {
      bioguideId,
      endpoint: endpointName,
      hasData: !!result,
      resultType: typeof result,
      isNull: result === null,
      isUndefined: result === undefined,
      dataSize: Array.isArray(result)
        ? result.length
        : typeof result === 'object' && result !== null
          ? Object.keys(result).length
          : 1,
      actualResult: result === null ? 'NULL' : result === undefined ? 'UNDEFINED' : 'HAS_DATA',
    });
  };

  // Execute all endpoints with concurrency control
  await Promise.allSettled(endpoints.map(endpoint => executeEndpoint(endpoint)));

  const result: BatchResponse = {
    success: successfulEndpoints.length > 0,
    data,
    metadata: {
      bioguideId,
      requestedEndpoints: endpoints,
      successfulEndpoints,
      failedEndpoints,
      executionTime: Date.now() - startTime,
      cached: false,
      timestamp: new Date().toISOString(),
    },
    errors: Object.keys(errors).length > 0 ? errors : undefined,
  };

  // Cache successful results for 5 minutes using heavy endpoint TTL
  if (successfulEndpoints.length > 0 && batchCacheable) {
    govCache.set(cacheKey, result, { dataType: 'batch', source: 'batch-service' });
  }

  logger.info('Batch request completed', {
    bioguideId,
    requestedEndpoints: endpoints,
    successfulEndpoints,
    failedEndpoints,
    executionTime: result.metadata.executionTime,
    cacheKey,
  });

  return result;
}

// v3: v2 entries could hold 2024-cycle money (hardcoded cycle list).
function summaryCacheKey(bioguideId: string): string {
  return `representative-summary:v4:${bioguideId}`;
}

/**
 * The cached summary, or null on a miss. Never computes: for callers that
 * must answer fast (share images) and would rather omit a number.
 */
export async function getCachedRepresentativeSummary(bioguideId: string): Promise<{
  billsSponsored?: number;
  totalRaised?: number;
  financeCycle?: number;
  financeUnavailable?: boolean;
  legislationUnavailable?: boolean;
} | null> {
  try {
    return await govCache.get(summaryCacheKey(bioguideId));
  } catch {
    return null;
  }
}

/**
 * Get optimized summary data for stats displays
 * Much faster than full batch requests
 */
export async function getRepresentativeSummary(bioguideId: string) {
  const cacheKey = summaryCacheKey(bioguideId);
  const cached = await govCache.get<{
    billsSponsored?: number;
    billsCosponsored?: number;
    billsCosponsoredIsLowerBound?: boolean;
    totalRaised?: number;
    totalSpent?: number;
    cashOnHand?: number;
    votesParticipated?: number;
    votesAppearances?: number;
    votesMissed?: number;
    votesMedianMissedPct?: number | null;
    votesFullCoverage?: boolean;
    financeCycle?: number;
    financeUnavailable?: boolean;
    legislationUnavailable?: boolean;
    lastUpdated: string;
  }>(cacheKey);

  if (cached) {
    return cached;
  }

  try {
    // Bills + votes come from the canonical Incumbent Record functions so this
    // summary (GlanceBand, share cards) agrees with the /record page. The old
    // paths were wrong: getBillsSummary returned 0 for members who had
    // sponsored bills, and the vote count was a page-capped fetch (limit 20 →
    // "20" instead of the true total). Only the headline slice is built here:
    // the full card's FEC / USASpending / PTR fan-out isn't displayed by any
    // summary consumer and pushed ten-term members past the 30s function
    // ceiling (504, nothing cached). Finance stays on the batch path — it
    // carries spent/cashOnHand the record data doesn't expose.
    const { getRecordCardHeadline } = await import('@/features/record-card/record-card-data');
    const [recordResult, financeSummary] = await Promise.allSettled([
      getRecordCardHeadline(bioguideId),
      executeBatchRequest({
        bioguideId,
        endpoints: ['finance'],
        options: { finance: { summaryOnly: true } },
      }),
    ]);

    const record = recordResult.status === 'fulfilled' ? recordResult.value : null;
    const financeData =
      financeSummary.status === 'fulfilled' && financeSummary.value.success
        ? financeSummary.value.data.finance
        : null;

    // Raised, spent, cash and the cycle label all come from the same FEC
    // filing set. Mixing the record card's current-cycle raised figure with
    // the batch path's matched-cycle spent figure labelled the band "$1.6M
    // raised · 2024 cycle · $1.8M spent" for one member — two cycles, one label.
    const finance = financeData as {
      totalRaised?: number;
      totalSpent?: number;
      cashOnHand?: number;
      metadata?: { matchedCycle?: number; error?: string };
    } | null;
    // A failed FEC call is not "no filings": leave money undefined so the
    // band says unavailable, and don't cache the gap.
    const financeUnavailable = !finance || Boolean(finance.metadata?.error);
    // Same rule for bills: the rollup returns null when a Congress.gov page
    // times out. Reading that as 0 cached "0 sponsored" for 30 minutes on
    // members with a long cosponsor walk (Jeffries: 4 pages of 250).
    const legislation = record?.legislation ?? null;
    const legislationUnavailable = legislation === null;
    const result = {
      billsSponsored: legislation?.current.introduced,
      billsCosponsored: legislation?.current.cosponsored,
      billsCosponsoredIsLowerBound: legislation?.cosponsoredSample.currentIsLowerBound ?? false,
      totalRaised: financeUnavailable ? undefined : (finance?.totalRaised ?? 0),
      totalSpent: financeUnavailable ? undefined : (finance?.totalSpent ?? 0),
      cashOnHand: financeUnavailable ? undefined : (finance?.cashOnHand ?? 0),
      votesParticipated: record?.voting?.stats.cast,
      // Denominator + chamber baseline from the same sweep, so the band can
      // say "missed 61 of 676 · chamber median 2.1%" instead of a bare count.
      votesAppearances: record?.voting?.stats.appearances,
      votesMissed: record?.voting?.stats.missed,
      votesMedianMissedPct: record?.voting?.medianMissedPct ?? null,
      votesFullCoverage: record?.voting?.fullCoverage,
      financeCycle: finance?.metadata?.matchedCycle,
      financeUnavailable,
      legislationUnavailable,
      lastUpdated: new Date().toISOString(),
    };

    if (!financeUnavailable && !legislationUnavailable) {
      govCache.set(cacheKey, result, { ttl: 1800 * 1000, source: 'summary-service' }); // Cache for 30 minutes
    }
    return result;
  } catch (error) {
    logger.error('Representative summary failed', error as Error, { bioguideId });
    return {
      billsSponsored: undefined,
      billsCosponsored: undefined,
      totalRaised: undefined,
      totalSpent: undefined,
      cashOnHand: undefined,
      votesParticipated: undefined,
      financeUnavailable: true,
      legislationUnavailable: true,
      lastUpdated: new Date().toISOString(),
    };
  }
}
