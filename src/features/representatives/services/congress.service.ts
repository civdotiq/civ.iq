/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Congress Legislators Data Integration
 *
 * This module integrates with the unitedstates/congress-legislators repository
 * to provide enhanced representative data including social media, contact info,
 * committee memberships, and comprehensive ID mappings.
 *
 * Data sources:
 * - https://github.com/unitedstates/congress-legislators
 * - legislators-current.yaml: Current members of Congress
 * - legislators-social-media.yaml: Social media accounts
 */

import { cache, cachedFetch } from '@/lib/cache';
import logger from '@/lib/logging/simple-logger';
import yaml from 'js-yaml';
import type { EnhancedRepresentative, RepresentativeRole } from '@/types/representative';
import { filterCurrentCongress, latestCurrentTerm } from '@/lib/helpers/congress-validation';
import { getMemberStatus } from '@/lib/data/congressional-vacancies';
import {
  getNextHouseElection,
  getNextSenateElection,
  getNextSenateElectionFromTermEnd,
} from '@/lib/data/congressional-constants';
import { getFileCache } from '@/lib/cache/file-cache';
import { getCommitteeName } from '@/lib/data/committee-names';
import fs from 'fs';
import path from 'path';
import { goesByName } from '../utils/common-name';
import { applyHouseHandoff } from '@/lib/data-sources/members-elect/house-handoff';
import { getCongressDateRange, getCurrentCongressNumber } from '@/lib/data/congressional-constants';

// Caucus membership data type
interface CaucusMembershipData {
  metadata: {
    source: string;
    sourceUrl: string;
    congress: number;
    generatedAt: string;
    description: string;
    note: string;
  };
  caucuses: Array<{
    name: string;
    memberCount: number;
    partyBreakdown: Record<string, number>;
  }>;
  members: Record<
    string,
    {
      name: string;
      party: string;
      state: string | null;
      district: string | null;
      caucuses: string[];
    }
  >;
}

// Cached caucus data
let cachedCaucusData: CaucusMembershipData | null = null;

/**
 * Load caucus membership data from static file
 * Source: Congressional Data Coalition
 */
function loadCaucusData(): CaucusMembershipData | null {
  if (cachedCaucusData) {
    return cachedCaucusData;
  }

  try {
    const filePath = path.join(process.cwd(), 'public/data/caucus-membership.json');
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    cachedCaucusData = JSON.parse(fileContent);
    logger.info('Loaded caucus membership data', {
      memberCount: Object.keys(cachedCaucusData?.members || {}).length,
      caucusCount: cachedCaucusData?.caucuses?.length || 0,
    });
    return cachedCaucusData;
  } catch (error) {
    logger.warn('Failed to load caucus membership data', { error });
    return null;
  }
}

/**
 * Get caucus memberships for a representative by bioguide ID
 */
function getCaucusesForMember(bioguideId: string): string[] {
  const caucusData = loadCaucusData();
  if (!caucusData) {
    return [];
  }
  return caucusData.members[bioguideId]?.caucuses || [];
}

// Base URLs for congress-legislators data
const CONGRESS_LEGISLATORS_BASE_URL =
  'https://raw.githubusercontent.com/unitedstates/congress-legislators/main';

// Rate limiter for GitHub API calls
class RateLimiter {
  private requests: number[] = [];
  private readonly maxRequestsPerSecond = 10; // GitHub's rate limit

  async waitIfNeeded(): Promise<void> {
    const now = Date.now();
    const oneSecondAgo = now - 1000;

    // Remove requests older than 1 second
    this.requests = this.requests.filter(time => time > oneSecondAgo);

    if (this.requests.length >= this.maxRequestsPerSecond) {
      const firstRequest = this.requests[0];
      if (firstRequest !== undefined) {
        const waitTime = 1000 - (now - firstRequest);
        if (waitTime > 0) {
          await new Promise(resolve => setTimeout(resolve, waitTime));
        }
      }
    }

    this.requests.push(now);
  }
}

const githubRateLimiter = new RateLimiter();
const fileCache = getFileCache();

/**
 * Determine voting status and role based on constitutional authority
 * Article I: Only state representatives/senators have voting power
 * Article IV, Section 3: Territorial delegates are non-voting
 */
function determineVotingStatusAndRole(
  state: string,
  termType: 'sen' | 'rep'
): {
  votingMember: boolean;
  role: RepresentativeRole;
} {
  const nonVotingTerritories = ['DC', 'PR', 'VI', 'GU', 'AS', 'MP'];
  const isTerritory = nonVotingTerritories.includes(state);

  if (termType === 'sen') {
    // All senators are voting members from states (Article I, Section 3)
    return { votingMember: true, role: 'Senator' };
  }

  // House members
  if (isTerritory) {
    // Puerto Rico has a Resident Commissioner (4-year term)
    // Other territories have Delegates (2-year terms)
    // All are non-voting per Article IV, Section 3
    const role = state === 'PR' ? 'Resident Commissioner' : 'Delegate';
    return { votingMember: false, role };
  }

  // State representatives are voting members (Article I, Section 2)
  return { votingMember: true, role: 'Representative' };
}

/**
 * Enhanced caching with file persistence for large congress data
 */
/**
 * In-process memo for the congress-legislators blobs.
 *
 * These are the largest things we read from Redis — `congress-legislators-current`
 * is ~1 MB and `congress-legislators-historical` ~8 MB — and they are read on
 * the hot path for every representative page, via both
 * `getAllEnhancedRepresentatives` and `getEnhancedRepresentative`.
 *
 * Under Fluid Compute module scope survives between invocations on a warm
 * instance, so memoising here collapses those to roughly one read per TTL
 * window per instance. The window is shorter than the 6-hour Redis TTL beneath
 * it, so this can only ever serve data the layer below would have served.
 *
 * Memoise at the blob level rather than at `getAllEnhancedRepresentatives`:
 * the single-representative path fetches these four blobs directly and would
 * otherwise bypass the memo entirely.
 */
