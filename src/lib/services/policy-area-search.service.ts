/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Policy Area Search Service
 *
 * Extracted from the /api/search/policy-area route for direct import
 * by question-template pages (no self-fetch).
 *
 * Cross-domain search by Congress.gov policyArea: bills, regulations,
 * spending, and oversight committees.
 *
 * Bills come from the committed GovInfo BILLSTATUS corpus, not the live
 * Congress.gov /bill list: that list never returns policyArea and the API has
 * no policy-area filter (PLAN-bill-policy-area-corpus.md).
 */

import { cachedFetch } from '@/lib/cache';
import {
  getPolicyAreaMapping,
  getAgencySlugsForPolicyArea,
  getAllPolicyAreas,
} from '@/lib/connections/policy-area-map';
import { getCommitteesForAgency } from '@/lib/connections/committee-agency-map';
import { slugifyPolicyArea } from '@/lib/questions/question-registry';
import type { FederalRegisterAPIResponse, FederalRegisterItem } from '@/types/federal-register';
import type { PolicyAreaResults, JoinMetadata } from '@/types/joins';
import type { BillStatus } from '@/types/bill';
import { billTypeChamber, mapCongressStatus } from '@/lib/services/bill.service';
import {
  awardingAgencyFilters,
  fetchAgencyObligations,
} from '@/lib/services/usaspending-search.service';
import { getBillsByPolicyArea } from '@/lib/data-sources/bill-policy-areas/load';

const FEDERAL_REGISTER_API = 'https://www.federalregister.gov/api/v1';
const CACHE_TTL = 2 * 60 * 60; // 2 hours (seconds)

async function fetchRegulations(
  agencySlugs: string[],
  keywords: string[],
  limit: number
): Promise<FederalRegisterItem[]> {
  if (agencySlugs.length === 0) return [];

  const allItems: FederalRegisterItem[] = [];
  const seen = new Set<string>();

  for (const slug of agencySlugs.slice(0, 3)) {
    const params = new URLSearchParams();
    params.set('per_page', limit.toString());
    params.set('order', 'newest');
    params.set('conditions[agencies][]', slug);
    [
      'document_number',
      'title',
      'abstract',
      'type',
      'publication_date',
      'html_url',
      'pdf_url',
      'agencies',
      'comment_url',
      'comments_close_on',
      'effective_on',
    ].forEach(f => params.append('fields[]', f));

    try {
      const response = await fetch(`${FEDERAL_REGISTER_API}/documents.json?${params.toString()}`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'CIV.IQ/1.0 (Civic Intelligence Platform)',
        },
      });

      if (!response.ok) continue;

      const data: FederalRegisterAPIResponse = await response.json();
      for (const doc of data.results) {
        if (seen.has(doc.document_number)) continue;
        seen.add(doc.document_number);

        const primaryAgency = doc.agencies?.[0];
        let type: FederalRegisterItem['type'] = 'notice';
        if (doc.type === 'Proposed Rule') type = 'proposed_rule';
        else if (doc.type === 'Rule') type = 'final_rule';

        allItems.push({
          id: doc.document_number,
          title: doc.title,
          summary: doc.abstract,
          type,
          publishedDate: doc.publication_date,
          agency: primaryAgency?.name ?? 'Unknown Agency',
          agencySlug: primaryAgency?.slug ?? 'unknown',
          url: doc.html_url,
          pdfUrl: doc.pdf_url,
          commentUrl: doc.comment_url ?? undefined,
          commentsCloseOn: doc.comments_close_on ?? undefined,
          effectiveDate: doc.effective_on ?? undefined,
        });
      }
    } catch {
      // continue to next agency
    }
  }

  if (keywords.length > 0) {
    const lowerKeywords = keywords.map(k => k.toLowerCase());
    return allItems
      .filter(item => {
        const text = `${item.title} ${item.summary ?? ''}`.toLowerCase();
        return lowerKeywords.some(k => text.includes(k));
      })
      .slice(0, limit);
  }

  return allItems.slice(0, limit);
}

/**
 * Search across domains for a given policy area.
 * Returns bills, regulations, spending, and oversight committees.
 */
export async function searchPolicyArea(
  policyArea: string,
  limit: number = 10
): Promise<PolicyAreaResults | null> {
  const mapping = getPolicyAreaMapping(policyArea);
  if (!mapping) return null;

  const cacheKey = `service:policy-area-search:v3:${policyArea}:${limit}`;

  return cachedFetch(
    cacheKey,
    async () => {
      const agencySlugs = getAgencySlugsForPolicyArea(policyArea);

      const committeeSet = new Map<
        string,
        { code: string; name: string; chamber: 'House' | 'Senate' | 'Joint' }
      >();
      for (const slug of agencySlugs) {
        for (const cm of getCommitteesForAgency(slug)) {
          committeeSet.set(cm.committeeCode, {
            code: cm.committeeCode,
            name: cm.committeeName,
            chamber: cm.chamber,
          });
        }
      }
      const committees = [...committeeSet.values()];

      const [corpus, regulations, obligations] = await Promise.all([
        getBillsByPolicyArea(policyArea, limit),
        fetchRegulations(agencySlugs, mapping.federalRegisterKeywords, limit),
        fetchAgencyObligations(awardingAgencyFilters(agencySlugs)),
      ]);

      const bills = (corpus?.bills ?? []).map(b => ({
        id: b.id,
        title: b.title,
        status:
          mapCongressStatus(b.latestActionText ?? undefined, billTypeChamber(b.type)) ??
          ('introduced' as BillStatus),
        introducedDate: b.introducedDate,
      }));

      const spending = {
        totalAmount: obligations?.total ?? null,
        topAgencies: obligations?.agencies ?? [],
      };

      const dataSources: string[] = corpus ? ['govinfo.gov'] : [];
      if (regulations.length > 0) dataSources.push('federalregister.gov');
      if (obligations?.agencies.length) dataSources.push('usaspending.gov');

      const metadata: JoinMetadata = {
        generatedAt: new Date().toISOString(),
        dataSources,
        joinType: 'policy-area-search',
        dataQuality: corpus ? 'complete' : 'partial',
      };

      return {
        policyArea,
        bills,
        billsTotal: corpus?.total ?? null,
        billsCongress: corpus?.congress ?? null,
        regulations,
        spending,
        committees,
        metadata,
      };
    },
    CACHE_TTL,
    // A failed spending lookup is retried on the next request.
    result => result.spending.totalAmount !== null
  );
}

/**
 * Resolve a URL slug back to the canonical policy area name.
 * "armed-forces-and-national-security" → "Armed Forces and National Security"
 */
export function resolvePolicyAreaSlug(slug: string): string | null {
  const normalized = slug.toLowerCase();
  for (const area of getAllPolicyAreas()) {
    if (slugifyPolicyArea(area) === normalized) return area;
  }
  return null;
}
