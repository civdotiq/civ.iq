'use client';

/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { useState, useEffect } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import UnifiedRepresentativeCard from '@/components/districts/shared/UnifiedRepresentativeCard';
import UnifiedDistrictSidebar from '@/components/districts/shared/UnifiedDistrictSidebar';
import UnifiedDemographicsDisplay from '@/components/districts/shared/UnifiedDemographicsDisplay';
import NeighboringDistricts from '@/features/districts/components/NeighboringDistricts';
import FederalSpendingProfile from '@/features/spending/components/FederalSpendingProfile';
import { SpendingNarrativeSection } from '@/features/spending/components/SpendingNarrativeSection';
import { DistrictRelevantBills } from '@/features/districts/components/DistrictRelevantBills';
import { DistrictCharts } from '@/features/districts/components/DistrictCharts';
import { EconomicIndicatorsSection } from '@/features/districts/components/EconomicIndicatorsSection';
import { CommunityProfileSection } from '@/features/districts/components/CommunityProfileSection';
import { HousingAffordabilitySection } from '@/features/districts/components/HousingAffordabilitySection';
import ServicesHealthProfile from '@/features/districts/components/ServicesHealthProfile';
import logger from '@/lib/logging/simple-logger';
import { DistrictExportButton } from '@/shared/components/ui/DistrictExportButton';
import { ShareButton } from '@/components/shared/social/ShareButton';
import { FiledCandidates2026, raceId2026 } from '@/components/elections/FiledCandidates2026';
import { FAQSection } from '@/components/seo/WikipediaStyleSEO';
import type { FAQItem } from '@/components/seo/WikipediaStyleSEO';
import { DistrictFooter } from '@/components/seo/DistrictFooter';
import { OpenDataStrip } from '@/components/shared/ui/OpenDataStrip';
import { DataProvenance } from '@/shared/components/ui/DataProvenance';
import { districtPageSources } from '@/lib/provenance/page-sources';
import { METHOD_AI } from '@/lib/provenance/source-registry';
import { getVacancyInfo, formatVacancyMessage } from '@/lib/data/congressional-vacancies';
import type { DistrictDetails } from '@/lib/districts/district-details';
import { getStateName } from '@/lib/data/us-states';
import { buildStatePageUrl } from '@/lib/helpers/url-builders';

const DistrictIntelligenceCard = dynamic(
  () => import('@/components/intelligence/DistrictIntelligenceCard'),
  {
    ssr: false,
    loading: () => (
      <div className="bg-white border-2 border-black p-6 animate-pulse">
        <div className="h-6 bg-gray-200 border-2 border-gray-300 w-1/2 mb-4" />
        <div className="h-24 bg-gray-200 border-2 border-gray-300" />
      </div>
    ),
  }
);

const DistrictProfileCard = dynamic(() => import('@/components/mesh/DistrictProfileCard'), {
  ssr: false,
  loading: () => (
    <div className="bg-white border-2 border-black p-6 animate-pulse">
      <div className="h-6 bg-gray-200 border-2 border-gray-300 w-1/2 mb-4" />
      <div className="h-32 bg-gray-200 border-2 border-gray-300" />
    </div>
  ),
});

// Dynamic import of the map component to avoid SSR issues
const DistrictMap = dynamic(() => import('@/features/districts/components/DistrictMap'), {
  ssr: false,
  loading: () => (
    <div className="flex items-center justify-center h-96 bg-white border-2 border-gray-300">
      <div className="text-center">
        <div className="inline-block animate-spin h-8 w-8 border-b-2 border-civiq-blue mb-2" />
        <p className="text-sm text-gray-600">Loading district map...</p>
      </div>
    </div>
  ),
});

interface APIResponse {
  district: DistrictDetails;
  metadata: {
    timestamp: string;
    dataSource: string;
    note: string;
    districtBoundaries: {
      congress: string;
      redistrictingYear: string;
      source: string;
      note: string;
    };
  };
}

/** Non-voting House seats: DC and the territories elect a Delegate, Puerto Rico a Resident Commissioner. */
function nonVotingTitle(state: string): string | undefined {
  const code = state.toUpperCase();
  if (code === 'PR') return 'Resident Commissioner';
  return ['DC', 'GU', 'VI', 'AS', 'MP'].includes(code) ? 'Delegate' : undefined;
}

