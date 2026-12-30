/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * The ZIP table holds 119th Congress districts. Ten states hold their seats on
 * new lines once the 120th convenes, so there an old number would be matched to
 * whoever holds that number now: usually the wrong person. From that moment a
 * ZIP in those states still gives its state (and so its senators), with an
 * empty district.
 */

import { CONGRESS_120_CONVENES_MS } from '@/lib/census-vintage';
import { isRedrawnFor2026 } from '@/lib/data/redistricting-2026';

export function zipDistrictsOutdated(
  state: string | null | undefined,
  now: Date = new Date()
): boolean {
  return now.getTime() >= CONGRESS_120_CONVENES_MS && isRedrawnFor2026(state);
}

/** One entry with `district: ''` per state whose lines are new; the rest as they are. */
export function dropOutdatedDistricts<
  T extends { state: string; district: string; primary?: boolean },
>(entries: T[], now: Date = new Date()): T[] {
  if (!entries.some(e => zipDistrictsOutdated(e.state, now))) return entries;
  const kept: T[] = [];
  for (const entry of entries) {
    if (!zipDistrictsOutdated(entry.state, now)) {
      kept.push(entry);
      continue;
    }
    const seen = kept.findIndex(k => k.state === entry.state);
    if (seen === -1) kept.push({ ...entry, district: '' });
    else if (entry.primary) kept[seen] = { ...entry, district: '' };
  }
  return kept;
}
