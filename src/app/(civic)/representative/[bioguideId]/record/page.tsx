/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Incumbent Record Card — canonical page
 *
 * The five-second layer on top of the full profile: a nutrition-label
 * document of the member's record with per-number provenance. Every row
 * links into the existing profile tabs for drill-down; this page is a
 * front door, not a replacement.
 */

import { cache } from 'react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, permanentRedirect, redirect } from 'next/navigation';
import { BreadcrumbsWithContext } from '@/components/shared/navigation/BreadcrumbsWithContext';
import { RecordCardLabel } from '@/features/record-card/components/RecordCardLabel';
import { markDegradedRender } from '@/lib/degraded-render';
import { getRecordCardData } from '@/features/record-card/record-card-data';
import { getSenateVoteFreshness } from '@/features/representatives/services/senate-vote-freshness';
import { getEnhancedRepresentative } from '@/features/representatives/services/congress.service';
import { isFormerMember } from '@/features/representatives/utils/former-member';
import { getStateName, houseSeatLabel } from '@/lib/data/us-states';
import { ProfilePageSchema, BreadcrumbSchema } from '@/components/seo/JsonLd';
import { partyAdjective } from '@/lib/party-label';
import { recordCardMetaDescription } from '@/lib/seo/meta-descriptions';

export const runtime = 'nodejs';
export const revalidate = 3600; // ISR: hourly, matching the profile page

// Without generateStaticParams a dynamic-segment route is rendered per-request
// and `revalidate` is ignored. An empty list keeps builds free of external API
// calls; every bioguideId renders on demand, then serves from the ISR cache.
export async function generateStaticParams(): Promise<Array<{ bioguideId: string }>> {
  return [];
}

// generateMetadata and the page body share one composition per request
const getData = cache(async (bioguideId: string) => {
  if (!bioguideId || !/^[A-Za-z]\d{6}$/.test(bioguideId)) notFound();
  // Former members have no record card; their profile is the short page.
  const member = await getEnhancedRepresentative(bioguideId.toUpperCase());
  if (!member) notFound();
  if (isFormerMember(member.status)) {
    // Someone who just left the House may be a senator once the roster updates.
    if (member.justLeftHouse) redirect(`/representative/${member.bioguideId}`);
    permanentRedirect(`/representative/${member.bioguideId}`);
  }
  const data = await getRecordCardData(bioguideId);
  if (!data) notFound();
  if (data.keyVotesIncomplete) await markDegradedRender();
  return data;
});

export async function generateMetadata({
  params,
}: {
  params: Promise<{ bioguideId: string }>;
}): Promise<Metadata> {
  const { bioguideId } = await params;
  const data = await getData(bioguideId);
  const { member } = data;

  const seat =
    member.chamber === 'House'
      ? `${member.state}-${(member.district ?? '').padStart(2, '0')}`
      : `${getStateName(member.state) ?? member.state} Senator`;
  const title = `${member.name} — Incumbent Record Card (${seat})`;
  const description = recordCardMetaDescription(member.name);

  return {
    title,
    description,
    alternates: { canonical: `https://civdotiq.org/representative/${member.bioguideId}/record` },
    openGraph: {
      title,
      description,
      type: 'profile',
      images: [
        {
          url: `https://civdotiq.org/api/card/${member.bioguideId}?type=record`,
          width: 1200,
          height: 630,
        },
      ],
    },
  };
}

export default async function RecordCardPage({
  params,
}: {
  params: Promise<{ bioguideId: string }>;
}) {
  const { bioguideId } = await params;
  const data = await getData(bioguideId);
  const { member } = data;
  const senateVoteFreshness = member.chamber === 'Senate' ? await getSenateVoteFreshness() : null;

  const role = member.chamber === 'Senate' ? 'Senator' : 'Representative';
  const canonicalUrl = `https://civdotiq.org/representative/${member.bioguideId}/record`;

  return (
    <div className="min-h-screen bg-gray-50">
      <ProfilePageSchema
        url={canonicalUrl}
        person={{
          name: member.name,
          jobTitle: `${role} - ${member.state}${member.district ? ` ${houseSeatLabel(member.district)}` : ''}`,
          description: `${member.name}'s congressional record from government sources: bills, votes, campaign money, and district federal funding.`,
          image: member.imageUrl,
          affiliation: partyAdjective(member.party),
          sameAs: [`https://bioguide.congress.gov/search/bio/${member.bioguideId}`],
          worksFor: {
            name:
              member.chamber === 'Senate'
                ? 'United States Senate'
                : 'United States House of Representatives',
            url: member.chamber === 'Senate' ? 'https://senate.gov' : 'https://house.gov',
          },
        }}
      />
      <BreadcrumbSchema
        items={[
          { name: 'Home', url: 'https://civdotiq.org' },
          { name: 'Representatives', url: 'https://civdotiq.org/representatives' },
          {
            name: member.name,
            url: `https://civdotiq.org/representative/${member.bioguideId}`,
          },
          { name: 'Record card', url: canonicalUrl },
        ]}
      />
      <div className="mx-auto max-w-[828px] px-grid-2 py-grid-3 md:px-grid-3">
        <BreadcrumbsWithContext
          items={[
            { label: 'Representatives', href: '/representatives' },
            { label: member.name, href: `/representative/${member.bioguideId}` },
            { label: 'Record card', href: `/representative/${member.bioguideId}/record` },
          ]}
        />

        <div className="mt-grid-3">
          <RecordCardLabel data={data} senateVoteFreshness={senateVoteFreshness} />
        </div>

        <p className="mt-grid-3 text-sm tracking-[0.025em] text-gray-600">
          This card is the summary.{' '}
          <Link
            href={`/representative/${member.bioguideId}`}
            className="text-civiq-blue hover:underline"
          >
            Open the full profile
          </Link>{' '}
          for the complete voting record, finance detail, and district data behind every number.
        </p>
      </div>
    </div>
  );
}