/** "Michigan District 12", "Alaska At-Large" — the API's name reads "AK District 0". */
function seatDisplayName(district: DistrictDetails): string {
  if (district.number === 'STATE') return district.name;
  const stateName = getStateName(district.state) ?? district.state;
  const seat = district.number.replace(/^0+/, '');
  return seat === '' || /^at[- ]?large$/i.test(district.number)
    ? `${stateName} At-Large`
    : `${stateName} District ${seat}`;
}

interface DistrictPageClientProps {
  /** Canonical id, already checked against the seat list on the server. */
  districtId: string;
  /** Server-rendered details; null when the server ran out of time, so the browser fetches. */
  initialDistrict: DistrictDetails | null;
  /** Answer-first opening, built on the server from the same details. */
  lede?: string | null;
  /** "Latest record: … · Checked: …", built on the server from the same details. */
  datesLine?: string;
  /** The seat was redrawn and the new lines are in force. Decided on the server. */
  newLines?: boolean;
}

export default function DistrictPageClient({
  districtId,
  initialDistrict,
  lede,
  datesLine,
  newLines = false,
}: DistrictPageClientProps) {
  const [district, setDistrict] = useState<DistrictDetails | null>(initialDistrict);
  const [loading, setLoading] = useState(initialDistrict === null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialDistrict) return;

    async function fetchDistrict() {
      try {
        setLoading(true);
        logger.info('Starting fetch for district:', districtId);

        const response = await fetch(`/api/districts/${districtId}`);
        logger.info('Fetch response:', response.status, response.statusText);

        if (!response.ok) {
          throw new Error(`Failed to fetch district: ${response.status}`);
        }

        const data: APIResponse = await response.json();
        logger.info('District data loaded:', data.district.name);
        setDistrict(data.district);
      } catch (err) {
        logger.error('District fetch error:', err);
        setError(err instanceof Error ? err.message : 'Failed to load district');
      } finally {
        logger.info('District loading complete');
        setLoading(false);
      }
    }

    fetchDistrict();
  }, [districtId, initialDistrict]);

  if (loading) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-center">
          <div className="inline-block animate-spin h-12 w-12 border-b-2 border-civiq-blue"></div>
          <p className="mt-4 text-gray-600">Loading district details...</p>
        </div>
      </div>
    );
  }

  if (error || !district) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <div className="text-center">
          <h1 className="text-2xl font-bold text-gray-900 mb-2">District data unavailable</h1>
          <p className="text-gray-600 mb-4">
            We couldn&apos;t load this district right now. Please try again in a minute.
          </p>
          <Link
            href="/districts"
            className="inline-flex items-center px-4 py-2 bg-civiq-blue text-white font-medium hover:bg-civiq-blue"
          >
            Browse All Districts
          </Link>
        </div>
      </div>
    );
  }

  const seatName = seatDisplayName(district);

  return (
    <div className="min-h-screen bg-white density-default">
      {/* Main Content */}
      <main className="container mx-auto px-4 py-8">
        {/* Breadcrumb Navigation */}
        <nav className="text-sm text-gray-500 mb-6">
          <Link href="/" className="hover:text-civiq-blue">
            Home
          </Link>
          <span className="mx-2">›</span>
          <Link href="/districts" className="hover:text-civiq-blue">
            Districts
          </Link>
          <span className="mx-2">›</span>
          <Link href={buildStatePageUrl(district.state)} className="hover:text-civiq-blue">
            {getStateName(district.state) ?? district.state}
          </Link>
          <span className="mx-2">›</span>
          <span className="font-medium text-gray-900">{districtId}</span>
        </nav>

        {(() => {
          const [vState, vDistrict] = districtId.split('-');
          if (!vState || !vDistrict) return null;
          const vacancy = getVacancyInfo(vState, vDistrict.padStart(2, '0'));
          if (!vacancy) return null;
          const electionDate = vacancy.specialElection?.date;
          return (
            <div
              role="status"
              aria-label="Seat vacant"
              className="border-2 border-civiq-amber bg-amber-50 p-grid-2 md:p-grid-3 mb-grid-3"
            >
              <div className="text-sm font-semibold uppercase tracking-wide text-civiq-amber">
                Seat vacant
                {electionDate ? ` · Special election ${electionDate}` : ''}
              </div>
              <p className="mt-1 text-sm text-gray-700">{formatVacancyMessage(vacancy)}</p>
            </div>
          );
        })()}

        {/* Page Title */}
        <div className="mb-8 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-gray-900 mb-2">{seatName}</h1>
            <p className="text-gray-600">
              Congressional District in {district.state}
              {district.geography.counties.length > 0 &&
                ` • ${district.geography.counties.length} ${
                  district.geography.counties.length === 1 ? 'County' : 'Counties'
                }`}
            </p>
            {lede && (
              <p className="mt-3 max-w-3xl text-base text-gray-700 leading-relaxed">{lede}</p>
            )}
            {/* Remove when ACS_5YR_VINTAGE moves to a release on the 2026 lines. */}
            {newLines && (
              <p className="mt-3 max-w-3xl border-l-4 border-amber-600 bg-amber-50 p-2 text-sm text-gray-900">
                {getStateName(district.state) ?? district.state}’s congressional districts changed
                on January 3, 2027. The Census figures on this page still describe the old{' '}
                {districtId}.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/districts/${districtId}/print`}
              className="inline-flex items-center gap-1.5 px-4 py-2 border-2 border-black bg-white text-sm font-medium text-gray-700 hover:bg-gray-50 hover:border-civiq-blue focus:outline-none focus-visible:ring-2 focus-visible:ring-civiq-blue focus-visible:ring-offset-2"
              style={{ borderRadius: 0 }}
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z"
                />
              </svg>
              <span>Print Civic Pack</span>
            </Link>
            <DistrictExportButton districtId={districtId} />
            <ShareButton url={`/districts/${districtId}`} title={seatName} />
          </div>
        </div>

        {/* Content Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* Main Content */}
          <div className="lg:col-span-2 space-y-8">
            {/* Representative */}
            <UnifiedRepresentativeCard
              representative={district.representative}
              districtName={seatName}
              federalTitle={nonVotingTitle(district.state)}
            />

            {/* 2026 election — FEC filings for this seat */}
            {(() => {
              const seatRaceId = raceId2026('House', district.state, district.number);
              if (!seatRaceId) return null;
              return (
                <div className="bg-white border-2 border-black p-4 sm:p-8">
                  <h2 className="text-xl font-bold text-gray-900 mb-4">2026 election</h2>
                  <FiledCandidates2026
                    raceId={seatRaceId}
                    state={district.state}
                    showRedistrictingNote={!newLines}
                  />
                </div>
              );
            })()}

            {/* Interactive Map */}
            <div className="bg-white border-2 border-black p-4 sm:p-8">
              <h2 className="text-xl font-bold text-gray-900 mb-4">District Boundaries</h2>
              <DistrictMap state={district.state} district={district.number} />
            </div>

            {/* Demographics */}
            <UnifiedDemographicsDisplay demographics={district.demographics} />

            {/* Demographic Charts */}
            {district.demographics && (
              <DistrictCharts
                districtData={{
                  demographics: district.demographics,
                  political: district.political,
                  representative: district.representative,
                }}
              />
            )}

            {/* Economic Indicators */}
            <EconomicIndicatorsSection districtId={districtId} />

            {/* Community Profile */}
            <CommunityProfileSection districtId={districtId} />

            {/* Housing Affordability */}
            <HousingAffordabilitySection districtId={districtId} />

            {/* Education, Healthcare & Public Health (CDC PLACES district estimate) */}
            <ServicesHealthProfile districtId={districtId} />

            {/* Federal Spending */}
            <FederalSpendingProfile districtId={districtId} />

            {/* AI Spending Narrative */}
            <SpendingNarrativeSection districtId={districtId} />

            {/* Relevant Legislation */}
            <DistrictRelevantBills districtId={districtId} />

            {/* Intelligence */}
            <DistrictIntelligenceCard districtId={districtId} />

            {/* District Intelligence Profile */}
            <DistrictProfileCard districtId={districtId} />
          </div>

          {/* Sidebar */}
          <div className="space-y-8">
            {/* Navigation */}
            <UnifiedDistrictSidebar
              representativeName={district.representative.name}
              representativeLink={`/representative/${district.representative.bioguideId}`}
              counties={district.geography.counties}
              majorCities={district.geography.majorCities}
              quickLinks={[
                { href: '/representatives', label: 'All Representatives' },
                { href: '/districts', label: 'All Districts' },
                {
                  href: `/districts/${district.state}-STATE`,
                  label: `${district.state} Senate Seats`,
                },
              ]}
            />

            {/* Wikidata Facts */}
            {district.wikidata && (
              <div className="bg-white border-2 border-black p-4 sm:p-8">
                <h3 className="text-lg font-semibold text-gray-900 mb-4">Historical Facts</h3>
                <div className="space-y-3">
                  {district.wikidata.established && (
                    <div>
                      <span className="text-sm font-medium text-gray-700">Established: </span>
                      <span className="text-sm text-gray-600">
                        {new Date(district.wikidata.established).getUTCFullYear()}
                      </span>
                    </div>
                  )}
                  {district.wikidata.wikipediaUrl && (
                    <div>
                      <a
                        href={district.wikidata.wikipediaUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-sm text-civiq-blue hover:text-civiq-blue"
                      >
                        View on Wikipedia →
                      </a>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Neighboring Districts */}
        <div className="mt-12">
          <NeighboringDistricts currentDistrict={district.id} />
        </div>

        {/* Wikipedia-style SEO Section */}
        <div className="mt-12 space-y-8">
          <DataProvenance
            variant="block"
            sources={districtPageSources(district)}
            headline={datesLine}
            note={
              <>
                The spending narrative is written by AI from USAspending.gov data and is labeled
                where it appears. It is not a source itself.{' '}
                <Link href={METHOD_AI} className="text-civiq-blue hover:underline">
                  How we analyze data →
                </Link>
              </>
            }
          />

          {/* FAQ Section - Common questions about the district */}
          <FAQSection
            faqs={[
              {
                question: `Who represents ${seatName}?`,
                answer:
                  district.number === 'STATE'
                    ? `${district.representative.name} (${district.representative.party}) currently represents ${district.state} in the U.S. Senate.`
                    : `${district.representative.name} (${district.representative.party}) currently represents ${seatName} in the U.S. House of Representatives.`,
              },
              {
                question:
                  district.number === 'STATE'
                    ? `What are the major counties in ${district.state}?`
                    : `What counties are in ${seatName}?`,
                answer:
                  district.number === 'STATE'
                    ? `${district.state} has ${district.geography.counties.length} major counties including: ${district.geography.counties.slice(0, 5).join(', ')}${district.geography.counties.length > 5 ? ` and ${district.geography.counties.length - 5} more` : ''}.`
                    : `${seatName} includes ${district.geography.counties.length} counties: ${district.geography.counties.slice(0, 5).join(', ')}${district.geography.counties.length > 5 ? ` and ${district.geography.counties.length - 5} more` : ''}.`,
              },
              {
                question:
                  district.number === 'STATE'
                    ? `What are the major cities in ${district.state}?`
                    : `What are the major cities in ${seatName}?`,
                answer:
                  district.geography.majorCities.length > 0
                    ? district.number === 'STATE'
                      ? `The major cities in ${district.state} include ${district.geography.majorCities.join(', ')}.`
                      : `The major cities in this district include ${district.geography.majorCities.join(', ')}.`
                    : `This district encompasses various communities across ${district.state}.`,
              },
              district.demographics?.population
                ? {
                    question:
                      district.number === 'STATE'
                        ? `What is the population of ${district.state}?`
                        : `What is the population of ${seatName}?`,
                    answer:
                      district.number === 'STATE'
                        ? `${district.state} has a population of approximately ${district.demographics.population.toLocaleString('en-US')} residents.`
                        : `${seatName} has a population of approximately ${district.demographics.population.toLocaleString('en-US')} residents.`,
                  }
                : null,
            ].filter((faq): faq is FAQItem => faq !== null)}
            title="Frequently Asked Questions"
          />

          {/* Contextual Footer - Ulm Style */}
          <DistrictFooter
            districtName={seatName}
            state={district.state}
            districtNumber={district.number}
            representativeName={district.representative.name}
            representativeBioguideId={district.representative.bioguideId}
            representativeParty={district.representative.party}
            population={district.demographics?.population}
            cookPVI={district.political?.cookPVI}
          />
          <OpenDataStrip
            feedUrl={`/api/feed/district/${districtId}`}
            feedLabel="District Feed"
            apiUrl={`/api/v1/districts/${districtId}`}
            exportUrl={`/api/district/${districtId}/export`}
          />
        </div>
      </main>
    </div>
  );
}