const BLOB_MEMO_TTL_MS = getBlobMemoTtlMinutes() * 60 * 1000;

function getBlobMemoTtlMinutes(): number {
  const raw = process.env.ROSTER_MEMO_TTL_MINUTES;
  if (!raw) return 60;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
}

const blobMemo = new Map<string, { data: unknown; expiresAt: number }>();
const blobInFlight = new Map<string, Promise<unknown>>();

async function memoizedBlob<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = blobMemo.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.data as T;

  // Single-flight: concurrent requests on the same instance share one load
  // instead of each pulling their own copy of the blob.
  let flight = blobInFlight.get(key) as Promise<T> | undefined;
  if (!flight) {
    flight = load()
      .then(data => {
        // Never memoise an empty result — it means upstream failed, and caching
        // that would hide a real outage for a full TTL window.
        if (!(Array.isArray(data) && data.length === 0)) {
          blobMemo.set(key, { data, expiresAt: Date.now() + BLOB_MEMO_TTL_MS });
        }
        return data;
      })
      .finally(() => {
        blobInFlight.delete(key);
      });
    blobInFlight.set(key, flight as Promise<unknown>);
  }

  return flight;
}

async function persistentCachedFetch<T>(
  key: string,
  fetchFn: () => Promise<T>,
  ttlSeconds: number = 86400
): Promise<T> {
  return memoizedBlob(key, async () => {
    const startTime = Date.now();

    // Try file cache first for persistence across restarts.
    // Empty arrays are treated as miss so a transient upstream failure can't
    // poison the cache.
    const fileCached = await fileCache.get<T>(key);
    if (fileCached && !(Array.isArray(fileCached) && fileCached.length === 0)) {
      const duration = Date.now() - startTime;
      logger.debug('File cache hit', { key, duration });
      logger.info('File cache hit for congress data', { key, duration });
      return fileCached;
    }

    logger.debug('File cache miss, checking memory cache', { key });

    let fetchedFromUpstream = false;
    const data = await cachedFetch(
      key,
      async () => {
        logger.info('Downloading from GitHub', { key });
        logger.info('Fetching congress data from remote source', { key });

        fetchedFromUpstream = true;
        const fetchStartTime = Date.now();
        const fetched = await fetchFn();

        logger.info('Download complete', { key, fetchDuration: Date.now() - fetchStartTime });
        return fetched;
      },
      ttlSeconds
    );

    // Write the file tier whether the value came from Redis or from upstream.
    // This used to live inside the fetchFn above, which cachedFetch only
    // invokes on a Redis MISS — so with a warm Redis, which is the normal
    // case, the file tier was never written and therefore never hit. Fixing
    // the directory to a writable path did nothing on its own because nothing
    // ever wrote to it.
    if (Array.isArray(data) && data.length === 0) {
      logger.warn('Skipping file cache write for empty congress data', { key });
      return data;
    }

    // A value copied from Redis is already part-way through its TTL. Carry
    // that age into the file tier so the copy expires when the Redis entry
    // does; a fresh timestamp here let the file tier serve data up to two
    // full TTLs old. If the remaining TTL can't be read, the age is unknown,
    // so skip the write rather than guess.
    let ageSeconds = 0;
    if (!fetchedFromUpstream) {
      const remaining = await cache.ttl(key);
      if (remaining === null) {
        logger.warn('Skipping file cache write: Redis TTL unknown', { key });
        return data;
      }
      ageSeconds = Math.max(0, ttlSeconds - remaining);
    }

    const cacheStartTime = Date.now();
    await fileCache.set(key, data, ttlSeconds, ageSeconds);

    logger.info('Congress data cached successfully', {
      key,
      cacheDuration: Date.now() - cacheStartTime,
      totalDuration: Date.now() - startTime,
    });

    return data;
  });
}

// Interfaces for congress-legislators data
export interface CongressLegislatorId {
  bioguide: string;
  thomas?: string;
  lis?: string;
  govtrack?: number;
  opensecrets?: string;
  votesmart?: number;
  fec?: string[];
  cspan?: number;
  wikipedia?: string;
  house_history?: number;
  ballotpedia?: string;
  maplight?: number;
  icpsr?: number;
  wikidata?: string;
}

export interface CongressLegislatorName {
  first: string;
  middle?: string;
  last: string;
  suffix?: string;
  nickname?: string;
  official_full?: string;
}

export interface CongressLegislatorBio {
  birthday?: string;
  /** Unknown for a new member until the roster records it. */
  gender?: 'M' | 'F';
  religion?: string;
}

export interface CongressLegislatorTerm {
  type: 'rep' | 'sen';
  start: string;
  end: string;
  state: string;
  district?: number;
  party: string;
  caucus?: string;
  state_rank?: 'junior' | 'senior';
  url?: string;
  address?: string;
  phone?: string;
  fax?: string;
  contact_form?: string;
  office?: string;
  rss_url?: string;
  class?: number;
}

export interface CongressLegislatorLeadership {
  title: string;
  start: string;
  end?: string;
}

export interface CongressLegislator {
  id: CongressLegislatorId;
  name: CongressLegislatorName;
  bio: CongressLegislatorBio;
  terms: CongressLegislatorTerm[];
  leadership_roles?: CongressLegislatorLeadership[];
  /** Set when this seat comes from the House Clerk's unofficial list (house-handoff.ts). */
  fromClerkList?: { source: string; published: string };
}

export interface CongressLegislatorSocialMedia {
  bioguide: string;
  social?: {
    twitter?: string;
    twitter_id?: string;
    facebook?: string;
    facebook_id?: string;
    youtube?: string;
    youtube_id?: string;
    instagram?: string;
    instagram_id?: string;
    mastodon?: string;
  };
}

export interface CongressCommitteeMembership {
  bioguide: string;
  thomas?: string;
  committees: Array<{
    thomas_id: string;
    rank?: number;
    party?: string;
    title?: string;
    chamber?: 'house' | 'senate';
  }>;
}

