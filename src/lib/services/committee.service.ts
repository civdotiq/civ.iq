/**
 * Committee Service - Shared data fetching for committees
 * Used by both API routes and server components
 */

import { cachedFetch, cache } from '@/lib/cache';
import logger from '@/lib/logging/simple-logger';
import type { Committee, CommitteeMember } from '@/types/committee';
import { COMMITTEE_ID_MAP } from '@/types/committee';
import { getCommitteeJurisdiction } from '@/lib/data/committee-jurisdictions';
import { isCongressionalSystemCode } from '@/lib/data/route-slugs';
import {
  fetchCommittees,
  fetchCommitteeMemberships,
  getAllEnhancedRepresentatives,
} from '@/features/representatives/services/congress.service';
import { rosterTtl } from '@/lib/cache/roster-ttl';

// Helper function to parse subcommittee IDs (e.g., "SSGA20" -> { parentId: "SSGA", subcommitteeNum: "20" })
function parseSubcommitteeId(committeeId: string): {
  isSubcommittee: boolean;
  parentId: string;
  subcommitteeNum: string;
} {
  const upperCommitteeId = committeeId.toUpperCase();

  // Pattern: 4 letters (parent) + 2 digits (subcommittee number)
  // Examples: SSGA20, HSAG14, SSEV10
  const match = upperCommitteeId.match(/^([A-Z]{4})(\d{2})$/);

  if (match && match[1] && match[2]) {
    return {
      isSubcommittee: true,
      parentId: match[1],
      subcommitteeNum: match[2],
    };
  }

  return {
    isSubcommittee: false,
    parentId: upperCommitteeId,
    subcommitteeNum: '',
  };
}

// Helper function to get committee metadata
function getCommitteeMetadata(committeeId: string) {
  const upperCommitteeId = committeeId.toUpperCase();

  // Check if it's a known committee ID (including numbered variants)
  if (COMMITTEE_ID_MAP[upperCommitteeId]) {
    return {
      id: upperCommitteeId,
      name: COMMITTEE_ID_MAP[upperCommitteeId].name,
      chamber: COMMITTEE_ID_MAP[upperCommitteeId].chamber as 'House' | 'Senate',
    };
  }

  // Try to find base committee ID by removing trailing numbers
  const baseCommitteeId = upperCommitteeId.replace(/\d+$/, '');
  if (COMMITTEE_ID_MAP[baseCommitteeId]) {
    return {
      id: upperCommitteeId,
      name: COMMITTEE_ID_MAP[baseCommitteeId].name,
      chamber: COMMITTEE_ID_MAP[baseCommitteeId].chamber as 'House' | 'Senate',
    };
  }

  // Fallback for unknown committee IDs
  const isHouse = upperCommitteeId.startsWith('H');
  const isSenate = upperCommitteeId.startsWith('S');

  return {
    id: upperCommitteeId,
    name: `${isHouse ? 'House' : isSenate ? 'Senate' : 'Joint'} Committee ${upperCommitteeId}`,
    chamber: (isHouse ? 'House' : isSenate ? 'Senate' : 'Joint') as 'House' | 'Senate' | 'Joint',
  };
}

