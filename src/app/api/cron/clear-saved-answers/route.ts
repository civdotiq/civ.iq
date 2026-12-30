/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Drops every saved page and API answer from Vercel's CDN and Next's cache,
 * so the next visit builds them again.
 *
 * Runs just after noon ET on January 3, when terms change: a route may let the
 * CDN keep an answer for a day or more, which would name last term's members.
 * (Redis copies end at noon by themselves: src/lib/cache/roster-ttl.ts.)
 * API answers carry API_CACHE_TAG from next.config.mjs; pages go by path.
 *
 * GitHub's own schedule can't do this: its runs start hours late.
 */

import { revalidatePath, revalidateTag } from 'next/cache';
import { NextRequest, NextResponse } from 'next/server';
import { isAuthorizedCron } from '@/lib/cron/auth';
import logger from '@/lib/logging/simple-logger';

export const dynamic = 'force-dynamic';

/** Same tag as the /api rule in next.config.mjs. */
const API_CACHE_TAG = 'civiq-api';

// Vercel cron invokes GET; POST kept for manual runs.
async function handle(request: NextRequest): Promise<NextResponse> {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  // expire 0: the next request waits for a new answer instead of getting the old one.
  revalidateTag(API_CACHE_TAG, { expire: 0 });
  revalidatePath('/', 'layout');
  logger.info('[ClearSavedAnswers] Cleared saved pages and API answers');
  return NextResponse.json({ cleared: true, at: new Date().toISOString() });
}

export const GET = handle;
export const POST = handle;