export interface CongressCommittee {
  thomas_id: string;
  house_committee_id?: string;
  senate_committee_id?: string;
  type: 'house' | 'senate' | 'joint';
  name: string;
  chamber?: 'house' | 'senate';
  jurisdiction?: string;
  subcommittees?: Array<{
    thomas_id: string;
    name: string;
  }>;
}

/**
 * Display name for a committee or subcommittee thomas_id. Subcommittees
 * ("HSHM09") are nested under their parent in committees-current.yaml; the
 * thomas_id map alone falls back to the PARENT's name, which listed
 * subcommittee seats as duplicate full-committee seats.
 */
export function resolveCommitteeName(committees: CongressCommittee[], thomasId: string): string {
  return (
    committees.find(c => c.thomas_id === thomasId)?.name ||
    subcommitteeName(committees, thomasId) ||
    getCommitteeName(thomasId)
  );
}

/**
 * Committee and subcommittee names per member, from the current membership
 * roster. Empty map when the roster is unavailable.
 */
export async function getCommitteeNamesByMember(): Promise<Map<string, string[]>> {
  const [memberships, committees] = await Promise.all([
    fetchCommitteeMemberships(),
    fetchCommittees(),
  ]);
  return new Map(
    memberships.map(m => [
      m.bioguide,
      m.committees.map(c => resolveCommitteeName(committees, c.thomas_id)).filter(Boolean),
    ])
  );
}

/**
 * Resolve a subcommittee thomas_id ("HSHM09" = parent "HSHM" + sub "09") to
 * "Subcommittee on <name>", or null when it isn't a known subcommittee.
 */
export function subcommitteeName(committees: CongressCommittee[], thomasId: string): string | null {
  const match = /^([A-Z]+)(\d+)$/.exec(thomasId);
  if (!match) return null;
  const [, parentId, subId] = match;
  const sub = committees
    .find(c => c.thomas_id === parentId)
    ?.subcommittees?.find(s => s.thomas_id === subId);
  return sub ? `Subcommittee on ${sub.name}` : null;
}

/**
 * Fetch current legislators data
 */
const LEGISLATORS_KEY = 'congress-legislators-current';
/** persistentCachedFetch's default TTL; the download time is saved beside the data for as long. */
const LEGISLATORS_TTL = 86400;

/** When legislators-current.yaml was last downloaded, as saved with it, or null. */
export async function legislatorsFileCheckedAt(): Promise<string | null> {
  const time = await cache.get<string>(fetchedAtKey(LEGISLATORS_KEY)).catch(() => null);
  return time && !Number.isNaN(Date.parse(time)) ? time : null;
}

/**
 * True when a member's last recorded term ended as the sitting Congress
 * convened: the roster hasn't recorded who holds the seat now, so nobody can
 * say it is still them. In practice, senators, for the hours it takes to update.
 */
function termHasEnded(term: CongressLegislatorTerm): boolean {
  const { start } = getCongressDateRange(getCurrentCongressNumber());
  return new Date(term.end).getTime() <= start.getTime();
}

async function fetchRosterFile(): Promise<CongressLegislator[]> {
  return persistentCachedFetch(
    LEGISLATORS_KEY,
    async () => {
      try {
        logger.info('Fetching current legislators from congress-legislators');

        // Apply rate limiting
        await githubRateLimiter.waitIfNeeded();

        const response = await fetch(`${CONGRESS_LEGISLATORS_BASE_URL}/legislators-current.yaml`, {
          signal: AbortSignal.timeout(60000), // 60 second timeout for large YAML files
        });

        if (!response.ok) {
          throw new Error(`Failed to fetch legislators: ${response.status} ${response.statusText}`);
        }

        const yamlText = await response.text();

        // Parse YAML using async chunked parser for memory efficiency
        const legislators = await parseCongressLegilatorsYAMLAsync(yamlText);

        logger.info('Successfully fetched current legislators', {
          count: legislators.length,
        });

        saveFetchedAt(LEGISLATORS_KEY, LEGISLATORS_TTL);
        return legislators;
      } catch (error) {
        logger.error('Error fetching current legislators', error as Error, {
          url: `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-current.yaml`,
          timeout: '60s',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });

        // Check if we have any cached data we can use as fallback
        const fallbackData = await fileCache.get<CongressLegislator[]>(
          'congress-legislators-current-fallback'
        );
        if (fallbackData && fallbackData.length > 0) {
          logger.warn('Using cached fallback data', {
            fallbackCount: fallbackData.length,
          });
          logger.warn('Using fallback data due to fetch error', {
            fallbackCount: fallbackData.length,
          });
          return fallbackData;
        }

        logger.error('No fallback data available, returning empty array');
        return [];
      }
    },
    6 * 60 * 60 // 6 hours cache - data doesn't change frequently
  );
}

/**
 * Everyone serving now. Applied to the downloaded file on every read, not
 * cached with it, so the House changes over at noon ET on January 3 whatever
 * the age of the saved copy.
 */
async function fetchCurrentLegislators(): Promise<CongressLegislator[]> {
  return applyHouseHandoff(await fetchRosterFile()).current;
}

/**
 * Fetch historical legislators data for former members
 */
async function fetchHistoricalLegislators(): Promise<CongressLegislator[]> {
  return persistentCachedFetch(
    'congress-legislators-historical',
    async () => {
      try {
        logger.info('Fetching historical legislators from congress-legislators');

        // Apply rate limiting
        await githubRateLimiter.waitIfNeeded();

        const response = await fetch(
          `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-historical.yaml`,
          {
            signal: AbortSignal.timeout(120000), // 2 minute timeout for large historical file
          }
        );

        if (!response.ok) {
          throw new Error(
            `Failed to fetch historical legislators: ${response.status} ${response.statusText}`
          );
        }

        const yamlText = await response.text();

        // Parse YAML using async chunked parser for memory efficiency
        const legislators = await parseCongressLegilatorsYAMLAsync(yamlText);

        logger.info('Successfully fetched historical legislators', {
          count: legislators.length,
        });

        return legislators;
      } catch (error) {
        logger.error('Error fetching historical legislators', error as Error, {
          url: `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-historical.yaml`,
          timeout: '120s',
          errorType: error instanceof Error ? error.name : 'Unknown',
        });

        // Return empty array if historical data fails - not critical
        return [];
      }
    },
    12 * 60 * 60 // 12 hours cache - historical data changes infrequently
  );
}

