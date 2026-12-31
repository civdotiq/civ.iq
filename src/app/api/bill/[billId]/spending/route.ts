/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Bill → Spending API — Gap 1A Join Endpoint
 *
 * Connects a bill to related federal spending by mapping the bill's
 * policyArea and committee assignments to agency slugs, then querying
 * USAspending for awards from those agencies.
 *
 * Connection strength:
 * - "direct": agency matched via the bill's committee assignments
 * - "inferred": agency matched via the bill's policyArea
 */

import { NextRequest, NextResponse } from 'next/server';
import { cachedFetch } from '@/lib/cache';
import logger from '@/lib/logging/simple-logger';
import { fetchBillFromCongress } from '@/lib/services/bill.service';
import { getAgencySlugsForPolicyArea } from '@/lib/connections/policy-area-map';
import { getAgenciesForCommittees } from '@/lib/connections/committee-agency-map';
import { currentFederalFiscalYearWindow } from '@/lib/helpers/federal-fiscal-year';
import {
  awardingAgencyFilters,
  fetchAgencyObligations,
  fetchLargestAwards,
  type TypedAward,
} from '@/lib/services/usaspending-search.service';
import type { BillSpendingConnection } from '@/types/joins';
import type { FederalAward } from '@/types/spending';

export const dynamic = 'force-dynamic'; // 6 hours

function toFederalAward(award: TypedAward): FederalAward {
  return {
    id: award['Award ID'],
    internalId: award.internal_id,
    recipientName: award['Recipient Name'],
    amount: award['Award Amount'],
    type: award.type,
    typeDescription: award['Award Type'],
    agency: award['Awarding Agency'],
    agencySlug: award.agency_slug,
    startDate: award['Start Date'],
    description: award.Description || 'No description available',
    url: `https://www.usaspending.gov/award/${award.generated_internal_id}`,
    generatedId: award.generated_internal_id,
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ billId: string }> }
): Promise<NextResponse<BillSpendingConnection | { error: string }>> {
  const { billId } = await params;

  if (!billId) {
    return NextResponse.json({ error: 'Bill ID is required' }, { status: 400 });
  }

  try {
    logger.info('Bill spending join request', { billId });

    if (!process.env.CONGRESS_API_KEY) {
      return NextResponse.json({ error: 'Congress.gov API key not configured' }, { status: 503 });
    }

    const { searchParams } = request.nextUrl;
    // NaN would poison the cache key below — fall back to the default instead
    const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '20', 10) || 20, 1), 50);

    const cacheKey = `join-bill-spending:v2:${billId}:${limit}`;

    const result = await cachedFetch(
      cacheKey,
      async () => {
        const bill = await fetchBillFromCongress(billId);

        if (!bill) return null;

        // Derive agency slugs from two sources
        const policyAreaSlugs = bill.policyArea ? getAgencySlugsForPolicyArea(bill.policyArea) : [];

        const committeeNames = bill.committees.map(c => c.name);
        const committeeAgencies = getAgenciesForCommittees(committeeNames);
        const committeeSlugs = committeeAgencies.map(a => a.slug);

        // Deduplicate, tracking which source each came from
        const directSlugs = new Set(committeeSlugs);
        const allSlugs = [...new Set([...committeeSlugs, ...policyAreaSlugs])];

        if (allSlugs.length === 0) {
          const response: BillSpendingConnection = {
            billId: bill.id,
            billTitle: bill.title,
            policyArea: bill.policyArea ?? null,
            relatedAgencies: [],
            spending: {
              awards: [],
              totalAmount: 0,
              agencies: [],
              awardCount: 0,
              unavailable: false,
            },
            metadata: {
              generatedAt: new Date().toISOString(),
              dataSources: ['congress.gov'],
              joinType: 'bill-spending',
              dataQuality: 'partial',
            },
          };
          return response;
        }

        const agencies = awardingAgencyFilters(allSlugs);
        const { startDate, endDate } = currentFederalFiscalYearWindow();
        const [found, obligations] =
          agencies.length === 0
            ? [[], { total: 0, agencies: [] }]
            : await Promise.all([
                fetchLargestAwards(
                  { agencies, time_period: [{ start_date: startDate, end_date: endDate }] },
                  limit
                ),
                fetchAgencyObligations(agencies),
              ]);
        const awards = (found ?? []).map(toFederalAward);

        // Tag awards with connection strength (not stored on FederalAward, but useful for metadata)
        const relatedAgencies = allSlugs.map(slug => {
          const strength = directSlugs.has(slug) ? 'direct' : 'inferred';
          return `${slug} (${strength})`;
        });

        const response: BillSpendingConnection = {
          billId: bill.id,
          billTitle: bill.title,
          policyArea: bill.policyArea ?? null,
          relatedAgencies,
          spending: {
            awards,
            totalAmount: obligations?.total ?? null,
            agencies: obligations?.agencies ?? [],
            awardCount: awards.length,
            unavailable: !found || !obligations,
          },
          metadata: {
            generatedAt: new Date().toISOString(),
            dataSources:
              found || obligations ? ['congress.gov', 'usaspending.gov'] : ['congress.gov'],
            joinType: 'bill-spending',
            dataQuality: found && obligations && awards.length > 0 ? 'complete' : 'partial',
          },
        };

        return response;
      },
      6 * 60 * 60, // 6 hour cache
      // A failed spending lookup is retried on the next request.
      data => !data?.spending.unavailable
    );

    if (!result) {
      return NextResponse.json({ error: `Bill ${billId} not found` }, { status: 404 });
    }

    return NextResponse.json(result, {
      headers: {
        'Cache-Control': result.spending.unavailable
          ? 'public, s-maxage=60'
          : 'public, s-maxage=21600, stale-while-revalidate=3600',
      },
    });
  } catch (error) {
    logger.error('Bill spending join error', error as Error, { billId });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
