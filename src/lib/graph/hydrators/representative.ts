/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Representative Neighborhood Hydrator
 *
 * Builds a graph neighborhood for a legislator from 5 parallel data sources:
 * 1. Enhanced rep data → serves_on edges to committees
 * 2. FEC contributions → donated_to edges from organizations
 * 3. Voting records → voted_on edges to bills
 * 4. Sponsored bills → sponsored edges to bills
 * 5. Influence chains (cached) → enriches lobbying_matches edges
 *
 * Pattern: influence-chain-analyzer.ts
 */

import { getCurrentCongressNumber } from '@/lib/data/congressional-constants';
import logger from '@/lib/logging/simple-logger';
import { getEnhancedRepresentative } from '@/features/representatives/services/congress.service';
import { getFECIdFromBioguide } from '@/lib/data/bioguide-fec-mapping';
import { fecApiService } from '@/lib/fec/fec-api-service';
import { batchVotingService } from '@/features/representatives/services/batch-voting-service';
import { trackVoteLoad } from '@/features/representatives/services/vote-load';
import { getCurrentElectionCycle } from '@/lib/intelligence/analyzers/shared';
import {
  toCanonicalId,
  toEdgeId,
  normalizeOrgName,
  formatNodeLabel,
  toTitleCase,
} from '../normalize';
import type { GraphNode, GraphEdge } from '@/types/graph';
import type { HydrationSource } from '../types';

const MAX_CONTRIBUTIONS = 200;
const MAX_VOTES = 50;

interface HydrationPlan {
  center: GraphNode;
  sources: HydrationSource[];
}

export async function hydrateRepresentative(bioguideId: string): Promise<HydrationPlan | null> {
  const upperId = bioguideId.toUpperCase();
  const rep = await getEnhancedRepresentative(upperId);
  if (!rep) {
    logger.warn('[Graph:Rep] Representative not found', { bioguideId: upperId });
    return null;
  }

  const centerId = toCanonicalId('representative', upperId);
  const now = new Date().toISOString();

  const center: GraphNode = {
    id: centerId,
    type: 'representative',
    label: formatNodeLabel('representative', {
      name: rep.name,
      party: rep.party,
      state: rep.state,
    }),
    properties: {
      name: rep.name,
      party: rep.party,
      state: rep.state,
      district: rep.district,
      chamber: rep.chamber,
      title: rep.title,
      imageUrl: rep.imageUrl,
    },
    dataAsOf: now,
    profileUrl: `/representative/${upperId}`,
    sourceUrl: `https://bioguide.congress.gov/search/bio/${upperId}`,
    sourceLabel: 'Biographical Directory of Congress',
  };

  const sources: HydrationSource[] = [
    {
      name: 'committees',
      fetch: () => hydrateCommittees(centerId, rep.committees ?? [], now),
    },
    {
      name: 'contributions',
      fetch: () => hydrateContributions(centerId, upperId, now),
    },
    {
      name: 'votes',
      fetch: () => hydrateVotes(centerId, upperId, rep.chamber, now),
    },
  ];

  return { center, sources };
}

async function hydrateCommittees(
  repId: string,
  committees: Array<{
    name: string;
    role?: string;
    title?: string;
    thomas_id?: string;
    id?: string;
  }>,
  dataAsOf: string
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  for (const committee of committees) {
    const cmteCode = committee.id ?? committee.thomas_id ?? committee.name;
    const cmteId = toCanonicalId('committee', cmteCode);

    nodes.push({
      id: cmteId,
      type: 'committee',
      label: formatNodeLabel('committee', { name: committee.name }),
      properties: { name: committee.name, code: cmteCode },
      dataAsOf,
      sourceUrl: `https://www.congress.gov/committee/${cmteCode}`,
      sourceLabel: 'Congress.gov',
    });

    edges.push({
      id: toEdgeId(repId, 'serves_on', cmteId),
      type: 'serves_on',
      sourceId: repId,
      targetId: cmteId,
      label: `Serves on ${committee.name}`,
      properties: { role: committee.role ?? committee.title ?? 'Member' },
      weight:
        (committee.role ?? committee.title) === 'Chair' ||
        (committee.role ?? committee.title) === 'Ranking Member'
          ? 1.0
          : 0.5,
      confidence: 1.0,
      dataAsOf,
      sourceLabel: 'Congress.gov',
    });
  }

  return { nodes, edges };
}

