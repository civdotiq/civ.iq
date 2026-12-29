/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getCachedRepresentative } from '@/lib/questions/get-representative';
import { getCachedCommitteeLookup } from '@/lib/questions/get-committee';
import {
  getTemplate,
  getTitlePattern,
  fillPattern,
  getCategoryLabel,
} from '@/lib/questions/question-registry';
import { memberRecordCongress } from '@/features/representatives/utils/former-member';
import { congressLabel } from '@/lib/data/congressional-constants';
import { resolvePolicyAreaSlug } from '@/lib/services/policy-area-search.service';
import { fetchTopicBillsData } from '@/lib/questions/template-data-fetchers';
import { fetchStockTradesData } from '@/lib/questions/stock-trades';
import { BreadcrumbSchema } from '@/components/seo/JsonLd';
import { SITE_OG_IMAGES } from '@/lib/social/site-og-image';
import { commonName } from '@/features/representatives/utils/common-name';

interface LayoutProps {
  children: React.ReactNode;
  params: Promise<{ slug: string; entityId: string }>;
}

/**
 * Most members report no stock trades; those pages carry only the empty
 * state, so keep them out of the index (the sitemap omits them too).
 */
async function representativeRobots(
  slug: string,
  bioguideId: string,
  chamber: 'House' | 'Senate'
): Promise<Metadata['robots']> {
  if (slug !== 'stock-trades') return undefined;
  const { trades } = await fetchStockTradesData(bioguideId, chamber);
  return trades.length ? undefined : { index: false, follow: true };
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; entityId: string }>;
}): Promise<Metadata> {
  const { slug, entityId } = await params;

  const template = getTemplate(slug);
  if (!template) return { title: 'Question not found' };

  try {
    let title: string;
    let description: string;
    let robots: Metadata['robots'];
    const url = `https://civdotiq.org/ask/${slug}/${entityId}`;

    if (template.entityType === 'topic') {
      const policyArea = resolvePolicyAreaSlug(entityId);
      if (!policyArea) return { title: 'Topic not found' };
      title = fillPattern(template.questionPattern, { name: policyArea });
      description = fillPattern(template.descriptionPattern, { name: policyArea });
      // An empty topic page reads as a soft 404 to Google. Shares the page's
      // cached searchPolicyArea result, so this adds no upstream calls.
      const topicBills = await fetchTopicBillsData(policyArea);
      if (!topicBills.results?.bills.length) robots = { index: false, follow: true };
    } else if (template.entityType === 'committee') {
      const lookup = await getCachedCommitteeLookup(entityId);
      // not_found: the page 404s and not-found.tsx titles it.
      if (lookup.status === 'not_found') return { title: 'Committee not found' };
      if (lookup.status === 'unavailable') {
        return { title: 'Committee details unavailable', robots: { index: false, follow: true } };
      }
      const committee = lookup.committee;
      const vars = { name: committee.name, chamber: committee.chamber };
      title = fillPattern(template.questionPattern, vars);
      description = fillPattern(template.descriptionPattern, vars);
    } else {
      const rep = await getCachedRepresentative(entityId.toUpperCase());
      if (!rep) return { title: 'Representative not found' };
      const entity = {
        name: commonName(rep),
        party: rep.party,
        state: rep.state,
        congress: congressLabel(memberRecordCongress(rep)),
      };
      title = fillPattern(getTitlePattern(template), entity);
      description = fillPattern(template.descriptionPattern, entity);
      robots = await representativeRobots(slug, entityId.toUpperCase(), rep.chamber);
    }

    return {
      title,
      description,
      alternates: { canonical: url },
      ...(robots ? { robots } : {}),
      openGraph: {
        images: SITE_OG_IMAGES,
        title,
        description,
        url,
        siteName: 'CIV.IQ',
        type: 'website',
      },
      twitter: {
        card: 'summary',
        title,
        description,
        site: '@civdotiq',
      },
    };
  } catch {
    return { title: 'Question', description: 'Civic intelligence question page' };
  }
}

export default async function AskLayout({ children, params }: LayoutProps) {
  const { slug, entityId } = await params;

  const template = getTemplate(slug);
  if (!template) notFound();

  let entityName: string;

  if (template.entityType === 'topic') {
    entityName = resolvePolicyAreaSlug(entityId) ?? 'Topic';
  } else if (template.entityType === 'committee') {
    entityName = 'Committee';
    try {
      const lookup = await getCachedCommitteeLookup(entityId);
      if (lookup.status === 'found') entityName = lookup.committee.name;
    } catch {
      // Breadcrumb falls back to generic label
    }
  } else {
    entityName = 'Representative';
    try {
      const rep = await getCachedRepresentative(entityId.toUpperCase());
      if (rep) entityName = commonName(rep);
    } catch {
      // Breadcrumb falls back to generic label
    }
  }

  const categoryLabel = getCategoryLabel(template.category);
  const questionTitle = template.questionPattern.replace(/\{name\}/g, entityName);

  return (
    <>
      <BreadcrumbSchema
        items={[
          { name: 'Home', url: 'https://civdotiq.org' },
          { name: 'Questions', url: 'https://civdotiq.org/ask' },
          { name: categoryLabel, url: `https://civdotiq.org/ask#${template.category}` },
          { name: questionTitle, url: `https://civdotiq.org/ask/${slug}/${entityId}` },
        ]}
      />
      {children}
    </>
  );
}