/**
 * Fetch social media data
 */
async function fetchSocialMediaData(): Promise<CongressLegislatorSocialMedia[]> {
  return persistentCachedFetch(
    'congress-legislators-social-media',
    async () => {
      try {
        logger.info('Fetching social media data from congress-legislators');

        // Apply rate limiting
        await githubRateLimiter.waitIfNeeded();

        const response = await fetch(
          `${CONGRESS_LEGISLATORS_BASE_URL}/legislators-social-media.yaml`,
          {
            signal: AbortSignal.timeout(60000), // 60 second timeout for large YAML files
          }
        );

        if (!response.ok) {
          throw new Error(
            `Failed to fetch social media: ${response.status} ${response.statusText}`
          );
        }

        const yamlText = await response.text();

        // Parse YAML for social media data
        const socialMedia = parseSocialMediaYAML(yamlText);

        logger.info('Successfully fetched social media data', {
          count: socialMedia.length,
        });

        return socialMedia;
      } catch (error) {
        logger.error('Error fetching social media data', error as Error);
        return [];
      }
    },
    6 * 60 * 60 // 6 hours cache
  );
}

/**
 * Parse YAML data for congress-legislators format with memory-efficient chunked processing
 * For files >5MB, processes in chunks with event loop yielding to prevent blocking
 */
async function parseCongressLegilatorsYAMLAsync(yamlText: string): Promise<CongressLegislator[]> {
  const startTime = Date.now();
  const sizeInMB = yamlText.length / (1024 * 1024);

  try {
    // For smaller files, use standard parsing
    if (sizeInMB <= 5) {
      logger.info('Parsing YAML with standard method', { sizeInMB: sizeInMB.toFixed(2) });
      const data = yaml.load(yamlText) as CongressLegislator[];

      if (!Array.isArray(data)) {
        throw new Error('Invalid YAML format: expected array of legislators');
      }

      logger.info('Successfully parsed legislators YAML', {
        count: data.length,
        sizeInMB: sizeInMB.toFixed(2),
        duration: Date.now() - startTime,
      });

      return data;
    }

    // For larger files, use chunked processing with event loop yielding
    logger.info('Large YAML detected, using chunked parsing', { sizeInMB: sizeInMB.toFixed(2) });

    // Parse the full YAML but yield to event loop between processing chunks of results
    const data = yaml.load(yamlText) as CongressLegislator[];

    if (!Array.isArray(data)) {
      throw new Error('Invalid YAML format: expected array of legislators');
    }

    // Process results in chunks to avoid blocking event loop
    const CHUNK_SIZE = 100;
    const processedData: CongressLegislator[] = [];

    for (let i = 0; i < data.length; i += CHUNK_SIZE) {
      const chunk = data.slice(i, i + CHUNK_SIZE);
      processedData.push(...chunk);

      // Yield to event loop every chunk to prevent blocking
      if (i + CHUNK_SIZE < data.length) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }

    const duration = Date.now() - startTime;
    logger.info('Successfully parsed legislators YAML with chunking', {
      count: processedData.length,
      sizeInMB: sizeInMB.toFixed(2),
      duration,
      chunksProcessed: Math.ceil(data.length / CHUNK_SIZE),
    });

    return processedData;
  } catch (error) {
    logger.error('Error parsing congress legislators YAML', error as Error, {
      sizeInMB: sizeInMB.toFixed(2),
      duration: Date.now() - startTime,
    });
    return [];
  }
}

/**
 * Parse YAML data for social media format with memory limits
 */
function parseSocialMediaYAML(yamlText: string): CongressLegislatorSocialMedia[] {
  try {
    // Check file size before parsing
    const sizeInMB = yamlText.length / (1024 * 1024);
    if (sizeInMB > 10) {
      logger.warn('Large social media YAML file detected', { sizeInMB });
    }

    const data = yaml.load(yamlText) as CongressLegislatorSocialMedia[];

    if (!Array.isArray(data)) {
      throw new Error('Invalid YAML format: expected array of social media entries');
    }

    logger.info('Successfully parsed social media YAML', {
      count: data.length,
      sizeInMB: sizeInMB.toFixed(2),
    });

    return data;
  } catch (error) {
    logger.error('Error parsing social media YAML', error as Error);
    return [];
  }
}

/**
 * Fetch committee membership data
 */
const COMMITTEE_LIST_KEY = 'congress-committees-current';
const COMMITTEE_MEMBERSHIP_KEY = 'congress-committee-memberships';
const COMMITTEE_FILES_TTL = 6 * 60 * 60; // 6 hours cache

/** Where a file's download time is saved, beside its data and with its TTL. */
function fetchedAtKey(dataKey: string): string {
  return `${dataKey}:fetched-at`;
}

/** Record when a file was downloaded; fire-and-forget, never blocks or fails the fetch. */
function saveFetchedAt(dataKey: string, ttlSeconds: number): void {
  try {
    Promise.resolve(cache.set(fetchedAtKey(dataKey), new Date().toISOString(), ttlSeconds)).catch(
      () => {}
    );
  } catch {
    // Bookkeeping only: a cache without set() must not break the download.
  }
}

export async function fetchCommitteeMemberships(): Promise<CongressCommitteeMembership[]> {
  return memoizedBlob(COMMITTEE_MEMBERSHIP_KEY, fetchCommitteeMembershipsUncached);
}

