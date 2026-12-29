/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * TIGERweb Legislative MapServer layers for the sitting bodies' lines,
 * resolved by name. Client-safe: the district map's boundary tiles and the
 * server boundary service both use it.
 */

import logger from '@/lib/logging/simple-logger';
import { getCurrentCongressNumber } from '@/lib/data/congressional-constants';

export const TIGERWEB_BASE =
  'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Legislative/MapServer';

// Layers in TIGERweb Legislative MapServer for the SITTING bodies' lines
// (see src/lib/census-vintage.ts). Census renumbers layers each vintage
// (Sept 2026: layers 0-2 became the 120th Congress / 2026 legislatures), so
// they are resolved by name; the IDs are only fallbacks (checked 2026-12-28).
export const TIGERWEB_SITTING_LAYERS = {
  upper: { name: '2024 State Legislative Districts - Upper', fallback: 9 },
  lower: { name: '2024 State Legislative Districts - Lower', fallback: 10 },
} as const;

const CONGRESSIONAL_LAYER_FALLBACKS: Record<number, number> = { 119: 8, 120: 0 };

/**
 * The sitting Congress's district lines, switching when a new Congress
 * convenes. `field` is the layer's district-number column, which is named
 * after the Congress.
 */
export function sittingCongressionalLayer(now: Date = new Date()): {
  congress: number;
  name: string;
  fallback: number;
  field: string;
} {
  const congress = getCurrentCongressNumber(now);
  return {
    congress,
    name: `${congress}th Congressional Districts`,
    fallback: CONGRESSIONAL_LAYER_FALLBACKS[congress] ?? 0,
    field: `CD${congress}`,
  };
}

const layerIdPromises = new Map<string, Promise<number>>();

/** Resolve a Legislative MapServer layer ID from its name, memoized per name. */
export function resolveTigerwebLayer(name: string, fallback: number): Promise<number> {
  let promise = layerIdPromises.get(name);
  if (!promise) {
    promise = (async () => {
      try {
        const response = await fetch(`${TIGERWEB_BASE}?f=json`, {
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = (await response.json()) as {
          layers?: Array<{ id: number; name: string }>;
        };
        const layer = data.layers?.find(l => l.name === name);
        if (layer) return layer.id;
        logger.warn('TIGERweb layer not found by name; using fallback', { name, fallback });
      } catch (error) {
        logger.warn('TIGERweb layer list unavailable; using fallback', {
          name,
          error: error instanceof Error ? error.message : String(error),
        });
        layerIdPromises.delete(name); // retry resolution on the next call
      }
      return fallback;
    })();
    layerIdPromises.set(name, promise);
  }
  return promise;
}