// Fetch committee data from congress-legislators
async function fetchCommitteeFromCongressLegislators(
  committeeId: string
): Promise<Committee | null> {
  // v2: member names as they go by ("Bernie Sanders").
  // v4: names checked against members' official sites (src/data/member-names.ts).
  // v5: subcommittee ids are the full ID ("SSJU01"), not the suffix.
  const cacheKey = `committee-real-v5-${committeeId}`;

  return cachedFetch(
    cacheKey,
    async () => {
      try {
        logger.info('Fetching committee data from congress-legislators', { committeeId });

        // Check if this is a subcommittee ID (e.g., "SSGA20")
        const subcommitteeInfo = parseSubcommitteeId(committeeId);

        // Get committees and memberships data from congress-legislators
        const [committees, memberships, allRepresentatives] = await Promise.all([
          fetchCommittees(),
          fetchCommitteeMemberships(),
          getAllEnhancedRepresentatives(),
        ]);

        logger.info('Fetched data counts', {
          committeesCount: committees.length,
          membershipsCount: memberships.length,
          representativesCount: allRepresentatives.length,
          isSubcommittee: subcommitteeInfo.isSubcommittee,
          parentId: subcommitteeInfo.parentId,
          subcommitteeNum: subcommitteeInfo.subcommitteeNum,
        });

        // Find the committee by ID (try both exact match and variations)
        // For subcommittees, look up the parent committee first
        const searchId = subcommitteeInfo.isSubcommittee ? subcommitteeInfo.parentId : committeeId;

        const committee = committees.find(
          c =>
            c.thomas_id === searchId ||
            c.thomas_id === searchId.toUpperCase() ||
            c.house_committee_id === searchId ||
            c.senate_committee_id === searchId
        );

        if (!committee) {
          logger.warn('Committee not found in congress-legislators data', {
            committeeId,
          });
          return null;
        }

        // Find committee memberships for this committee
        const committeeMembers: CommitteeMember[] = [];
        const subcommitteeMembersMap = new Map<string, CommitteeMember[]>();
        const leadership = {
          chair: undefined as CommitteeMember | undefined,
          rankingMember: undefined as CommitteeMember | undefined,
        };

        for (const membership of memberships) {
          // Find committee membership for this specific committee
          const memberCommittee = membership.committees.find(
            c => c.thomas_id === committee.thomas_id
          );

          if (memberCommittee) {
            // Find the representative data
            const representative = allRepresentatives.find(
              rep => rep.bioguideId === membership.bioguide
            );

            if (representative) {
              const role = memberCommittee.title || 'Member';
              const lower = role.toLowerCase();
              // Order matters: "Vice Chair" contains "Chair", so Vice and
              // Ranking must be matched before the bare Chair fallback.
              const normalizedRole = lower.includes('ranking')
                ? ('Ranking Member' as const)
                : lower.includes('vice')
                  ? ('Vice Chair' as const)
                  : lower.includes('chair')
                    ? ('Chair' as const)
                    : ('Member' as const);

              // Use committee-specific party designation (majority/minority)
              const committeeParty = memberCommittee.party;
              const actualParty =
                committee.type === 'senate'
                  ? committeeParty === 'majority'
                    ? 'Republican'
                    : representative.party
                  : committeeParty === 'majority'
                    ? 'Republican'
                    : representative.party;

              const correctedRepresentative = {
                ...representative,
                party: actualParty,
              };

              const member: CommitteeMember = {
                representative: correctedRepresentative,
                role: normalizedRole,
                joinedDate: '2023-01-03',
                rank: memberCommittee.rank || committeeMembers.length + 1,
                subcommittees: [],
              };

              committeeMembers.push(member);

              // Assign leadership roles based on title. Must check Ranking
              // and Vice before Chair — "Vice Chair" contains "chair".
              const title = (memberCommittee.title || '').toLowerCase();
              if (title.includes('ranking')) {
                leadership.rankingMember = { ...member, role: 'Ranking Member' };
              } else if (title.includes('chair') && !title.includes('vice')) {
                leadership.chair = { ...member, role: 'Chair' };
              }
            }
          }

          // Also check for subcommittee memberships
          if (committee.subcommittees) {
            for (const subcommittee of committee.subcommittees) {
              const subcommitteeFullId = `${committee.thomas_id}${subcommittee.thomas_id}`;
              const memberSubcommittee = membership.committees.find(
                c => c.thomas_id === subcommitteeFullId
              );

              if (memberSubcommittee) {
                const representative = allRepresentatives.find(
                  rep => rep.bioguideId === membership.bioguide
                );

                if (representative) {
                  const role = memberSubcommittee.title || 'Member';
                  const subLower = role.toLowerCase();
                  const normalizedRole = subLower.includes('ranking')
                    ? ('Ranking Member' as const)
                    : subLower.includes('vice')
                      ? ('Vice Chair' as const)
                      : subLower.includes('chair')
                        ? ('Chair' as const)
                        : ('Member' as const);

                  const subCommitteeParty = memberSubcommittee.party;
                  const subActualParty =
                    committee.type === 'senate'
                      ? subCommitteeParty === 'majority'
                        ? 'Republican'
                        : representative.party
                      : subCommitteeParty === 'majority'
                        ? 'Republican'
                        : representative.party;

                  const correctedSubRepresentative = {
                    ...representative,
                    party: subActualParty,
                  };

                  const subMember: CommitteeMember = {
                    representative: correctedSubRepresentative,
                    role: normalizedRole,
                    joinedDate: '2023-01-03',
                    rank: memberSubcommittee.rank || 999,
                    subcommittees: [],
                  };

                  if (!subcommitteeMembersMap.has(subcommitteeFullId)) {
                    subcommitteeMembersMap.set(subcommitteeFullId, []);
                  }
                  subcommitteeMembersMap.get(subcommitteeFullId)!.push(subMember);
                }
              }
            }
          }
        }

        // If no chair/ranking member found, assign based on party
        if (!leadership.chair || !leadership.rankingMember) {
          const republicans = committeeMembers.filter(m => m.representative.party === 'Republican');
          const democrats = committeeMembers.filter(m => m.representative.party === 'Democratic');

          if (!leadership.chair && republicans.length > 0) {
            leadership.chair = { ...republicans[0]!, role: 'Chair' };
          }
          if (!leadership.rankingMember && democrats.length > 0) {
            leadership.rankingMember = { ...democrats[0]!, role: 'Ranking Member' };
          }
        }

        // Clean up verbose jurisdiction text
        let cleanJurisdiction = committee.jurisdiction || `${committee.name} jurisdiction`;
        if (
          committee.thomas_id === 'SSAP' &&
          cleanJurisdiction.includes('responsible for legislation allocating federal funds')
        ) {
          cleanJurisdiction =
            'Responsible for federal spending bills and discretionary budget allocations.';
        }

        const result: Committee = {
          id: committee.thomas_id,
          thomas_id: committee.thomas_id,
          name: committee.name,
          chamber:
            committee.type === 'house' ? 'House' : committee.type === 'senate' ? 'Senate' : 'Joint',
          jurisdiction: cleanJurisdiction,
          type: 'Standing',
          leadership: {
            chair: leadership.chair,
            rankingMember: leadership.rankingMember,
          },
          members: committeeMembers,
          subcommittees:
            committee.subcommittees?.map(sub => {
              const subcommitteeFullId = `${committee.thomas_id}${sub.thomas_id}`;
              const subMembers = subcommitteeMembersMap.get(subcommitteeFullId) || [];
              const subChair = subMembers.find(m => m.role === 'Chair');
              const finalMembers = subMembers.length > 0 ? subMembers : [];

              return {
                // The full ID ("SSJU01"): pages link /committee/{id}, and the
                // bare suffix gave /committee/01 (v5 cache key since).
                id: subcommitteeFullId,
                name: sub.name,
                chair: subChair?.representative || leadership.chair?.representative,
                focus: `${sub.name} subcommittee`,
                members: finalMembers,
              };
            }) || [],
          url: `https://www.congress.gov/committee/${committee.thomas_id.toLowerCase()}`,
          lastUpdated: new Date().toISOString(),
        };

        logger.info('Successfully built committee from congress-legislators data', {
          committeeId,
          committeeName: result.name,
          memberCount: result.members.length,
          hasChair: !!result.leadership.chair,
          hasRankingMember: !!result.leadership.rankingMember,
          subcommitteeCount: result.subcommittees.length,
        });

        // If this was a subcommittee request, return subcommittee-focused response
        if (subcommitteeInfo.isSubcommittee && committee.subcommittees) {
          const targetSubcommittee = committee.subcommittees.find(
            sub => sub.thomas_id === subcommitteeInfo.subcommitteeNum
          );

          if (targetSubcommittee) {
            const subcommitteeFullId = `${committee.thomas_id}${targetSubcommittee.thomas_id}`;
            const subMembers = subcommitteeMembersMap.get(subcommitteeFullId) || [];
            const subChair = subMembers.find(m => m.role === 'Chair');
            const subRankingMember = subMembers.find(m => m.role === 'Ranking Member');

            logger.info('Returning subcommittee-focused response', {
              requestedId: committeeId,
              parentCommittee: committee.thomas_id,
              subcommitteeName: targetSubcommittee.name,
              subcommitteeMemberCount: subMembers.length,
            });

            const subcommitteeResult: Committee = {
              id: subcommitteeFullId,
              thomas_id: subcommitteeFullId,
              name: targetSubcommittee.name,
              chamber: result.chamber,
              jurisdiction: `Subcommittee of ${committee.name}. Parent committee: ${committee.thomas_id}`,
              type: 'Select',
              leadership: {
                chair: subChair,
                rankingMember: subRankingMember,
              },
              members: subMembers,
              subcommittees: [],
              url: `https://www.congress.gov/committee/${committee.thomas_id.toLowerCase()}`,
              lastUpdated: new Date().toISOString(),
            };

            return subcommitteeResult;
          }
        }

        return result;
      } catch (error) {
        logger.error('Error fetching committee from Congress.gov', error as Error, {
          committeeId,
        });
        return null;
      }
    },
    rosterTtl(24 * 60 * 60) // at most 24 hours
  );
}