async function fetchCommitteeMembershipsUncached(): Promise<CongressCommitteeMembership[]> {
  return cachedFetch(
    COMMITTEE_MEMBERSHIP_KEY,
    async () => {
      try {
        logger.info('Fetching committee memberships from congress-legislators');

        // Apply rate limiting
        await githubRateLimiter.waitIfNeeded();

        const response = await fetch(
          `${CONGRESS_LEGISLATORS_BASE_URL}/committee-membership-current.yaml`,
          {
            signal: AbortSignal.timeout(30000), // 30 second timeout
          }
        );

        if (!response.ok) {
          throw new Error(
            `Failed to fetch committee memberships: ${response.status} ${response.statusText}`
          );
        }

        const yamlText = await response.text();
        const data = yaml.load(yamlText) as Record<string, unknown>;

        // Transform the committee membership data which is organized by committee ID
        const memberships: CongressCommitteeMembership[] = [];
        const membershipsByBioguide = new Map<
          string,
          Array<{
            thomas_id: string;
            rank?: number;
            party?: string;
            title?: string;
            chamber?: 'house' | 'senate';
          }>
        >();

        // Parse committee-based structure where each key is a committee and values are member arrays
        for (const [committeeId, memberList] of Object.entries(data)) {
          if (Array.isArray(memberList)) {
            memberList.forEach((member: unknown) => {
              const typedMember = member as {
                bioguide?: string;
                rank?: number;
                party?: string;
                title?: string;
              };
              if (typedMember.bioguide) {
                if (!membershipsByBioguide.has(typedMember.bioguide)) {
                  membershipsByBioguide.set(typedMember.bioguide, []);
                }
                membershipsByBioguide.get(typedMember.bioguide)!.push({
                  thomas_id: committeeId,
                  rank: typedMember.rank,
                  party: typedMember.party,
                  title: typedMember.title,
                  chamber: committeeId.startsWith('H') ? 'house' : 'senate',
                });
              }
            });
          }
        }

        // Convert map to array format
        for (const [bioguideId, committees] of membershipsByBioguide.entries()) {
          memberships.push({
            bioguide: bioguideId,
            committees: committees,
          });
        }

        logger.info('Successfully fetched committee memberships', {
          count: memberships.length,
        });

        saveFetchedAt(COMMITTEE_MEMBERSHIP_KEY, COMMITTEE_FILES_TTL);
        return memberships;
      } catch (error) {
        logger.error('Error fetching committee memberships', error as Error);
        return [];
      }
    },
    COMMITTEE_FILES_TTL
  );
}

/**
 * Fetch committee data
 */
export async function fetchCommittees(): Promise<CongressCommittee[]> {
  return memoizedBlob(COMMITTEE_LIST_KEY, fetchCommitteesUncached);
}

async function fetchCommitteesUncached(): Promise<CongressCommittee[]> {
  return cachedFetch(
    COMMITTEE_LIST_KEY,
    async () => {
      try {
        logger.info('Fetching committees from congress-legislators');

        const response = await fetch(`${CONGRESS_LEGISLATORS_BASE_URL}/committees-current.yaml`);

        if (!response.ok) {
          throw new Error(`Failed to fetch committees: ${response.status} ${response.statusText}`);
        }

        const yamlText = await response.text();
        const committees = yaml.load(yamlText) as CongressCommittee[];

        logger.info('Successfully fetched committees', {
          count: committees.length,
        });

        saveFetchedAt(COMMITTEE_LIST_KEY, COMMITTEE_FILES_TTL);
        return committees;
      } catch (error) {
        logger.error('Error fetching committees', error as Error);
        return [];
      }
    },
    COMMITTEE_FILES_TTL
  );
}

/**
 * When the committee list and membership files were last downloaded: the
 * older of the two saved times, so a committee page's "Checked" never claims
 * more freshness than its stalest file has. Null until both are saved (the
 * time is written with each download and expires with the data).
 */
export async function committeeFilesCheckedAt(): Promise<string | null> {
  const times = await Promise.all(
    [COMMITTEE_LIST_KEY, COMMITTEE_MEMBERSHIP_KEY].map(key =>
      cache.get<string>(fetchedAtKey(key)).catch(() => null)
    )
  );
  const valid = times.filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)));
  if (valid.length !== times.length) return null;
  return valid.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
}

/**
 * Whether the current-member list could be read (live, or its cached
 * fallback). A member lookup that comes back empty means "not a member"
 * only when this is true.
 */
export async function currentLegislatorsAvailable(): Promise<boolean> {
  const legislators = await fetchCurrentLegislators().catch(() => []);
  return legislators.length > 0;
}

/**
 * Get enhanced representative data by bioguide ID
 */
