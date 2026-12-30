/**
 * Copyright (c) 2019-2026 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * FEC rate-limit pause (same idea as congress-rate-limit.ts).
 *
 * Once the FEC answers 429 with a wait, every call until then is refused too.
 * The first refusal sets a shared flag; while it is set, callers skip the FEC
 * and report the data as unavailable. The pause is capped well below the
 * hourly wait the FEC may name, because its limit is a moving window.
 */

import { getRedisCache } from '@/lib/cache/redis-client';
import logger from '@/lib/logging/simple-logger';

const FLAG_KEY = 'fec:rate-limited';
const MAX_PAUSE_SECONDS = 300;

/** In-process copy of the flag so a paused instance doesn't ask Redis every time. */
let pausedUntil = 0;

/** True while a recent 429 says the key is out of requests. */
export async function isFecPaused(now: number = Date.now()): Promise<boolean> {
  if (pausedUntil > now) return true;
  try {
    const until = await getRedisCache().get<number>(FLAG_KEY);
    if (typeof until === 'number' && until > now) {
      pausedUntil = until;
      return true;
    }
  } catch {
    // Redis down: let the FEC answer for itself.
  }
  return false;
}

/** Stop all FEC calls for the wait the FEC named, up to five minutes. */
export async function pauseFecCalls(retryAfterSeconds: number): Promise<void> {
  const pause = Math.min(MAX_PAUSE_SECONDS, Math.max(1, Math.ceil(retryAfterSeconds)));
  const until = Date.now() + pause * 1000;
  pausedUntil = until;
  logger.warn('[FEC API] rate limit reached; pausing FEC calls', {
    pauseSeconds: pause,
    retryAfterSeconds,
  });
  try {
    await getRedisCache().set(FLAG_KEY, until, pause);
  } catch {
    // The in-process flag still protects this instance.
  }
}

/** Test hook: forget the in-process flag. */
export function _resetForTesting(): void {
  pausedUntil = 0;
}
