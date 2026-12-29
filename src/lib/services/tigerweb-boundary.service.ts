/**
 * TIGERweb Boundary Service
 *
 * Fetches GeoJSON district boundaries from Census TIGERweb ArcGIS REST API.
 * Free, no API key required.
 *
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import logger from '@/lib/logging/simple-logger';
import { govCache } from '@/services/cache';
import type { DistrictBoundary } from '@/types/state-legislature';
import {
  TIGERWEB_BASE,
  TIGERWEB_SITTING_LAYERS,
  sittingCongressionalLayer,
  resolveTigerwebLayer,
} from '@/lib/tigerweb-layers';

export { TIGERWEB_SITTING_LAYERS, resolveTigerwebLayer, sittingCongressionalLayer };

// State FIPS codes for TIGERweb queries
const STATE_FIPS: Record<string, string> = {
  AL: '01',
  AK: '02',
  AZ: '04',
  AR: '05',
  CA: '06',
  CO: '08',
  CT: '09',
  DE: '10',
  DC: '11',
  FL: '12',
  GA: '13',
  HI: '15',
  ID: '16',
  IL: '17',
  IN: '18',
  IA: '19',
  KS: '20',
  KY: '21',
  LA: '22',
  ME: '23',
  MD: '24',
  MA: '25',
  MI: '26',
  MN: '27',
  MS: '28',
  MO: '29',
  MT: '30',
  NE: '31',
  NV: '32',
  NH: '33',
  NJ: '34',
  NM: '35',
  NY: '36',
  NC: '37',
  ND: '38',
  OH: '39',
  OK: '40',
  OR: '41',
  PA: '42',
  RI: '44',
  SC: '45',
  SD: '46',
  TN: '47',
  TX: '48',
  UT: '49',
  VT: '50',
  VA: '51',
  WA: '53',
  WV: '54',
  WI: '55',
  WY: '56',
};

// 90-day TTL — boundaries only change after redistricting
const BOUNDARY_CACHE_TTL = 90 * 24 * 60 * 60 * 1000;

/**
 * Fetch a single district boundary from TIGERweb.
 *
 * @param state Two-letter state code (e.g., "MI")
 * @param chamber 'upper' (senate) or 'lower' (house)
 * @param district District number (e.g., "8")
 * @returns GeoJSON Feature or null
 */
export async function getDistrictBoundary(
  state: string,
  chamber: 'upper' | 'lower',
  district: string
): Promise<DistrictBoundary | null> {
  const stateUpper = state.toUpperCase();
  // v2: v1 entries came from the 2026 (ballot) layers, not the sitting 2024 ones
  const cacheKey = `tigerweb:boundary:v2:${stateUpper}:${chamber}:${district}`;

  try {
    // Check cache first
    const cached = await govCache.get<DistrictBoundary>(cacheKey);
    if (cached) {
      logger.info('TIGERweb boundary cache hit', { state: stateUpper, chamber, district });
      return cached;
    }

    const stateFips = STATE_FIPS[stateUpper];
    if (!stateFips) {
      logger.warn('Invalid state code for TIGERweb', { state: stateUpper });
      return null;
    }

    const { name, fallback } = TIGERWEB_SITTING_LAYERS[chamber];
    const layer = await resolveTigerwebLayer(name, fallback);
    const districtPadded = district.padStart(3, '0');

    // Build ArcGIS REST query. The 2024 TIGERweb Legislative layers expose the
    // district-code fields as SLDU (upper) / SLDL (lower) — the older SLDUST /
    // SLDLST names no longer exist and return HTTP 400.
    const districtField = chamber === 'lower' ? 'SLDL' : 'SLDU';
    const queryParams = new URLSearchParams({
      where: `STATE='${stateFips}' AND ${districtField}='${districtPadded}'`,
      outFields: `NAME,GEOID,STATE,${districtField},FUNCSTAT`,
      f: 'geojson',
      outSR: '4326',
    });

    const url = `${TIGERWEB_BASE}/${layer}/query?${queryParams}`;

    logger.info('Fetching district boundary from TIGERweb', {
      state: stateUpper,
      chamber,
      district,
      layer,
    });

    const response = await fetch(url, {
      signal: AbortSignal.timeout(15000), // 15s timeout
      headers: {
        'User-Agent': 'CivicIntelHub/1.0 (https://civdotiq.org)',
      },
    });

    if (!response.ok) {
      logger.error('TIGERweb API error', new Error(`HTTP ${response.status}`), {
        state: stateUpper,
        chamber,
        district,
        status: response.status,
      });
      return null;
    }

    const data = await response.json();

    if (!data.features || data.features.length === 0) {
      logger.warn('No boundary found in TIGERweb', { state: stateUpper, chamber, district });
      return null;
    }

    const feature = data.features[0] as DistrictBoundary;

    // Cache the boundary
    await govCache.set(cacheKey, feature, {
      ttl: BOUNDARY_CACHE_TTL,
      source: 'tigerweb',
      dataType: 'districts',
    });

    logger.info('TIGERweb boundary fetched', {
      state: stateUpper,
      chamber,
      district,
      hasGeometry: !!feature.geometry,
    });

    return feature;
  } catch (error) {
    logger.error('TIGERweb boundary fetch failed', error as Error, {
      state: stateUpper,
      chamber,
      district,
    });
    return null;
  }
}

