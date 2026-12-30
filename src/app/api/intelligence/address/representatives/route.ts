/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Intelligence API — Address Representatives Resolver
 *
 * Lightweight district resolver: address/ZIP -> congressional district -> rep list.
 * No heavy analysis — just identity resolution for progressive loading.
 *
 * POST /api/intelligence/address/representatives  (street/city/state address)
 * GET  /api/intelligence/address/representatives?zip=20001  (ZIP fallback)
 */

import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logging/simple-logger';
import {
  ApiErrors,
  createErrorResponse,
  ErrorCodes,
  type ApiError,
} from '@/lib/api/error-responses';
import { resolveByAddress } from '@/services/lookup/resolve-representatives.service';
import { censusCongressionalDistrictCode } from '@/lib/data/us-states';
import { getAllDistrictsForZip } from '@/lib/data/zip-district-mapping-119th';
import { RepresentativesCoreService } from '@/services/core/representatives-core.service';
import { withTimeout } from '@/lib/intelligence/analyzers/shared';
import type { InsightError } from '@/lib/intelligence/types';
import { zipAccuracyNoteFor } from '@/lib/backbone/zip-accuracy';
import { rosterCacheControl } from '@/lib/cache/roster-ttl';
import type { BallotDistrict2026 } from '@/lib/data-sources/cd120-districts';
import type { DataQuality, SourceStatus } from '@/types/backbone-response';

function sourceStatusOf(
  source: string,
  status: SourceStatus['status'],
  errorMessage?: string
): SourceStatus {
  return {
    source,
    status,
    ...(errorMessage ? { errorMessage } : {}),
    fetchedAt: new Date().toISOString(),
  };
}

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// ── Types ────────────────────────────────────────────────────────────

interface RepresentativeIdentity {
  bioguideId: string;
  name: string;
  party: string;
  state: string;
  district: string | null;
  chamber: 'House' | 'Senate';
}

interface RepresentativesResponse {
  representatives: RepresentativeIdentity[];
  state: string;
  district: string;
  multiDistrict: boolean;
  // accuracyNote is only populated on ZIP (GET) input; address POST leaves it unset.
  accuracyNote?: string;
  /**
   * ADDITIVE: the 120th-Congress district this address votes in on the
   * Nov 3, 2026 ballot (committed CD120 corpus, local point-in-polygon).
   * `district` above stays the 119th-Congress answer — the sitting
   * representative's district. Address (POST) input only; the ZIP path has
   * no coordinate to test against the polygons, and ZIP→district is already
   * flagged approximate.
   */
  ballotDistrict2026?: BallotDistrict2026;
  // ADDITIVE BackboneResponse fields. This route is publicly documented in
  // openapi.json, so the existing top-level payload is preserved and the
  // envelope's honesty fields are added alongside it (geocode precedent,
  // decision 2026-07-05) rather than wrapping the payload under `data`.
  dataQuality?: DataQuality;
  sourceStatus?: SourceStatus[];
}

type RouteResponse = RepresentativesResponse | ApiError;

// ── Shared Logic ─────────────────────────────────────────────────────

function toIdentity(rep: {
  bioguideId: string;
  name: string;
  party: string;
  state: string;
  district?: string;
  chamber: string;
}): RepresentativeIdentity {
  return {
    bioguideId: rep.bioguideId,
    name: rep.name,
    party: rep.party,
    state: rep.state,
    district: rep.district ?? null,
    chamber: rep.chamber as 'House' | 'Senate',
  };
}

/** ZIP path: senators plus the House member for one mapped district. */
async function representativesForDistrict(
  state: string,
  district: string,
  multiDistrict: boolean
): Promise<RepresentativesResponse> {
  const allReps = await RepresentativesCoreService.getAllRepresentatives();
  const stateUpper = state.toUpperCase();
  // The ZIP map pads districts ("07", "00") and the roster doesn't ("7", "0").
  const wanted = censusCongressionalDistrictCode(stateUpper, district);

  const districtReps = allReps.filter(rep => {
    if (rep.state !== stateUpper) return false;
    if (rep.chamber === 'Senate') return true;
    return (
      rep.chamber === 'House' &&
      district !== '' && // a ZIP can't tell in a state with new lines
      censusCongressionalDistrictCode(stateUpper, rep.district ?? '') === wanted
    );
  });

  return {
    representatives: districtReps.map(toIdentity),
    state: stateUpper,
    district,
    multiDistrict,
  };
}

