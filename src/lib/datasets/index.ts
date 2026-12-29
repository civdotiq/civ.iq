/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Dataset Registry
 *
 * Maps dataset slugs to their generators. Used by the download API route
 * and the /open page to enumerate available datasets.
 */

import type { DatasetGenerator } from '@/types/dataset';
import { generateCongressMembers } from './generators/congress-members';
import { generateCommittees } from './generators/committees';
import { generateRecentBills } from './generators/recent-bills';
import { generateRecentVotes, generateVotePositions } from './generators/recent-votes';
import { generateCampaignFinance } from './generators/campaign-finance';
import { generateElectionResults2024 } from './generators/election-results-2024';
import { generateSenateStockTrades } from './generators/senate-stock-trades';
import { generateLobbyingFilings } from './generators/lobbying-filings';
import { generateFederalRegisterRules } from './generators/federal-register-rules';
import { currentCongressLabel } from '@/lib/data/congressional-constants';

export const DATASET_REGISTRY: DatasetGenerator[] = [
  {
    slug: 'congress-members',
    name: 'Congress Members',
    get description() {
      return `All current members of the ${currentCongressLabel()} with party, state, district, and contact info.`;
    },
    source: 'congress-legislators',
    sourceUrl: 'https://github.com/unitedstates/congress-legislators',
    approximateRows: '~540',
    // Stacked caches: 24h govCache over 6h Redis/file tiers over congress-legislators.
    freshness: 'Refreshed every 1–2 days',
    columnLabels: [
      'Bioguide ID',
      'Full Name',
      'First Name',
      'Last Name',
      'Party Affiliation',
      'State',
      'District',
      'Chamber',
      'Role',
      'Phone',
      'Website',
      'Years in Office',
      'Next Election',
      'Term Start',
      'Term End',
    ],
    keyColumn: 'bioguideId',
    generate: generateCongressMembers,
  },
  {
    slug: 'committees',
    name: 'Committees & Memberships',
    description: 'Congressional committees and their members with roles and seniority.',
    source: 'congress-legislators',
    sourceUrl: 'https://github.com/unitedstates/congress-legislators',
    approximateRows: '~3,000',
    // Rosters cache 6h; member names come through the congress-members chain.
    freshness: 'Refreshed every 1–2 days',
    columnLabels: [
      'Committee ID',
      'Committee Name',
      'Chamber',
      'Member Bioguide ID',
      'Member Name',
      'Member Party',
      'Member State',
      'Committee Role',
      'Rank',
    ],
    keyColumn: 'committeeId',
    generate: generateCommittees,
  },
  {
    slug: 'recent-bills',
    name: 'Recent Bills',
    get description() {
      return `The 250 most recently updated bills in the ${currentCongressLabel()}.`;
    },
    source: 'Congress.gov API',
    sourceUrl: 'https://api.congress.gov',
    approximateRows: '250',
    freshness: 'Updated hourly',
    columnLabels: [
      'Bill Number',
      'Title',
      'Type',
      'Congress',
      'Origin Chamber',
      'Introduced Date',
      'Last Updated',
      'Latest Action Date',
      'Latest Action',
    ],
    keyColumn: 'billNumber',
    generate: generateRecentBills,
  },
  {
    slug: 'recent-votes',
    name: 'Recent Votes',
    description: 'The 10 most recent roll-call vote summaries from each chamber.',
    source: 'Congress.gov + Senate.gov',
    sourceUrl: 'https://api.congress.gov',
    approximateRows: '~20',
    // Senate rolls come from the corpus synced daily by sync-senate-votes.yml.
    freshness: 'House hourly; Senate daily',
    columnLabels: [
      'Vote ID',
      'Chamber',
      'Date',
      'Question',
      'Description',
      'Result',
      'Yeas',
      'Nays',
      'Present',
      'Not Voting',
      'Bill Number',
      'Bill Title',
    ],
    keyColumn: 'voteId',
    generate: generateRecentVotes,
  },
  {
    slug: 'vote-positions',
    name: 'Vote Positions',
    description: 'Individual member voting positions for recent roll-call votes.',
    source: 'Congress.gov + Senate.gov + House Clerk',
    sourceUrl: 'https://api.congress.gov',
    approximateRows: '~10,000',
    // Same vote path as recent-votes.
    freshness: 'House hourly; Senate daily',
    columnLabels: [
      'Vote ID',
      'Vote Date',
      'Chamber',
      'Bioguide ID',
      'Member Name',
      'State',
      'Party',
      'Position',
      'Vote Question',
    ],
    keyColumn: 'voteId',
    generate: generateVotePositions,
  },
  {
    slug: 'campaign-finance',
    name: 'Campaign Finance',
    description: 'Campaign finance totals for all members of Congress from FEC.gov.',
    source: 'Federal Election Commission',
    sourceUrl: 'https://api.open.fec.gov',
    approximateRows: '~535',
    freshness: 'Updated daily',
    columnLabels: [
      'Bioguide ID',
      'FEC Candidate ID',
      'Full Name',
      'Party',
      'State',
      'District',
      'Office',
      'Election Cycle',
      'Total Receipts',
      'Total Disbursements',
      'Cash on Hand',
      'Individual Contributions',
      'PAC Contributions',
    ],
    keyColumn: 'bioguideId',
    generate: generateCampaignFinance,
  },
  {
    slug: 'election-results-2024',
    name: '2024 Election Results',
    description:
      'Precinct-aggregated election results for 2024: US House, President, Senate, Governor, and state legislature races.',
    source: 'MIT Election Data and Science Lab',
    sourceUrl: 'https://github.com/MEDSL/2024-elections-official',
    approximateRows: '~7,300',
    // Built by hand with scripts/process-election-data.ts; nothing regenerates it.
    freshness: 'Static snapshot from March 2026',
    columnLabels: [
      'District ID',
      'Office',
      'Democratic Votes',
      'Republican Votes',
      'Other Votes',
      'Total Votes',
      'Winner',
      'Margin',
      'Dem %',
      'Rep %',
    ],
    keyColumn: 'districtId',
    generate: generateElectionResults2024,
  },
  {
    slug: 'senate-stock-trades',
    name: 'Senate Stock Trades',
    description:
      'STOCK Act periodic transaction reports for U.S. Senators, including ticker, amount range, transaction type, and filing timeliness.',
    source: 'Congress Trading Monitor / Senate eFD',
    sourceUrl: 'https://efdsearch.senate.gov',
    approximateRows: '~3,000',
    // Upstream monitor refreshes daily, then a 24h Redis cache on top.
    freshness: 'Refreshed every 1–2 days',
    columnLabels: [
      'Bioguide ID',
      'Senator Name',
      'Transaction Date',
      'Ticker',
      'Asset Description',
      'Asset Type',
      'Transaction Type',
      'Amount Range',
      'Owner',
      'Filing Date',
      'Days to Disclose',
      'Late Filing',
      'Source URL',
    ],
    keyColumn: 'bioguideId',
    generate: generateSenateStockTrades,
  },
  {
    slug: 'lobbying-filings',
    name: 'Lobbying Disclosure Filings',
    description:
      'Complete Senate LDA quarterly reports (LD-2) for the corpus window, rolled up per organization per quarter. The full record, not a sample — totals, rankings and market shares are safe to compute. Amounts are plausibility-gated and amendments deduped.',
    source: 'Senate LDA API (CIV.IQ corpus mirror)',
    sourceUrl: 'https://lda.gov',
    approximateRows: '~124,000',
    freshness: 'Corpus refreshed weekly',
    columnLabels: [
      'Client + Quarter',
      'Client',
      'Quarter',
      'Registrants',
      'Amount',
      'Filings',
      'Issue Codes',
      'Government Entities',
      'Committee Codes',
    ],
    keyColumn: 'clientQuarter',
    // Row-level change detection would write ~16 MB to Redis on every download.
    // The corpus carries its own generatedAt stamp and freshness canary.
    skipDiff: true,
    generate: generateLobbyingFilings,
  },
  {
    slug: 'federal-register-rules',
    name: 'Federal Register Rules & Orders',
    description:
      'Recent proposed rules, final rules, and presidential documents from the Federal Register.',
    source: 'Federal Register API',
    sourceUrl: 'https://www.federalregister.gov',
    approximateRows: '~100',
    freshness: 'Updated hourly',
    columnLabels: [
      'Document Number',
      'Title',
      'Type',
      'Agencies',
      'Publication Date',
      'Effective Date',
      'Comment Close Date',
      'Abstract',
      'HTML URL',
      'PDF URL',
    ],
    keyColumn: 'documentNumber',
    generate: generateFederalRegisterRules,
  },
];

export function getDatasetBySlug(slug: string): DatasetGenerator | undefined {
  return DATASET_REGISTRY.find(d => d.slug === slug);
}