/**
 * Fetch a single sitting-Congress congressional district boundary from TIGERweb.
 *
 * @param geoid 4-digit GEOID (state FIPS + district number, e.g. "2613")
 * @param maxAllowableOffset Optional generalization tolerance in degrees
 *   (~0.001 = 100m). Omit for full resolution.
 * @returns GeoJSON Feature or null
 */
export async function getCongressionalDistrictBoundary(
  geoid: string,
  maxAllowableOffset?: number
): Promise<DistrictBoundary | null> {
  // GEOID goes into the ArcGIS where clause — accept exactly 4 digits
  if (!/^\d{4}$/.test(geoid)) {
    logger.warn('Invalid congressional GEOID for TIGERweb', { geoid });
    return null;
  }

  const { congress, name, fallback } = sittingCongressionalLayer();
  const cacheKey = `tigerweb:boundary:cd${congress}v2:${geoid}:${maxAllowableOffset ?? 'full'}`;

  try {
    const cached = await govCache.get<DistrictBoundary>(cacheKey);
    if (cached) {
      logger.info('TIGERweb congressional boundary cache hit', { geoid });
      return cached;
    }

    const queryParams = new URLSearchParams({
      where: `GEOID='${geoid}'`,
      outFields: 'GEOID,NAME,STATE,CDSESSN,CENTLAT,CENTLON,FUNCSTAT',
      f: 'geojson',
      outSR: '4326',
      ...(maxAllowableOffset ? { maxAllowableOffset: String(maxAllowableOffset) } : {}),
    });

    const layer = await resolveTigerwebLayer(name, fallback);
    const url = `${TIGERWEB_BASE}/${layer}/query?${queryParams}`;

    logger.info('Fetching congressional boundary from TIGERweb', { geoid });

    const response = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      headers: {
        'User-Agent': 'CivicIntelHub/1.0 (https://civdotiq.org)',
      },
    });

    if (!response.ok) {
      logger.error('TIGERweb API error', new Error(`HTTP ${response.status}`), {
        geoid,
        status: response.status,
      });
      return null;
    }

    const data = await response.json();

    if (!data.features || data.features.length === 0) {
      logger.warn('No congressional boundary found in TIGERweb', { geoid });
      return null;
    }

    const feature = data.features[0] as DistrictBoundary;

    await govCache.set(cacheKey, feature, {
      ttl: BOUNDARY_CACHE_TTL,
      source: 'tigerweb',
      dataType: 'districts',
    });

    logger.info('TIGERweb congressional boundary fetched', {
      geoid,
      hasGeometry: !!feature.geometry,
    });

    return feature;
  } catch (error) {
    logger.error('TIGERweb congressional boundary fetch failed', error as Error, { geoid });
    return null;
  }
}

/**
 * Check TIGERweb connectivity (for health endpoint).
 */
export async function checkTIGERwebHealth(): Promise<boolean> {
  try {
    const response = await fetch(`${TIGERWEB_BASE}?f=json`, {
      signal: AbortSignal.timeout(5000),
    });
    return response.ok;
  } catch {
    return false;
  }
}