// ── POST: Address Resolution ─────────────────────────────────────────

export async function POST(request: NextRequest): Promise<NextResponse<RouteResponse>> {
  try {
    const body = (await request.json()) as Partial<{
      street: string;
      city: string;
      state: string;
      zip: string;
    }>;

    if (!body.street || !body.city || !body.state) {
      return ApiErrors.validation('street, city, and state are required');
    }

    logger.info('[Representatives] POST address resolution', {
      city: body.city,
      state: body.state,
    });

    const resolved = await withTimeout(
      resolveByAddress({
        street: body.street,
        city: body.city,
        state: body.state,
        zip: body.zip,
      }),
      15_000,
      'CensusGeocode'
    );

    if (!resolved.congressionalDistrict) {
      return createErrorResponse(
        ErrorCodes.NOT_FOUND,
        'Could not resolve congressional district for this address',
        404
      );
    }
    if (!resolved.federal) return ApiErrors.serverError();

    const result: RepresentativesResponse = {
      representatives: resolved.federal.map(toIdentity),
      state: resolved.state,
      district: resolved.congressionalDistrict.number,
      multiDistrict: false,
    };
    // 2026-ballot (120th Congress) district from the committed corpus. The
    // geocoder's district above is the 119th-Congress one; in the ten redrawn
    // states they differ, and the response carries both.
    const { ballotDistrict2026 } = resolved;

    return NextResponse.json(
      {
        ...result,
        ...(ballotDistrict2026 ? { ballotDistrict2026 } : {}),
        errors: [] as InsightError[],
        status: 'complete' as const,
        // Address input resolved via Census: authoritative
        dataQuality: 'complete' as const,
        sourceStatus: [
          sourceStatusOf('census-geocoder', 'ok'),
          sourceStatusOf('congress-legislators', 'ok'),
        ],
      },
      {
        headers: {
          'Cache-Control': rosterCacheControl(86400, 3600),
        },
      }
    );
  } catch (error) {
    logger.error('[Representatives] POST error', error as Error);
    return ApiErrors.serverError();
  }
}

// ── GET: ZIP Code Fallback ───────────────────────────────────────────

export async function GET(request: NextRequest): Promise<NextResponse<RouteResponse>> {
  try {
    const zip = request.nextUrl.searchParams.get('zip');

    if (!zip || !/^\d{5}$/.test(zip)) {
      return ApiErrors.validation('A valid 5-digit zip query parameter is required');
    }

    logger.info('[Representatives] GET zip resolution', { zip });

    const districts = getAllDistrictsForZip(zip);

    if (districts.length === 0) {
      return createErrorResponse(
        ErrorCodes.NOT_FOUND,
        `No congressional district found for ZIP ${zip}`,
        404
      );
    }

    const multiDistrict = districts.length > 1;
    const primary = districts.find(d => d.primary) ?? districts[0]!;

    const result = await representativesForDistrict(
      primary.state.toUpperCase(),
      primary.district,
      multiDistrict
    );

    return NextResponse.json(
      {
        ...result,
        accuracyNote: zipAccuracyNoteFor(result.state),
        errors: [] as InsightError[],
        // ZIP input is approximate — the wider pipeline signals this as 'partial'.
        status: 'partial' as const,
        dataQuality: 'partial' as const,
        sourceStatus: [
          sourceStatusOf('zip-district-mapping', 'ok'),
          sourceStatusOf('congress-legislators', 'ok'),
        ],
      },
      {
        headers: {
          'Cache-Control': rosterCacheControl(86400, 3600),
        },
      }
    );
  } catch (error) {
    logger.error('[Representatives] GET error', error as Error);
    return ApiErrors.serverError();
  }
}