export async function getEnhancedRepresentative(
  bioguideId: string
): Promise<EnhancedRepresentative | null> {
  try {
    const [rosterFile, socialMedia, committeeMemberships, committees] = await Promise.all([
      fetchRosterFile(),
      fetchSocialMediaData(),
      fetchCommitteeMemberships(),
      fetchCommittees(),
    ]);

    const { current: legislators, departed } = applyHouseHandoff(rosterFile);

    // Find the legislator by bioguide ID in current data
    let legislator = legislators.find(l => l.id.bioguide === bioguideId);
    let isHistorical = false;

    // Left the House at the changeover, before the roster file moved them to
    // its historical list.
    const justLeftHouse = legislator ? undefined : departed.find(l => l.id.bioguide === bioguideId);
    if (justLeftHouse) {
      legislator = justLeftHouse;
      isHistorical = true;
    }

    logger.info('Looking for legislator in current data', {
      bioguideId,
      currentCount: legislators.length,
      found: !!legislator,
    });

    // If not found in current legislators, try historical data
    if (!legislator) {
      logger.info('Legislator not found in current data, checking historical', { bioguideId });
      try {
        const historicalLegislators = await fetchHistoricalLegislators();
        logger.info('Historical legislators loaded', {
          bioguideId,
          historicalCount: historicalLegislators.length,
        });
        legislator = historicalLegislators.find(l => l.id.bioguide === bioguideId);
        isHistorical = true;

        if (legislator) {
          logger.info('Found legislator in historical data', {
            bioguideId,
            name: `${legislator.name.first} ${legislator.name.last}`,
          });
        } else {
          logger.warn('Legislator not found in current or historical data', { bioguideId });
          return null;
        }
      } catch (error) {
        logger.error('Error fetching historical legislators', error as Error, { bioguideId });
        return null;
      }
    }

    // Find social media data
    const social = socialMedia.find(s => s.bioguide === bioguideId);

    // Find committee memberships
    const memberCommittees = committeeMemberships.find(m => m.bioguide === bioguideId);

    // Build committee array with names
    const representativeCommittees =
      memberCommittees?.committees
        ?.map(membership => {
          return {
            name: resolveCommitteeName(committees, membership.thomas_id),
            role: membership.title || 'Member',
            thomas_id: membership.thomas_id,
            // The thomas_id is the site-wide committee URL key; membership
            // records never carry house/senate_committee_id.
            id: membership.thomas_id,
          };
        })
        .filter(c => c.name) || [];

    // Get current term for 119th Congress (post-2023 redistricting)
    const currentTerm = latestCurrentTerm(legislator.terms);

    // Ensure we have a current term before proceeding
    if (!currentTerm) {
      logger.warn('No current term found for legislator', { bioguideId });
      return null;
    }

    // Build photo URL using existing representative-photo API
    const buildPhotoUrl = (bioguideId: string): string | undefined => {
      return `/api/representative-photo/${bioguideId}`;
    };

    // Determine voting status and role (constitutional authority)
    const { votingMember, role } = determineVotingStatusAndRole(
      currentTerm.state,
      currentTerm.type
    );

    // Build enhanced representative object
    const enhanced: EnhancedRepresentative = {
      bioguideId: legislator.id.bioguide,
      name: goesByName(legislator.name, legislator.id.bioguide),
      firstName: legislator.name.first,
      lastName: legislator.name.last,
      party: currentTerm.party,
      state: currentTerm.state,
      district: currentTerm.district?.toString(),
      chamber: (currentTerm.type === 'sen' ? 'Senate' : 'House') as 'House' | 'Senate',
      title: currentTerm.type === 'sen' ? 'U.S. Senator' : 'U.S. Representative',
      votingMember,
      role,
      phone: currentTerm.phone,
      website: currentTerm.url,
      imageUrl: buildPhotoUrl(legislator.id.bioguide), // Add photo URL
      terms: (() => {
        logger.debug(`Processing terms for ${bioguideId}`, {
          totalTerms: legislator.terms.length,
          firstTerm: legislator.terms[0],
          lastTerm: legislator.terms[legislator.terms.length - 1],
        });

        const processedTerms = [...legislator.terms]
          .reverse() // newest first, also for two terms in one Congress
          .map(term => {
            // Extract congress number from years (approximate)
            const startYear = parseInt(term.start?.split('-')[0] || '0');
            const congress = Math.floor((startYear - 1789) / 2) + 1;

            return {
              congress: congress.toString(),
              startYear: term.start?.split('-')[0] || 'Unknown',
              endYear: term.end?.split('-')[0] || 'Unknown',
              chamber: term.type === 'sen' ? 'Senate' : 'House',
              party: term.party,
              state: term.state,
              district: term.district?.toString(),
              office: term.office,
              stateRank: term.state_rank,
              class: term.class,
            };
          })
          .sort((a, b) => parseInt(b.congress) - parseInt(a.congress));

        logger.debug(`Processed ${processedTerms.length} terms for ${bioguideId}`);
        return processedTerms;
      })(), // Most recent first
      committees: representativeCommittees,

      // Status information
      isHistorical,
      ...(justLeftHouse ? { justLeftHouse: true } : {}),
      ...(!isHistorical && termHasEnded(currentTerm) ? { termEnded: true } : {}),
      ...(legislator.fromClerkList ? { fromClerkList: legislator.fromClerkList } : {}),
      ...(() => {
        const info = getMemberStatus({
          bioguideId: legislator.id.bioguide,
          name: goesByName(legislator.name, legislator.id.bioguide),
          state: currentTerm.state,
          chamber: currentTerm.type === 'sen' ? 'Senate' : 'House',
          district: currentTerm.district?.toString(),
          senateClass:
            currentTerm.class === 1
              ? '1'
              : currentTerm.class === 2
                ? '2'
                : currentTerm.class === 3
                  ? '3'
                  : null,
          isHistorical,
        });
        return {
          status: info.status,
          statusDetail: info.detail,
          statusEffectiveDate: info.effectiveDate,
        };
      })(),

      fullName: {
        first: legislator.name.first,
        middle: legislator.name.middle,
        last: legislator.name.last,
        suffix: legislator.name.suffix,
        nickname: legislator.name.nickname,
        official: legislator.name.official_full,
      },

      bio: {
        birthday: legislator.bio.birthday,
        gender: legislator.bio.gender,
        religion: legislator.bio.religion,
      },

      currentTerm: {
        start: currentTerm.start,
        end: currentTerm.end,
        office: currentTerm.office,
        phone: currentTerm.phone,
        address: currentTerm.address,
        website: currentTerm.url,
        contactForm: currentTerm.contact_form,
        rssUrl: currentTerm.rss_url,
        stateRank: currentTerm.state_rank,
        class: currentTerm.class,
      },

      socialMedia: social?.social
        ? {
            twitter: social.social.twitter,
            facebook: social.social.facebook,
            youtube: social.social.youtube,
            instagram: social.social.instagram,
            mastodon: social.social.mastodon,
          }
        : undefined,

      ids: {
        govtrack: legislator.id.govtrack,
        opensecrets: legislator.id.opensecrets,
        votesmart: legislator.id.votesmart,
        fec: legislator.id.fec,
        cspan: legislator.id.cspan,
        wikipedia: legislator.id.wikipedia,
        wikidata: legislator.id.wikidata,
        ballotpedia: legislator.id.ballotpedia,
      },

      leadershipRoles: legislator.leadership_roles,

      // Caucus memberships (House only, from Congressional Data Coalition)
      caucuses: getCaucusesForMember(bioguideId),
    };

    logger.info('Successfully enhanced representative data', {
      bioguideId,
      hasIds: !!enhanced.ids,
      hasSocialMedia: !!enhanced.socialMedia,
      hasCurrentTerm: !!enhanced.currentTerm,
    });

    return enhanced;
  } catch (error) {
    logger.error('Error getting enhanced representative', error as Error, { bioguideId });
    return null;
  }
}

