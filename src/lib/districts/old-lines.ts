/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Ten states' House seats moved to new lines when the 120th Congress convened.
 * The newest Census release (ACS 2024) and our county, tract and neighbor files
 * are still on the 119th's lines, so whatever shows them for those seats says so.
 * Remove when ACS_5YR_VINTAGE and those files move to the 2026 lines.
 */

import { zipDistrictsOutdated } from '@/lib/data/zip-redrawn-districts';
import { getStateName } from '@/lib/data/us-states';

/** The warning for a seat like "TX-37", or null while its figures match its lines. */
export function oldLinesNote(
  districtId: string,
  shown = 'Census figures, counties and cities',
  now: Date = new Date()
): string | null {
  const id = districtId.toUpperCase();
  const [state = '', district = ''] = id.split('-');
  // Senators' pages use "TX-STATE"; state figures don't depend on House lines.
  if (district === 'STATE' || !zipDistrictsOutdated(state, now)) return null;
  return `${getStateName(state) ?? state}’s congressional districts changed on January 3, 2027. The ${shown} shown here still describe the old ${id}.`;
}
