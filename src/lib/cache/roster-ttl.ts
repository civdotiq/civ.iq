/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Cache lifetimes for answers that name who holds an office. Terms change at
 * noon ET on January 3 of odd years, so nothing saved before then may outlive
 * it, and for two weeks afterwards, while the roster fills in, copies last an
 * hour at most. The CDN follows the route's own Cache-Control, not the five
 * minutes in next.config.mjs, so headers need the limit too: rosterCacheControl.
 */

import { getCurrentCongressNumber } from '@/lib/data/congressional-constants';

const HOUR = 3600;
const SETTLING = 14 * 24 * HOUR;

function convenesMs(congress: number): number {
  return Date.UTC(1789 + (congress - 1) * 2, 0, 3, 17);
}

/** `seconds`, shortened so the copy can't outlive the sitting Congress. */
export function rosterTtl(seconds: number, now: Date = new Date()): number {
  const congress = getCurrentCongressNumber(now);
  const sinceStart = (now.getTime() - convenesMs(congress)) / 1000;
  if (sinceStart < SETTLING) return Math.min(seconds, HOUR);
  const untilNext = Math.floor((convenesMs(congress + 1) - now.getTime()) / 1000);
  return Math.max(1, Math.min(seconds, untilNext));
}

/** Shared-cache header under the same limit, the time allowed for an old copy included. */
export function rosterCacheControl(
  maxAge: number,
  staleWhileRevalidate: number,
  now: Date = new Date()
): string {
  const total = rosterTtl(maxAge + staleWhileRevalidate, now);
  const fresh = Math.min(maxAge, total);
  return `public, s-maxage=${fresh}, stale-while-revalidate=${Math.min(staleWhileRevalidate, total - fresh)}`;
}