/**
 * In-process memo for the full roster.
 *
 * `getAllEnhancedRepresentatives` has 52 call sites across 26 files, and each
 * one previously reached Redis and pulled the whole ~1 MB
 * `congress-legislators-current` blob. That is ~2% of our Redis commands but
 * effectively all of our bandwidth.
 *
 * Under Fluid Compute module scope survives between invocations on a warm
 * instance, so memoising here collapses those reads to roughly one per TTL
 * window per instance. The window is deliberately shorter than the 6-hour Redis
 * TTL underneath it, so this can only ever serve data the layer below would
 * have served anyway.
 */
const ROSTER_MEMO_TTL_MS = getRosterMemoTtlMinutes() * 60 * 1000;

function getRosterMemoTtlMinutes(): number {
  const raw = process.env.ROSTER_MEMO_TTL_MINUTES;
  if (!raw) return 60;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
}

let rosterMemo: { data: EnhancedRepresentative[]; expiresAt: number; congress: number } | null =
  null;
let rosterInFlight: Promise<EnhancedRepresentative[]> | null = null;

/**
 * Drop every in-process congress cache. Exported for tests and cache-clearing
 * endpoints — without it a warm instance keeps serving the old roster for up to
 * a full TTL window after someone deliberately busts the Redis key.
 *
 * Clears both tiers deliberately. Dropping only the roster memo would leave the
 * blob memo underneath still serving the same stale legislator data, so the
 * reset would look like it worked and change nothing.
 */
export function resetCongressMemos(): void {
  rosterMemo = null;
  rosterInFlight = null;
  blobMemo.clear();
  blobInFlight.clear();
}

/**
 * Get all enhanced representatives
 */
export async function getAllEnhancedRepresentatives(): Promise<EnhancedRepresentative[]> {
  // A roster built before a Congress convened is wrong the moment it does.
  const congress = getCurrentCongressNumber();
  if (rosterMemo && rosterMemo.congress === congress && Date.now() < rosterMemo.expiresAt) {
    // Hand out a shallow copy so a caller sorting the result in place cannot
    // reorder the roster for everyone else on this instance.
    return rosterMemo.data.slice();
  }

  // Single-flight: concurrent requests on the same instance share one fetch
  // rather than each pulling their own copy of the blob.
  if (!rosterInFlight) {
    rosterInFlight = buildEnhancedRepresentatives()
      .then(reps => {
        // Never memoise an empty roster — buildEnhancedRepresentatives returns
        // [] on upstream failure, and caching that would hide a real outage
        // behind a full TTL window. Same guard as cachedFetch's.
        if (reps.length > 0) {
          rosterMemo = { data: reps, expiresAt: Date.now() + ROSTER_MEMO_TTL_MS, congress };
        }
        return reps;
      })
      .finally(() => {
        rosterInFlight = null;
      });
  }

  return (await rosterInFlight).slice();
}