// Generate empty committee data when real data is unavailable
function generateEmptyCommitteeData(committeeId: string): Committee {
  const metadata = getCommitteeMetadata(committeeId);

  logger.warn('Committee data unavailable - returning empty structure', {
    committeeId,
    reason: 'Real committee data not found in congress-legislators API',
  });

  return {
    id: metadata.id,
    thomas_id: committeeId,
    name: metadata.name,
    chamber: metadata.chamber,
    jurisdiction: 'Committee data loading from Congress.gov...',
    type: 'Standing',
    leadership: {
      chair: undefined,
      rankingMember: undefined,
    },
    members: [],
    subcommittees: [],
    url: `https://www.congress.gov/committee/${committeeId.toLowerCase()}`,
    lastUpdated: new Date().toISOString(),
  };
}

// Helper function to resolve committee ID from various formats
export function resolveCommitteeId(inputId: string): string {
  const upperInputId = inputId.toUpperCase();

  // Special case mappings
  const redirectMappings: Record<string, string> = {
    HSHL: 'HSHM',
  };

  if (redirectMappings[upperInputId]) {
    return redirectMappings[upperInputId];
  }

  // Check if this is a subcommittee ID pattern (4 letters + 2 digits)
  const subcommitteePattern = /^[A-Z]{4}\d{2}$/;
  if (subcommitteePattern.test(upperInputId)) {
    return upperInputId;
  }

  // Try exact match first
  if (COMMITTEE_ID_MAP[upperInputId]) {
    return upperInputId;
  }

  // Try base ID without numbers
  const baseId = upperInputId.replace(/\d+$/, '');
  if (COMMITTEE_ID_MAP[baseId]) {
    return baseId;
  }

  // Try to find by name matching
  const matchingEntry = Object.entries(COMMITTEE_ID_MAP).find(([_, info]) => {
    const slugifiedName = info.name
      .replace(/\s+/g, '-')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '');
    return slugifiedName === inputId.toLowerCase();
  });

  if (matchingEntry) {
    return matchingEntry[0];
  }

  return inputId;
}

