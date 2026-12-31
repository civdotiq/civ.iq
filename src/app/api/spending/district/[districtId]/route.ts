/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { currentFederalFiscalYear } from '@/lib/helpers/federal-fiscal-year';
import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logging/simple-logger';
import { isDelegateJurisdiction } from '@/lib/data/us-states';
import { parseDistrictId, getDistrictSpending } from '@/lib/services/spending.service';
import {
  fetchWithSourceStatus,
  computeDataQuality,
  type SourceStatus,
} from '@/types/backbone-response';
import type { DistrictSpendingResponse } from '@/types/spending';

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ districtId: string }> }
): Promise<NextResponse<DistrictSpendingResponse>> {
  const { districtId } = await params;
  const parsed = parseDistrictId(districtId);
  const now = new Date().toISOString();
  // The federal fiscal year getDistrictSpending queries (Oct–Sep), not the calendar year.
  const fiscalYear = currentFederalFiscalYear();

  if (!parsed) {
    const sourceStatus: SourceStatus = {
      source: 'usaspending.gov',
      status: 'ok',
      fetchedAt: now,
    };
    return NextResponse.json(
      {
        success: false,
        summary: null,
        recentContracts: [],
        recentGrants: [],
        dataQuality: 'empty' as const,
        sourceStatus: [sourceStatus],
        metadata: {
          generatedAt: now,
          dataSource: 'usaspending.gov',
          fiscalYear,
        },
        error: 'Invalid district ID format. Use format: ST-DD (e.g., MI-05)',
      },
      { status: 400 }
    );
  }

  const { state, district } = parsed;

  logger.info('District spending API request', { districtId, state, district });

  const { data: result, sourceStatus } = await fetchWithSourceStatus(
    'usaspending.gov',
    () => getDistrictSpending(state, district),
    { contracts: [], grants: [], obligations: null, aggregate: null }
  );

  if (sourceStatus.status !== 'ok') {
    logger.error('District spending API error', new Error(sourceStatus.errorMessage ?? 'unknown'));

    return NextResponse.json(
      {
        success: false,
        summary: null,
        recentContracts: [],
        recentGrants: [],
        dataQuality: computeDataQuality([sourceStatus], true),
        sourceStatus: [sourceStatus],
        metadata: {
          generatedAt: now,
          dataSource: 'usaspending.gov',
          fiscalYear,
        },
        error: sourceStatus.errorMessage,
      },
      { status: 503 }
    );
  }

  const aggregateAvailable = result.aggregate !== null;
  const hasData = result.contracts.length > 0 || result.grants.length > 0;
  const dataQuality = aggregateAvailable
    ? hasData
      ? 'complete'
      : 'empty'
    : hasData
      ? 'partial'
      : result.incomplete
        ? 'unavailable'
        : 'empty';

  return NextResponse.json(
    {
      success: true,
      summary: {
        districtId: districtId.toUpperCase(),
        // Delegate seats query USASpending as district 98, but readers know them as at-large.
        displayName: isDelegateJurisdiction(state) ? `${state}-AL` : `${state}-${district}`,
        state,
        districtNumber: district,
        fiscalYear,
        // null = USASpending didn't answer. Never a sum of the top awards.
        totalSpending: result.aggregate?.total ?? null,
        contractSpending: result.obligations?.contracts ?? null,
        grantSpending: result.obligations?.grants ?? null,
        directPaymentSpending: result.obligations?.directPayments ?? null,
        loanSpending: result.obligations?.loans ?? null,
        otherSpending: result.obligations?.other ?? null,
        topRecipients: [],
        topAgencies: [],
        perCapita: result.aggregate?.perCapita ?? null,
        population: result.aggregate?.population ?? null,
      },
      recentContracts: result.contracts,
      recentGrants: result.grants,
      dataQuality,
      sourceStatus: [sourceStatus],
      metadata: {
        generatedAt: now,
        dataSource: 'usaspending.gov',
        fiscalYear,
        ...(!aggregateAvailable &&
          hasData && {
            dataNote:
              'USASpending did not return the district total; totalSpending is null. Award amounts are whole-award values and do not add up to it.',
          }),
      },
    },
    {
      headers: {
        // Don't hold an answer with gaps for hours; the next request retries.
        'Cache-Control': result.incomplete
          ? 'public, s-maxage=300'
          : 'public, s-maxage=21600, stale-while-revalidate=43200',
      },
    }
  );
}