async function buildEnhancedRepresentatives(): Promise<EnhancedRepresentative[]> {
  try {
    logger.debug('Starting to fetch all enhanced representatives data');
    const [legislators, socialMedia] = await Promise.all([
      fetchCurrentLegislators(),
      fetchSocialMediaData(),
    ]);

    logger.debug('Fetched legislators and social media data', {
      legislatorsCount: legislators.length,
      socialMediaCount: socialMedia.length,
    });

    // Filter for current 119th Congress members only
    const currentLegislators = filterCurrentCongress(legislators);

    // Include ALL current members (voting + non-voting delegates)
    // Constitutional distinction: Article I grants voting power only to state representatives
    // Article IV, Section 3 allows territorial delegates with non-voting status
    const allCurrentMembers = currentLegislators.filter(legislator => {
      const currentTerm = legislator.terms[legislator.terms.length - 1];
      return !!currentTerm; // Include if they have a current term
    });

    // Count breakdown for logging
    const memberBreakdown = allCurrentMembers.reduce(
      (acc, leg) => {
        const currentTerm = leg.terms[leg.terms.length - 1];
        if (currentTerm) {
          const nonVotingTerritories = ['DC', 'PR', 'VI', 'GU', 'AS', 'MP'];
          const isNonVoting = nonVotingTerritories.includes(currentTerm.state);

          if (currentTerm.type === 'sen') acc.senators++;
          else if (currentTerm.type === 'rep' && !isNonVoting) acc.votingRepresentatives++;
          else if (currentTerm.type === 'rep' && isNonVoting) acc.nonVotingDelegates++;
          else acc.other++;
        }
        return acc;
      },
      { senators: 0, votingRepresentatives: 0, nonVotingDelegates: 0, other: 0 }
    );

    logger.debug('Loaded all current 119th Congress members (including territorial delegates)', {
      originalCount: legislators.length,
      current119thCount: currentLegislators.length,
      allMembersCount: allCurrentMembers.length,
      breakdown: memberBreakdown,
      note: 'Non-voting delegates marked per Article IV, Section 3',
    });

    const enhanced: EnhancedRepresentative[] = allCurrentMembers
      .map(legislator => {
        const bioguideId = legislator.id.bioguide;
        const social = socialMedia.find(s => s.bioguide === bioguideId);
        const currentTerm = latestCurrentTerm(legislator.terms);

        // Skip legislators without a current term
        if (!currentTerm) {
          logger.warn('No current term found for legislator in bulk processing', { bioguideId });
          return null;
        }

        // Calculate years in current office (current consecutive tenure in specific chamber)
        const calculateYearsInOffice = () => {
          const currentChamber = currentTerm.type === 'sen' ? 'sen' : 'rep';

          // Find the first term in the current chamber to get when they first entered this office
          const chamberTerms = legislator.terms
            .filter(term => term.type === currentChamber && term.start)
            .sort((a, b) => new Date(a.start!).getTime() - new Date(b.start!).getTime());

          // Use the first term in this chamber, not the current term
          const firstChamberTerm = chamberTerms[0];
          const startOfCurrentService = firstChamberTerm
            ? new Date(firstChamberTerm.start || '')
            : new Date(currentTerm.start || '');

          const daysSinceStart =
            (new Date().getTime() - startOfCurrentService.getTime()) / (1000 * 60 * 60 * 24);

          return Math.round(daysSinceStart / 365.25); // Convert to years, accounting for leap years
        };

        // Calculate next election based on chamber and current term
        const calculateNextElection = () => {
          if (currentTerm.type === 'sen') {
            const seatClass = currentTerm.class;
            if (seatClass === 1 || seatClass === 2 || seatClass === 3) {
              return getNextSenateElection(currentTerm.state, seatClass).toString();
            }
            // No class: derive the cycle from the term end (terms end Jan 3
            // after the November election), else fall back to the state's
            // nearest Senate election.
            const endYear = parseInt(currentTerm.end?.split('-')[0] || '', 10);
            if (!Number.isNaN(endYear)) {
              return getNextSenateElectionFromTermEnd(endYear).toString();
            }
            return getNextSenateElection(currentTerm.state).toString();
          }
          // House members serve 2-year terms, all up for election in even years
          return getNextHouseElection().toString();
        };

        // Determine voting status and role (constitutional authority)
        const { votingMember, role } = determineVotingStatusAndRole(
          currentTerm.state,
          currentTerm.type
        );

        return {
          bioguideId: legislator.id.bioguide,
          name: goesByName(legislator.name, legislator.id.bioguide),
          firstName: legislator.name.first,
          lastName: legislator.name.last,
          party: currentTerm.party,
          state: currentTerm.state,
          district: currentTerm.district?.toString(),
          chamber: currentTerm.type === 'sen' ? 'Senate' : 'House',
          title: currentTerm.type === 'sen' ? 'U.S. Senator' : 'U.S. Representative',
          votingMember,
          role,
          imageUrl: `/api/representative-photo/${legislator.id.bioguide}`, // Add photo URL
          yearsInOffice: calculateYearsInOffice(),
          nextElection: termHasEnded(currentTerm) ? undefined : calculateNextElection(),
          terms: [...legislator.terms]
            .reverse() // newest first, also for two terms in one Congress
            .map(term => {
              // Extract congress number from years (approximate)
              const startYear = parseInt(term.start?.split('-')[0] || '0');
              const congress = Math.floor((startYear - 1789) / 2) + 1;

              return {
                congress: congress.toString(),
                startYear: term.start?.split('-')[0] || 'Unknown',
                endYear: term.end?.split('-')[0] || 'Unknown',
                chamber: term.type === 'sen' ? 'Senate' : 'House',
                party: term.party,
                state: term.state,
                district: term.district?.toString(),
                office: term.office,
                stateRank: term.state_rank,
                class: term.class,
              };
            })
            .sort((a, b) => parseInt(b.congress) - parseInt(a.congress)),
          committees: [],

          fullName: {
            first: legislator.name.first,
            middle: legislator.name.middle,
            last: legislator.name.last,
            suffix: legislator.name.suffix,
            nickname: legislator.name.nickname,
            official: legislator.name.official_full,
          },

          bio: {
            birthday: legislator.bio.birthday,
            gender: legislator.bio.gender,
            religion: legislator.bio.religion,
          },

          currentTerm: {
            start: currentTerm.start,
            end: currentTerm.end,
            office: currentTerm.office,
            phone: currentTerm.phone,
            address: currentTerm.address,
            website: currentTerm.url,
            contactForm: currentTerm.contact_form,
            rssUrl: currentTerm.rss_url,
            stateRank: currentTerm.state_rank,
            class: currentTerm.class,
          },

          socialMedia: social?.social
            ? {
                twitter: social.social.twitter,
                facebook: social.social.facebook,
                youtube: social.social.youtube,
                instagram: social.social.instagram,
                mastodon: social.social.mastodon,
              }
            : undefined,

          ids: {
            govtrack: legislator.id.govtrack,
            opensecrets: legislator.id.opensecrets,
            votesmart: legislator.id.votesmart,
            fec: legislator.id.fec,
            cspan: legislator.id.cspan,
            wikipedia: legislator.id.wikipedia,
            wikidata: legislator.id.wikidata,
            ballotpedia: legislator.id.ballotpedia,
          },

          leadershipRoles: legislator.leadership_roles,
          ...(termHasEnded(currentTerm) ? { termEnded: true } : {}),
          ...(legislator.fromClerkList ? { fromClerkList: legislator.fromClerkList } : {}),
        } as EnhancedRepresentative;
      })
      .filter((rep): rep is EnhancedRepresentative => rep !== null);

    logger.debug('Successfully processed enhanced representatives', {
      count: enhanced.length,
    });

    logger.info('Successfully got all enhanced representatives', {
      count: enhanced.length,
    });

    return enhanced;
  } catch (error) {
    logger.error('Error getting all enhanced representatives', error as Error);
    return [];
  }
}

/**
 * Get OpenSecrets ID for improved FEC matching
 */
export function getOpenSecretsId(
  bioguideId: string,
  enhanced?: EnhancedRepresentative
): string | null {
  if (enhanced?.ids?.opensecrets) {
    return enhanced.ids.opensecrets;
  }

  // Could also fetch this individually if needed
  return null;
}

/**
 * Get FEC IDs from congress-legislators data
 */
export function getFECIds(bioguideId: string, enhanced?: EnhancedRepresentative): string[] {
  if (enhanced?.ids?.fec) {
    return enhanced.ids.fec;
  }

  return [];
}