async function hydrateContributions(
  repId: string,
  bioguideId: string,
  dataAsOf: string
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const fecId = getFECIdFromBioguide(bioguideId);
  if (!fecId) return { nodes, edges };

  const cycle = getCurrentElectionCycle();
  const contributions = await fecApiService.getSampleContributions(fecId, cycle, MAX_CONTRIBUTIONS);

  // Aggregate by employer (organization)
  const orgTotals = new Map<
    string,
    { total: number; count: number; earliestDate: string; latestDate: string }
  >();
  for (const contrib of contributions) {
    const employer = contrib.contributor_employer?.trim();
    if (
      !employer ||
      employer === 'SELF-EMPLOYED' ||
      employer === 'RETIRED' ||
      employer === 'N/A' ||
      employer === 'NONE'
    ) {
      continue;
    }
    const key = employer.toUpperCase();
    const existing = orgTotals.get(key) ?? { total: 0, count: 0, earliestDate: '', latestDate: '' };
    existing.total += contrib.contribution_receipt_amount;
    existing.count += 1;
    const receiptDate = contrib.contribution_receipt_date;
    if (receiptDate && (!existing.earliestDate || receiptDate < existing.earliestDate)) {
      existing.earliestDate = receiptDate;
    }
    if (receiptDate && receiptDate > existing.latestDate) {
      existing.latestDate = receiptDate;
    }
    orgTotals.set(key, existing);
  }

  // Sort by total amount, take top 30
  const sorted = Array.from(orgTotals.entries())
    .sort(([, a], [, b]) => b.total - a.total)
    .slice(0, 30);

  const maxAmount = sorted[0]?.[1]?.total ?? 1;

  for (const [orgName, data] of sorted) {
    const orgId = toCanonicalId('organization', normalizeOrgName(orgName));

    const displayName = toTitleCase(orgName);

    nodes.push({
      id: orgId,
      type: 'organization',
      label: formatNodeLabel('organization', { name: displayName }),
      properties: { name: orgName },
      dataAsOf,
      sourceUrl: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${fecId}&contributor_employer=${encodeURIComponent(orgName)}`,
      sourceLabel: 'FEC individual contributions',
    });

    edges.push({
      id: toEdgeId(orgId, 'donated_to', repId),
      type: 'donated_to',
      sourceId: orgId,
      targetId: repId,
      label: `$${data.total.toLocaleString()} from ${displayName} employees`,
      properties: {
        amount: data.total,
        contributionCount: data.count,
        cycle,
      },
      weight: Math.min(data.total / maxAmount, 1.0),
      confidence: 0.9,
      temporal: data.latestDate
        ? {
            date: data.latestDate,
            period: `${cycle} cycle`,
            firstSeen: data.earliestDate || data.latestDate,
            lastSeen: data.latestDate,
          }
        : undefined,
      dataAsOf,
      sourceUrl: `https://www.fec.gov/data/receipts/individual-contributions/?committee_id=${fecId}&contributor_employer=${encodeURIComponent(orgName)}`,
      sourceLabel: 'FEC individual contributions',
    });
  }

  return { nodes, edges };
}

async function hydrateVotes(
  repId: string,
  bioguideId: string,
  chamber: 'House' | 'Senate',
  dataAsOf: string
): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const congress = getCurrentCongressNumber();
  const load = trackVoteLoad();
  const votes =
    chamber === 'House'
      ? await batchVotingService.getHouseMemberVotes(
          bioguideId,
          congress,
          undefined,
          MAX_VOTES,
          false,
          load.onIncomplete
        )
      : await batchVotingService.getSenateMemberVotes(bioguideId, congress, undefined, MAX_VOTES);

  // Thrown, so the graph lists votes as a source that failed.
  if (!load.isUsableSample()) throw new Error('Votes could not be loaded');

  for (const vote of votes) {
    if (!vote.bill) continue;

    const billCongress = vote.bill.congress || congress;
    const billNumber = vote.bill.number ?? vote.bill.title ?? vote.voteId;
    const billId = toCanonicalId('bill', `${billCongress}-${billNumber}`);

    // Only add bill node if not already added (dedup)
    if (!nodes.some(n => n.id === billId)) {
      // Build profileUrl only when billNumber is a valid bill identifier (e.g. "HR 1234", "SJRES 12")
      // — not when it fell back to a title string or vote ID
      const billMatch = billNumber.match(/^(HR|S|HRES|SRES|HJRES|SJRES|HCONRES|SCONRES)\s*(\d+)$/i);
      const profileUrl = billMatch
        ? `/bill/${billCongress}-${billMatch[1]!.toLowerCase()}-${billMatch[2]!}`
        : undefined;

      nodes.push({
        id: billId,
        type: 'bill',
        label: formatNodeLabel('bill', {
          title: vote.bill.title ?? vote.question,
          number: billNumber,
        }),
        properties: {
          title: vote.bill.title ?? vote.question,
          number: billNumber,
          congress: billCongress,
        },
        dataAsOf,
        profileUrl,
        sourceLabel: 'Congress.gov',
      });
    }

    const position = vote.position?.toLowerCase() ?? 'unknown';
    edges.push({
      id: toEdgeId(repId, 'voted_on', billId),
      type: 'voted_on',
      sourceId: repId,
      targetId: billId,
      label: `Voted ${position} on ${billNumber}`,
      properties: {
        position,
        result: vote.result,
        rollCallNumber: vote.rollCallNumber,
      },
      weight: 0.5,
      confidence: 1.0,
      temporal: vote.date ? { date: vote.date } : undefined,
      dataAsOf,
      sourceLabel: 'Congressional roll call record',
    });
  }

  return { nodes, edges };
}
