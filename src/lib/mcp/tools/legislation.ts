/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import {
  getCurrentCongressNumber,
  getServedCongressRange,
  getCurrentSessionNumber,
} from '@/lib/data/congressional-constants';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { fetchBillFromCongress } from '@/lib/services/bill.service';
import { searchBillsByKeyword } from '@/lib/services/bill-search.service';
import { batchVotingService } from '@/features/representatives/services/batch-voting-service';
import { trackVoteLoad } from '@/features/representatives/services/vote-load';
import { READ_ONLY_EXTERNAL } from '@/lib/mcp/tool-annotations';
import logger from '@/lib/logging/simple-logger';
import { senateVoteFreshnessFields } from '@/features/representatives/services/senate-vote-freshness';

export function registerLegislationTools(server: McpServer): void {
  server.registerTool(
    'search_legislation',
    {
      title: 'Bill search',
      description:
        'Search for bills in Congress. Provide `query` for full-text keyword/topic search (e.g. "broadband", "veterans healthcare") via GovInfo\'s full-text bill index; results include a congress-type-number id you can pass to get_bill_details. Without `query`, returns the most recently updated bills (optionally filtered by type).',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(
            'Keyword or topic to full-text search bill text (e.g. "broadband"). Omit to list most recent bills.'
          ),
        congress: z
          .number()
          .int()
          .min(getServedCongressRange().first)
          .max(getServedCongressRange().last)
          .optional()
          .describe('Congress number (defaults to the current Congress; only it is covered)'),
        type: z
          .enum(['hr', 's', 'hjres', 'sjres', 'hconres', 'sconres', 'hres', 'sres'])
          .optional()
          .describe('Bill type filter'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results, default 20'),
      },
      annotations: READ_ONLY_EXTERNAL,
    },
    async ({ query, congress, type, limit }) => {
      try {
        // Keyword/topic path: Congress.gov can't full-text search, so route
        // through GovInfo's BILLS full-text index (real data, mapped back to
        // congress-type-number ids).
        if (query && query.trim()) {
          const results = await searchBillsByKeyword(query, {
            congress,
            type,
            limit: limit ?? 20,
          });
          return { content: [{ type: 'text' as const, text: JSON.stringify(results) }] };
        }

        const apiKey = process.env.CONGRESS_API_KEY;
        if (!apiKey) {
          return {
            content: [{ type: 'text' as const, text: 'Congress.gov API key not configured' }],
            isError: true,
          };
        }

        const congressNum = congress ?? getCurrentCongressNumber();
        const maxResults = Math.min(limit ?? 20, 50);

        // Congress.gov /bill/{congress} is a listing endpoint — no keyword search supported.
        // If a bill type is specified, use the type-specific endpoint.
        const basePath = type
          ? `https://api.congress.gov/v3/bill/${congressNum}/${type}`
          : `https://api.congress.gov/v3/bill/${congressNum}`;

        const url = `${basePath}?limit=${maxResults}&sort=updateDate+desc&format=json`;

        const response = await fetch(url, {
          headers: {
            Accept: 'application/json',
            'X-API-Key': apiKey,
          },
        });

        if (!response.ok) {
          return {
            content: [
              { type: 'text' as const, text: `Congress.gov API error: ${response.status}` },
            ],
            isError: true,
          };
        }

        const data = await response.json();
        const bills = (data.bills ?? []).map((b: Record<string, unknown>) => ({
          congress: b.congress,
          type: b.type,
          number: b.number,
          title: b.title,
          latestAction: b.latestAction,
          originChamber: b.originChamber,
          updateDate: b.updateDate,
        }));

        return { content: [{ type: 'text' as const, text: JSON.stringify(bills) }] };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'get_bill_details',
    {
      title: 'Bill details',
      description:
        'Get detailed information about a specific bill including sponsor, cosponsors, committees, actions, and policy area.',
      inputSchema: {
        billId: z
          .string()
          .describe(
            'Bill identifier in congress-type-number format (e.g., "119-hr-1" for H.R.1 in 119th Congress)'
          ),
      },
      annotations: READ_ONLY_EXTERNAL,
    },
    async ({ billId }) => {
      try {
        const bill = await fetchBillFromCongress(billId);
        if (!bill) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Bill not found: ${billId}. Use format: congress-type-number (e.g., "119-hr-1", "119-s-100")`,
              },
            ],
            isError: true,
          };
        }

        return { content: [{ type: 'text' as const, text: JSON.stringify(bill) }] };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'get_voting_history',
    {
      title: 'Voting history',
      description:
        "Get a legislator's recent voting record. Returns vote ID, bill info, position, result, and date. For senators, a second item gives checkedAt, latestVoteDate and stale (true when the Congressional Record lists Senate votes not yet in this list).",
      inputSchema: {
        bioguideId: z.string().describe('Congress bioguide identifier'),
        chamber: z.enum(['House', 'Senate']).describe('Chamber of the legislator'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Max votes to return, default 20'),
      },
      annotations: READ_ONLY_EXTERNAL,
    },
    async ({ bioguideId, chamber, limit }) => {
      try {
        const maxVotes = Math.min(limit ?? 20, 50);
        const load = trackVoteLoad();
        const votes =
          chamber === 'House'
            ? await batchVotingService.getHouseMemberVotes(
                bioguideId,
                getCurrentCongressNumber(),
                undefined,
                maxVotes,
                false,
                load.onIncomplete
              )
            : await batchVotingService.getSenateMemberVotes(
                bioguideId,
                getCurrentCongressNumber(),
                undefined,
                maxVotes
              );

        if (votes.length === 0 && !load.isComplete()) {
          throw new Error('Votes could not be loaded from Congress.gov. Try again shortly.');
        }

        const freshness = await senateVoteFreshnessFields(chamber);
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify(votes) },
            ...(load.isComplete()
              ? []
              : [
                  {
                    type: 'text' as const,
                    text: JSON.stringify({
                      incomplete: true,
                      note: 'Some recent votes could not be loaded, so this list has gaps.',
                    }),
                  },
                ]),
            ...(freshness
              ? [{ type: 'text' as const, text: JSON.stringify({ senateVotes: freshness }) }]
              : []),
          ],
        };
      } catch (error) {
        logger.warn('[MCP] get_voting_history failed', {
          bioguideId,
          error: (error as Error).message,
        });
        return {
          content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'get_vote_record',
    {
      title: 'House roll call vote',
      description:
        'Get details about a specific House roll call vote including all member positions. Note: only House votes are available via this tool.',
      inputSchema: {
        congress: z
          .number()
          .int()
          .min(getServedCongressRange().first)
          .max(getServedCongressRange().last)
          .optional()
          .describe('Congress number (defaults to the current Congress; only it is covered)'),
        session: z
          .number()
          .int()
          .min(1)
          .max(2)
          .optional()
          .describe('Session number, default current'),
        rollCallNumber: z.number().describe('Roll call number'),
      },
      annotations: READ_ONLY_EXTERNAL,
    },
    async ({ congress, session, rollCallNumber }) => {
      try {
        const apiKey = process.env.CONGRESS_API_KEY;
        if (!apiKey) {
          return {
            content: [{ type: 'text' as const, text: 'Congress.gov API key not configured' }],
            isError: true,
          };
        }

        const congressNum = congress ?? getCurrentCongressNumber();
        const sessionNum = session ?? getCurrentSessionNumber();

        // Congress.gov v3 uses hyphenated path: house-vote (not house/vote)
        const response = await fetch(
          `https://api.congress.gov/v3/house-vote/${congressNum}/${sessionNum}/${rollCallNumber}?format=json`,
          {
            headers: {
              Accept: 'application/json',
              'X-API-Key': apiKey,
            },
          }
        );

        if (!response.ok) {
          return {
            content: [
              {
                type: 'text' as const,
                text: `Vote not found: House roll call ${rollCallNumber} (congress ${congressNum}, session ${sessionNum})`,
              },
            ],
            isError: true,
          };
        }

        const data = await response.json();
        return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
          isError: true,
        };
      }
    }
  );
}
