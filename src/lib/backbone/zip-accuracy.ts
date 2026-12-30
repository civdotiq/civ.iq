/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * ZIP-input accuracy degradation for backbone responses.
 *
 * ZIP codes do not align with congressional district boundaries; 10–20% of ZIPs
 * span multiple districts, and even single-district ZIPs can be wrong after
 * redistricting. When a consumer (SDK, MCP tool, UI) queries by ZIP, we must
 * surface this programmatically — docs are not enough.
 *
 * - For BackboneResponse-shaped routes: `applyZipAccuracyDegradation` wraps
 *   the response, downgrading dataQuality to 'partial' and attaching
 *   `accuracyNote`.
 * - For legacy-shaped routes that cannot be migrated in-place:
 *   `getZipAccuracyNote` returns the note string (or undefined) so the route
 *   can surface it as a sibling field.
 *
 * See: .claude/rules/security.md ("Address, not ZIP")
 * See: memory/feedback_address-not-zip.md
 */

import type { BackboneResponse } from '@/types/backbone-response';
import { zipDistrictsOutdated } from '@/lib/data/zip-redrawn-districts';
import { US_STATES } from '@/lib/data/us-states';

export type InputMode = 'zip' | 'address' | 'lat-lon';

export const ZIP_ACCURACY_NOTE =
  'ZIP-based district lookup is approximate. ZIP boundaries and congressional district boundaries do not align; 10–20% of ZIPs span multiple districts. For authoritative results, provide a full street address.';

/** The ZIP note for one state: says why no House member is named where the lines are new. */
export function zipAccuracyNoteFor(state: string | null | undefined): string {
  if (!zipDistrictsOutdated(state)) return ZIP_ACCURACY_NOTE;
  const name = US_STATES[state?.toUpperCase() as keyof typeof US_STATES] ?? 'This state';
  return `${name} has new U.S. House districts as of January 3, 2027. A ZIP code alone doesn't show which new district an address is in, so no House member is listed. For your House member, provide a full street address.`;
}

/**
 * Shown when the Census Bureau point-in-polygon lookup was unavailable and the
 * district was matched against local bounding boxes / centroid distance
 * instead. Unlike the ZIP note, the input itself was fine — the boundary
 * service degraded — so the right user action is to retry, not to change input.
 */
export const BOUNDARY_FALLBACK_NOTE =
  'The official district boundary service was unavailable, so this district was matched approximately. The result may be wrong for addresses near a district line. Please try again in a few minutes for an exact match.';

/**
 * Apply ZIP-input degradation to a BackboneResponse. If the input was a ZIP,
 * downgrade dataQuality to 'partial' (unless already 'unavailable') and attach
 * the accuracy note. No-op when the input was an address or lat-lon pair.
 */
export function applyZipAccuracyDegradation<T>(
  response: BackboneResponse<T>,
  inputMode: InputMode
): BackboneResponse<T> {
  if (inputMode !== 'zip') return response;
  if (response.dataQuality === 'unavailable') return response;
  return {
    ...response,
    dataQuality: 'partial',
    accuracyNote: ZIP_ACCURACY_NOTE,
  };
}

/**
 * Return the ZIP accuracy note string when the input was a ZIP, otherwise
 * undefined. Use this for routes not yet migrated to BackboneResponse.
 */
export function getZipAccuracyNote(inputMode: InputMode, state?: string): string | undefined {
  return inputMode === 'zip' ? zipAccuracyNoteFor(state) : undefined;
}
