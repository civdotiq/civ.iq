/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Representative Activity Feed (Atom)
 *
 * Provides a subscribable Atom feed of a representative's activity:
 * - Recent votes
 * - Sponsored/cosponsored bills
 * - News mentions
 *
 * @example GET /feeds/representative/K000367
 */

import { voteStatement } from '@/lib/votes/vote-by-name';
import { NextRequest, NextResponse } from 'next/server';
import {
  generateAtomFeed,
  createRepresentativeFeedConfig,
  type AtomEntry,
} from '@/lib/feeds/atom-generator';
import { buildBillUrl } from '@/lib/helpers/url-builders';
import { voteMeasureLabel } from '@/lib/bill-label';
import { getServerBaseUrl } from '@/lib/server-url';
import {
  currentLegislatorsAvailable,
  getEnhancedRepresentative,
} from '@/features/representatives/services/congress.service';

// ISR: Revalidate every 30 minutes
export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ bioguideId: string }>;
}

interface Vote {
  voteId: string;
  bill: {
    number: string;
    title: string;
    type?: string;
    displayTitle?: string;
  };
  question: string;
  result: string;
  date: string;
  position: string;
  votedFor?: string;
  chamber: string;
  amendment?: { number: string; purpose?: string };
  nomination?: { number: string; description: string };
}

interface Bill {
  id?: string;
  number: string;
  type?: string;
  congress?: number;
  title: string;
  introducedDate?: string;
  latestAction?: {
    actionDate: string;
    text: string;
  };
}

interface NewsArticle {
  title: string;
  url: string;
  publishedDate: string;
  source: string;
  summary?: string;
}

const SECTION_TIMEOUT_MS = 20_000;

interface Section<T> {
  items: T[];
  /** False when the section failed, or may have: it is shown but not kept. */
  complete: boolean;
}

/**
 * One section of the feed. The routes read here keep their own caches, so
 * nothing is stored on top of them. Votes and bills answer an upstream
 * failure with an empty list, so for those an empty list is not trusted.
 */
async function fetchSection<T>(
  path: string,
  read: (data: Record<string, unknown>) => unknown,
  trustEmpty = false
): Promise<Section<T>> {
  try {
    const response = await fetch(`${getServerBaseUrl()}/api/representative/${path}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(SECTION_TIMEOUT_MS),
    });
    if (!response.ok) return { items: [], complete: false };
    const items = read((await response.json()) as Record<string, unknown>);
    if (!Array.isArray(items)) return { items: [], complete: false };
    // The votes route marks a list with roll calls missing this way.
    const short = response.headers.get('CDN-Cache-Control') === 'no-store';
    return { items, complete: !short && (trustEmpty || items.length > 0) };
  } catch {
    return { items: [], complete: false };
  }
}

export async function GET(_request: NextRequest, { params }: RouteParams): Promise<NextResponse> {
  const bioguideId = (await params).bioguideId.toUpperCase();
  const baseUrl = 'https://civdotiq.org';

  // Fetch representative data
  const rep = await getEnhancedRepresentative(bioguideId);
  if (!rep) {
    // "Not found" is only true if the member list itself could be read.
    if (!(await currentLegislatorsAvailable())) {
      return new NextResponse('Member list unavailable. Try again later.', {
        status: 503,
        headers: { 'Cache-Control': 'no-store', 'Retry-After': '300' },
      });
    }
    return new NextResponse('Representative not found', { status: 404 });
  }

  // Fetch activity data in parallel
  const [votes, bills, news] = await Promise.all([
    fetchSection<Vote>(`${bioguideId}/votes?limit=10`, data => data.votes),
    // The bills API returns the array under `sponsoredLegislation` (legacy
    // shape); `data.bills` does not exist, so reading it yielded zero entries.
    fetchSection<Bill>(`${bioguideId}/bills?limit=10`, data => data.sponsoredLegislation),
    fetchSection<NewsArticle>(`${bioguideId}/news?limit=5`, data => data.articles, true),
  ]);

  // Build entries from votes
  const voteEntries: AtomEntry[] = votes.items.map(vote => ({
    id: `${baseUrl}/vote/${vote.voteId}`,
    title: voteStatement(vote, voteMeasureLabel(vote)),
    link: `${baseUrl}/representative/${bioguideId}?tab=votes`,
    updated: new Date(vote.date),
    published: new Date(vote.date),
    summary: `${voteStatement(vote, vote.question.replace(/^On /, ''), rep.name)}. Result: ${vote.result}`,
    categories: [
      { term: 'vote', label: 'Vote' },
      { term: vote.chamber.toLowerCase(), label: vote.chamber },
    ],
  }));

  // Build entries from bills
  const billEntries: AtomEntry[] = bills.items.map(bill => {
    const date = bill.latestAction?.actionDate ?? bill.introducedDate ?? '';
    const billPath =
      bill.congress && bill.type
        ? buildBillUrl(bill.congress, bill.type, bill.number)
        : `/bill/${bill.number}`;
    return {
      id: `${baseUrl}${billPath}`,
      title: `Sponsored: ${bill.number} - ${bill.title}`,
      link: `${baseUrl}${billPath}`,
      updated: new Date(date),
      published: new Date(bill.introducedDate ?? date),
      summary: bill.latestAction?.text ?? `Bill ${bill.number} sponsored by ${rep.name}`,
      categories: [{ term: 'bill', label: 'Legislation' }],
    };
  });

  // Build entries from news
  const newsEntries: AtomEntry[] = news.items.map(article => ({
    id: article.url,
    title: article.title,
    link: article.url,
    updated: new Date(article.publishedDate),
    published: new Date(article.publishedDate),
    summary: article.summary ?? `News about ${rep.name} from ${article.source}`,
    author: { name: article.source },
    categories: [{ term: 'news', label: 'News' }],
  }));

  // Combine and sort all entries by date (newest first)
  // An entry with no usable date is left out rather than dated today.
  const allEntries = [...voteEntries, ...billEntries, ...newsEntries]
    .filter(entry => !Number.isNaN(entry.updated.getTime()))
    .sort((a, b) => b.updated.getTime() - a.updated.getTime());

  // Limit to most recent 20 entries
  const entries = allEntries.slice(0, 20);

  // Generate feed
  const feedConfig = createRepresentativeFeedConfig(bioguideId, rep.name, rep.party, rep.state);

  // Update the feed timestamp to the most recent entry
  const firstEntry = entries[0];
  if (firstEntry) {
    feedConfig.updated = firstEntry.updated;
  }

  const atomXml = generateAtomFeed(feedConfig, entries);
  const complete = votes.complete && bills.complete && news.complete;

  return new NextResponse(atomXml, {
    status: 200,
    headers: {
      'Content-Type': 'application/atom+xml; charset=utf-8',
      // A feed with a section missing is served but not kept.
      'Cache-Control': complete ? 'public, s-maxage=1800, stale-while-revalidate=3600' : 'no-store',
    },
  });
}