export type CommitteeLookup =
  { status: 'found'; committee: Committee } | { status: 'not_found' } | { status: 'unavailable' };

/**
 * Committee data for a page, telling "no such committee" apart from "the
 * source failed": pages 404 only on the first and show a noindexed "couldn't
 * load" state on the second (getCommitteeDataService answers both with an
 * empty placeholder, which made /committee/ZZZZ99 a page titled "Joint
 * Committee ZZZZ99").
 *
 * The roster of record is congress-legislators' committees-current.yaml.
 * fetchCommittees() answers [] when that fetch fails (and never caches it),
 * so an empty list is a failure, while a list without the ID proves it
 * doesn't exist. A subcommittee must be listed under its parent: SSJU99
 * used to render the Judiciary Committee itself.
 */
export async function lookupCommittee(rawCommitteeId: string): Promise<CommitteeLookup> {
  const committeeId = resolveCommitteeId(rawCommitteeId).toUpperCase();
  if (!isCongressionalSystemCode(committeeId)) return { status: 'not_found' };

  const committees = await fetchCommittees().catch(() => []);
  if (committees.length === 0) return { status: 'unavailable' };
  const { isSubcommittee, parentId, subcommitteeNum } = parseSubcommitteeId(committeeId);
  const parent = committees.find(c => c.thomas_id === parentId);
  if (!parent) return { status: 'not_found' };
  if (isSubcommittee && !parent.subcommittees?.some(s => s.thomas_id === subcommitteeNum)) {
    return { status: 'not_found' };
  }

  const committee = await fetchCommitteeFromCongressLegislators(committeeId).catch(() => null);
  if (!committee) return { status: 'unavailable' };
  const jurisdiction = getCommitteeJurisdiction(committeeId);
  return { status: 'found', committee: jurisdiction ? { ...committee, jurisdiction } : committee };
}

/**
 * Get committee data - main entry point
 * Used by both API routes and server components
 */
export async function getCommitteeDataService(
  rawCommitteeId: string,
  bypassCache = false
): Promise<Committee | null> {
  const committeeId = resolveCommitteeId(rawCommitteeId);

  logger.info('Committee service request', {
    rawCommitteeId,
    resolvedCommitteeId: committeeId,
    wasResolved: rawCommitteeId !== committeeId,
    bypassCache,
  });

  // If cache bypass requested, delete cached entry first
  if (bypassCache) {
    const cacheKey = `committee-real-v5-${committeeId}`;
    await cache.delete(cacheKey);
    logger.info('Cache bypassed - deleted cached entry', { cacheKey });
  }

  // Members and leadership always come from the live congress-legislators
  // source. The YAML carries no jurisdiction prose, so overlay the static
  // hand-curated jurisdiction text where we have it (committee-jurisdictions).
  // When the live source fails we fall through to the empty state ("data
  // unavailable") rather than present stale rosters as current.
  let committee: Committee | null = await fetchCommitteeFromCongressLegislators(committeeId);

  if (committee) {
    const jurisdiction = getCommitteeJurisdiction(committeeId);
    if (jurisdiction) {
      committee = { ...committee, jurisdiction };
    }
  }

  // Return empty data instead of null if nothing found
  if (!committee) {
    logger.warn('Committee data unavailable from all sources', { committeeId });
    committee = generateEmptyCommitteeData(committeeId);
  }

  return committee;
}
