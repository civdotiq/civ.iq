/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAllEnhancedRepresentatives } from '@/features/representatives/services/congress.service';
import { canonicalizeDistrictId } from '@/lib/helpers/url-builders';
import { HOUSE_SEATS_PER_STATE } from '@/lib/districts/known-districts';
import logger from '@/lib/logging/simple-logger';

export const dynamic = 'force-dynamic';

/** The roster writes districts as "6" and a state's only seat as "0". */
function rosterDistrict(state: string, district: string): string {
  const parsed = canonicalizeDistrictId(`${state}-${district}`)?.district;
  // 98 is the Census code for the seats of DC and the territories.
  if (parsed === 'AL' || parsed === '98' || HOUSE_SEATS_PER_STATE[state] === 1) return '0';
  return parsed?.replace(/^0/, '') ?? district;
}

export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const state = searchParams.get('state')?.trim().toUpperCase();
  const requested = searchParams.get('district')?.trim();

  if (!state || !requested) {
    return NextResponse.json({ error: 'State and district required' }, { status: 400 });
  }

  const district = rosterDistrict(state, requested);

  try {
    logger.info('Fetching representative by district', { state, district });

    // Get all representatives
    const allReps = await getAllEnhancedRepresentatives();

    // Filter for the specific district
    const districtReps = allReps.filter(
      rep => rep.state === state && rep.district === district && rep.chamber === 'House'
    );

    // Add senators for the state
    const senators = allReps.filter(rep => rep.state === state && rep.chamber === 'Senate');

    const representatives = [...districtReps, ...senators];

    if (representatives.length === 0) {
      logger.warn('No representatives found for district', { state, district });
      return NextResponse.json(
        {
          representatives: [],
          message: `No representatives found for ${state}-${district}`,
        },
        {
          headers: {
            'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=7200',
          },
        }
      );
    }

    logger.info('Successfully found representatives for district', {
      state,
      district,
      count: representatives.length,
    });

    return NextResponse.json(
      {
        representatives,
        // Senators alone must not look like the full answer.
        ...(districtReps.length === 0 && {
          message: `No House member found for ${state}-${district}. The seat may be vacant, or the district may not exist.`,
        }),
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=3600, stale-while-revalidate=7200',
        },
      }
    );
  } catch (error) {
    logger.error('Error fetching district representative', error as Error, {
      state,
      district,
    });
    return NextResponse.json({ error: 'Failed to fetch representative' }, { status: 500 });
  }
}
