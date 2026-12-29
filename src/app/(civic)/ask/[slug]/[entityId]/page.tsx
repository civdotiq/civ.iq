/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Question Page — server component that fetches data and renders
 * template-specific answer pods.
 *
 * Default branch: legacy QuestionLayout (unchanged).
 * `?v=new` (or NEXT_PUBLIC_CIVIQ_V === 'new' in non-prod): AskResultPage
 * chassis that wraps the SAME typed pod with the redesign question echo,
 * citation rail, methodology, confidence band, and limitations.
 *
 * Route: /ask/[slug]/[entityId]
 */

import { notFound, permanentRedirect, redirect } from 'next/navigation';
import { unstable_cache } from 'next/cache';
import { Suspense, type ReactNode } from 'react';
import { getCachedRepresentative } from '@/lib/questions/get-representative';
import { getCachedCommitteeLookup } from '@/lib/questions/get-committee';
import { getTemplate, fillPattern } from '@/lib/questions/question-registry';
import { computeRelatedQuestions } from '@/lib/questions/related-questions';
import {
  fetchCampaignContributionsData,
  fetchVotingRecordData,
  fetchBillsSponsoredData,
  fetchDonorVotingAlignmentData,
  fetchTopicBillsData,
  fetchCommitteeActivityData,
  fetchCommitteeLobbyingData,
  type CampaignContributionsData,
  type VotingRecordTemplateData,
  type BillsSponsoredData,
  type TopicBillsData,
  type CommitteeMembersData,
  type CommitteeActivityData,
  type CommitteeLobbyingData,
} from '@/lib/questions/template-data-fetchers';
import { fetchStockTradesData, type StockTradesData } from '@/lib/questions/stock-trades';
import { resolvePolicyAreaSlug } from '@/lib/services/policy-area-search.service';
import { displaySector } from '@/lib/mesh/sector-display';
import { FAQPageSchema } from '@/components/seo/JsonLd';
import { commonName } from '@/features/representatives/utils/common-name';
import {
  FORMER_MEMBER_RECORD_QUESTIONS,
  formerMemberFacts,
  isFormerMember,
  memberRecordCongress,
} from '@/features/representatives/utils/former-member';
import { QuestionLayout } from '@/components/questions/QuestionLayout';
import { RelatedQuestions } from '@/components/questions/RelatedQuestions';
import { CampaignContributionsAnswer } from '@/components/questions/CampaignContributionsAnswer';
import { RECENT_VOTES_SHOWN, VotingRecordAnswer } from '@/components/questions/VotingRecordAnswer';
import {
  BillsSponsoredAnswer,
  formatBillLabel,
  simplifyBillStatus,
} from '@/components/questions/BillsSponsoredAnswer';
import { questionLede } from '@/lib/seo/answer-first';
import { ContactInfoAnswer } from '@/components/questions/ContactInfoAnswer';
import {
  DonorVotingAlignmentAnswer,
  DonorVotingAlignmentSkeleton,
} from '@/components/questions/DonorVotingAlignmentAnswer';
import { StockTradesAnswer } from '@/components/questions/StockTradesAnswer';
import { TopicBillsAnswer } from '@/components/questions/TopicBillsAnswer';
import {
  CommitteeMembersAnswer,
  displayName,
  partyStateLabel,
} from '@/components/questions/CommitteeMembersAnswer';
import { CommitteeActivityAnswer } from '@/components/questions/CommitteeActivityAnswer';
import { CommitteeLobbyingAnswer } from '@/components/questions/CommitteeLobbyingAnswer';
import { getCommitteeCorpusTotals, getCorpusMeta } from '@/lib/data-sources/lda-corpus/load';
import { getBillsByPolicyArea } from '@/lib/data-sources/bill-policy-areas/load';
import { congressTradingMonitor } from '@/lib/data-sources/senate-disclosure-service';
import { AskResultPage, type AskEntity } from '@/components/ask/AskResultPage';
import {
  getSenateVoteFreshness,
  type SenateVoteFreshness,
} from '@/features/representatives/services/senate-vote-freshness';
import { profileDatesLine } from '@/lib/provenance/profile-dates-line';
import {
  billsSponsoredDates,
  campaignContributionsDates,
  committeeActivityDates,
  committeeLobbyingDates,
  committeeMembersDates,
  contactInfoDates,
  saveQuestionDates,
  stockTradesDates,
  topicBillsDates,
  votingRecordDates,
  type QuestionDates,
} from '@/lib/questions/question-dates';
import { currentCongressLabel, newCongressEmptyNote } from '@/lib/data/congressional-constants';

export const revalidate = 3600;

// donor-voting-alignment streams its pod via Suspense and can spend up to
// ~120s on a cold analyzer compute. All other question templates finish in
// seconds; this ceiling is only load-bearing for the cold path.
export const maxDuration = 150;

// Empty generateStaticParams activates on-demand ISR — without it a
// dynamic-segment route renders per-request and `revalidate` is ignored.
export async function generateStaticParams(): Promise<Array<{ slug: string; entityId: string }>> {
  return [];
}

// A render that couldn't reach the FEC must not be served for the full hour.
// Next keeps the lowest revalidate seen during a render, so calling this
// unstable_cache entry (revalidate 300) shortens just that render's ISR life.
const markFecDegradedRender = unstable_cache(async () => true, ['ask-fec-degraded-render'], {
  revalidate: 300,
});

interface PageProps {
  params: Promise<{ slug: string; entityId: string }>;
}

/**
 * Build the FAQ schema answer sentence from typed template data.
 */
function buildFaqAnswer(
  slug: string,
  repName: string,
  data: {
    campaign?: CampaignContributionsData;
    voting?: VotingRecordTemplateData;
    billsSponsored?: BillsSponsoredData;
    stockTrades?: StockTradesData;
    topicBills?: TopicBillsData;
    committeeMembers?: CommitteeMembersData;
    committeeActivity?: CommitteeActivityData;
    committeLobbying?: CommitteeLobbyingData;
  }
): string {
  switch (slug) {
    case 'campaign-contributions': {
      const finance = data.campaign?.finance;
      const industries = data.campaign?.industries;
      if (finance?.totalRaised) {
        const topIndustry =
          industries?.topIndustries?.find(
            i =>
              i.industry !== 'Unknown' &&
              i.industry !== 'Other/Unknown' &&
              i.industry !== 'Not Employed' &&
              i.industry !== 'Unaffiliated / Non-employed'
          )?.industry ?? 'various sectors';
        const amount =
          finance.totalRaised >= 1_000_000
            ? `$${(finance.totalRaised / 1_000_000).toFixed(1)}M`
            : `$${(finance.totalRaised / 1_000).toFixed(0)}K`;
        const cycle = `${finance.cycle - 1}–${String(finance.cycle).slice(2)}`;
        const when = finance.isCurrentCycle
          ? `in the current ${cycle} cycle`
          : `in the ${cycle} cycle, the most recent with FEC filings`;
        return `${repName} has raised ${amount} ${when}, with ${displaySector(topIndustry)} as the largest contributing sector.`;
      }
      return `Campaign finance data for ${repName} is sourced from FEC filings.`;
    }
    case 'voting-record': {
      const votes = data.voting?.votes;
      if (votes?.totalResults) {
        return `${repName} has cast ${votes.totalResults.toLocaleString()} recorded votes in the current Congress.`;
      }
      return `Voting record data for ${repName} is sourced from Congress.gov.`;
    }
    case 'bills-sponsored': {
      const count = data.billsSponsored?.sponsoredCount;
      if (count) {
        return `${repName} has sponsored ${count} bill${count !== 1 ? 's' : ''} in the ${currentCongressLabel()}.`;
      }
      return `Sponsored legislation for ${repName} is sourced from Congress.gov.`;
    }
    case 'contact-info':
      return `Contact information for ${repName} is sourced from official congressional records.`;
    case 'stock-trades': {
      const trades = data.stockTrades?.trades ?? [];
      if (trades.length) {
        const latest = new Date(trades[0]!.transactionDate).toLocaleDateString('en-US', {
          month: 'long',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC',
        });
        return `${repName} has reported ${trades.length.toLocaleString()} stock trade${trades.length !== 1 ? 's' : ''} in the ${currentCongressLabel()}, most recently on ${latest}, according to STOCK Act periodic transaction reports.`;
      }
      if (data.stockTrades && !data.stockTrades.unavailable) {
        return `CIV.IQ found no stock trades reported by ${repName} in the ${currentCongressLabel()}.`;
      }
      return `Stock trade data for ${repName} is sourced from STOCK Act periodic transaction reports.`;
    }
    case 'donor-voting-alignment':
      return `${repName}'s yea-rate on bills touching top donor industries, based on FEC contributions and Congress.gov roll-call votes.`;
    case 'topic-bills': {
      const billCount = data.topicBills?.results?.bills?.length ?? 0;
      if (billCount > 0) {
        return `There are ${billCount} recent bills related to ${repName} in the current Congress.`;
      }
      return `Legislative data for ${repName} is sourced from Congress.gov and the Federal Register.`;
    }
    case 'committee-members': {
      const memberCount = data.committeeMembers?.committee?.members?.length ?? 0;
      if (memberCount > 0) {
        return `The ${repName} has ${memberCount} members in the ${currentCongressLabel()}.`;
      }
      return `Membership data for the ${repName} is sourced from Congress.gov.`;
    }
    case 'committee-activity': {
      const meetingCount = data.committeeActivity?.meetings?.length ?? 0;
      if (meetingCount > 0) {
        return `The ${repName} has held ${meetingCount} recent hearings or meetings.`;
      }
      return `Activity data for the ${repName} is sourced from Congress.gov.`;
    }
    case 'committee-lobbying': {
      const orgCount = data.committeLobbying?.lobbying?.organizationCount;
      if (orgCount) {
        // Dollar totals omitted: the committee analyzer aggregates a ~0.1% LDA
        // filing sample, so summed amounts are misleading (PLAN-lobbying-corpus-2026-07.md).
        return `${orgCount} organizations filed lobbying disclosures matched to the ${repName} by issue or agency.`;
      }
      return `Lobbying data for the ${repName} is sourced from Senate LDA disclosures.`;
    }
    default:
      return `Data for ${repName} is sourced from official government records.`;
  }
}

/**
 * Map upstream party string to the Cq chip 'd'/'r'/'i' variant.
 */
function partyVariant(party: string): 'd' | 'r' | 'i' {
  const p = party.trim().toLowerCase();
  if (p.startsWith('d')) return 'd';
  if (p.startsWith('r')) return 'r';
  return 'i';
}

interface ConfidenceComputation {
  score: number;
  basis: string;
}

/**
 * Per Correction 4: confidence is a heuristic over the resolved pod data.
 * - 0.91 when the primary field resolved
 * - 0.74 when partial / fallback data
 * - 0.40 when no data
 */
function computeConfidence(
  slug: string,
  data: {
    rep?: { name: string } | null;
    campaign?: CampaignContributionsData;
    voting?: VotingRecordTemplateData;
    billsSponsored?: BillsSponsoredData;
    stockTrades?: StockTradesData;
    topicBills?: TopicBillsData;
    committeeMembers?: CommitteeMembersData;
    committeeActivity?: CommitteeActivityData;
    committeLobbying?: CommitteeLobbyingData;
  }
): ConfidenceComputation {
  switch (slug) {
    case 'campaign-contributions': {
      const finance = data.campaign?.finance;
      const hasIndustries = (data.campaign?.industries?.topIndustries?.length ?? 0) > 0;
      if (finance?.totalRaised && hasIndustries) {
        return {
          score: 0.91,
          basis: 'FEC cycle totals and industry classification both resolved.',
        };
      }
      if ((finance?.totalRaised || hasIndustries) && data.campaign?.industriesUnavailable) {
        return {
          score: 0.74,
          basis: 'Partial FEC data; the industry breakdown could not be reached for this render.',
        };
      }
      if (finance?.totalRaised || hasIndustries) {
        return {
          score: 0.74,
          basis: 'Partial FEC data; some breakdowns are not yet filed for this cycle.',
        };
      }
      if (data.campaign?.financeUnavailable) {
        return { score: 0.4, basis: 'The FEC could not be reached for this page render.' };
      }
      return {
        score: 0.4,
        basis: 'No FEC filings resolved for this candidate ID in the current cycle.',
      };
    }
    case 'voting-record': {
      const totalVotes = data.voting?.votes?.totalResults ?? 0;
      if (totalVotes >= 50) {
        return {
          score: 0.91,
          basis: `Based on ${totalVotes.toLocaleString()} recorded floor votes in the current Congress.`,
        };
      }
      if (totalVotes > 0) {
        return {
          score: 0.74,
          basis: `Limited sample — only ${totalVotes} recorded floor votes resolved so far.`,
        };
      }
      return { score: 0.4, basis: 'No recorded floor votes resolved for this member.' };
    }
    case 'bills-sponsored': {
      const sponsored = data.billsSponsored?.sponsoredCount ?? 0;
      const cosponsored = data.billsSponsored?.cosponsoredCount ?? 0;
      if (sponsored + cosponsored > 0) {
        return {
          score: 0.91,
          basis: `Resolved ${sponsored} sponsored and ${cosponsored} cosponsored bills in the ${currentCongressLabel()}.`,
        };
      }
      return {
        score: 0.4,
        basis: 'No sponsored or cosponsored bills resolved in the current Congress.',
      };
    }
    case 'contact-info':
      return {
        score: 0.91,
        basis: 'Directory entry resolved from the canonical congress-legislators record.',
      };
    case 'stock-trades': {
      const trades = data.stockTrades?.trades ?? [];
      if (trades.length) {
        const filings = new Set(trades.map(t => t.filingId)).size;
        return {
          score: 0.91,
          basis: `Resolved ${trades.length.toLocaleString()} trades from ${filings.toLocaleString()} periodic transaction reports in the ${currentCongressLabel()}.`,
        };
      }
      if (data.stockTrades && !data.stockTrades.unavailable) {
        return {
          score: 0.74,
          basis: `No periodic transaction reports found for trades in the ${currentCongressLabel()}.`,
        };
      }
      return { score: 0.4, basis: 'The financial disclosure source could not be reached.' };
    }
    case 'donor-voting-alignment':
      return {
        score: 0.74,
        basis:
          'Confidence is medium by default — correlation only. The analyzer streams in; final sample size depends on bill subject tagging.',
      };
    case 'topic-bills': {
      const billCount = data.topicBills?.results?.bills?.length ?? 0;
      if (billCount > 0) {
        return {
          score: 0.91,
          basis: `Resolved ${billCount} bills tagged to this policy area in Congress.gov.`,
        };
      }
      return { score: 0.4, basis: 'No bills resolved under this policy-area tag.' };
    }
    case 'committee-members': {
      const count = data.committeeMembers?.committee?.members?.length ?? 0;
      if (count > 0) {
        return { score: 0.91, basis: `Resolved ${count} current members of the committee.` };
      }
      return { score: 0.4, basis: 'No committee member roster resolved.' };
    }
    case 'committee-activity': {
      const meetings = data.committeeActivity?.meetings?.length ?? 0;
      const bills = data.committeeActivity?.bills?.length ?? 0;
      if (meetings + bills > 0) {
        return {
          score: 0.91,
          basis: `Resolved ${meetings} recent meetings and ${bills} bills in committee.`,
        };
      }
      return { score: 0.4, basis: 'No recent committee meetings or bills resolved.' };
    }
    case 'committee-lobbying': {
      const orgs = data.committeLobbying?.lobbying?.organizationCount ?? 0;
      if (orgs > 0) {
        return {
          score: 0.91,
          basis: `Resolved lobbying disclosures from ${orgs.toLocaleString()} organizations.`,
        };
      }
      return {
        score: 0.4,
        basis: 'No Senate LDA filings naming this committee in the current period.',
      };
    }
    default:
      return { score: 0.4, basis: 'Heuristic baseline — slug not enumerated.' };
  }
}

export default async function QuestionPage({ params }: PageProps) {
  const { slug, entityId } = await params;
  // The ?v=new URL preview is retired so this route can be ISR-cached
  // (query strings are invisible to the ISR cache). The redesign remains
  // previewable in dev via NEXT_PUBLIC_CIVIQ_V=new.
  const useRedesign =
    process.env.NEXT_PUBLIC_CIVIQ_V === 'new' && process.env.NODE_ENV !== 'production';

  const template = getTemplate(slug);
  if (!template) notFound();

  // ── Topic entity resolution ──────────────────────────────────
  if (template.entityType === 'topic') {
    const policyArea = resolvePolicyAreaSlug(entityId);
    if (!policyArea) notFound();

    const question = fillPattern(template.questionPattern, { name: policyArea });
    const relatedQuestions = computeRelatedQuestions(slug, entityId, policyArea);
    // The page's bills are the corpus's newest ten for the area; its dates
    // (newest action, corpus build) come from the same corpus read the
    // sitemap uses, so the two agree.
    const [topicBills, corpusBills] = await Promise.all([
      fetchTopicBillsData(policyArea),
      getBillsByPolicyArea(policyArea, 10),
    ]);
    const dates: QuestionDates = topicBillsDates(corpusBills);

    const results = topicBills.results;
    const lede = results
      ? questionLede({
          slug: 'topic-bills',
          topic: policyArea,
          billsShown: Math.min(results.bills.length, 10),
          billsTotal: results.billsTotal ?? null,
          congress: results.billsCongress ?? null,
          asOf: results.metadata.generatedAt,
          committees: results.committees.map(c => ({ name: c.name, chamber: c.chamber })),
          regulationCount: results.regulations.length,
        })
      : null;
    const faqAnswer = lede ?? buildFaqAnswer(slug, policyArea, { topicBills });
    const podBody: ReactNode = topicBills.results ? (
      <TopicBillsAnswer results={topicBills.results} />
    ) : (
      <div className="border-2 border-black bg-white p-4 sm:p-6">
        <p className="type-sm text-gray-500">
          Data for this policy area is currently unavailable. Try again later.
        </p>
      </div>
    );

    if (useRedesign) {
      const { score, basis } = computeConfidence(slug, { topicBills });
      const entity: AskEntity = { type: 'topic', name: policyArea, slug: entityId };
      return (
        <>
          <FAQPageSchema question={question} answer={faqAnswer} dateModified={dates.latestRecord} />
          <AskResultPage
            slug={slug}
            category={template.category}
            question={question}
            entity={entity}
            confidence={score}
            confidenceBasis={basis}
            relatedQuestions={relatedQuestions}
          >
            {podBody}
          </AskResultPage>
        </>
      );
    }

    return (
      <>
        <FAQPageSchema question={question} answer={faqAnswer} dateModified={dates.latestRecord} />
        <QuestionLayout
          question={question}
          category={template.category}
          lede={lede}
          datesLine={profileDatesLine(dates)}
          relatedQuestions={<RelatedQuestions questions={relatedQuestions} />}
        >
          {topicBills.results ? (
            <TopicBillsAnswer results={topicBills.results} />
          ) : (
            <div className="border-2 border-black bg-white p-4 sm:p-6 lg:col-span-2">
              <p className="type-sm text-gray-500">
                Data for this policy area is currently unavailable. Try again later.
              </p>
            </div>
          )}
        </QuestionLayout>
      </>
    );
  }

  // ── Committee entity resolution ──────────────────────────────
  if (template.entityType === 'committee') {
    const lookup = await getCachedCommitteeLookup(entityId);
    if (lookup.status === 'not_found') notFound();
    if (lookup.status === 'unavailable') {
      // The committee list couldn't be read: say so (noindexed by the layout).
      return (
        <QuestionLayout
          question={`Committee ${entityId.toUpperCase()}`}
          category={template.category}
          relatedQuestions={null}
        >
          <div className="border-2 border-black bg-white p-4 sm:p-6 lg:col-span-2">
            <p className="type-sm text-gray-500">
              Committee details are currently unavailable. Try again later.
            </p>
          </div>
        </QuestionLayout>
      );
    }
    const committee = lookup.committee;

    const vars = { name: committee.name, chamber: committee.chamber };
    const question = fillPattern(template.questionPattern, vars);
    const relatedQuestions = computeRelatedQuestions(slug, entityId, committee.name);

    let committeeMembers: CommitteeMembersData | undefined;
    let committeeActivity: CommitteeActivityData | undefined;
    let committeLobbying: CommitteeLobbyingData | undefined;
    let committeeCorpus: Awaited<ReturnType<typeof getCommitteeCorpusTotals>> = null;
    // Latest record and Checked for the dates line and dateModified, from the
    // data the page already has (question-dates.ts). Never the render time.
    let dates: QuestionDates | null = null;

    switch (slug) {
      case 'committee-members':
        committeeMembers = { committee };
        dates = await committeeMembersDates(entityId);
        break;
      case 'committee-activity':
        committeeActivity = await fetchCommitteeActivityData(entityId, committee.chamber);
        dates = committeeActivityDates(committeeActivity);
        saveQuestionDates('committee-activity', entityId, dates);
        break;
      case 'committee-lobbying': {
        let corpusMeta: Awaited<ReturnType<typeof getCorpusMeta>> = null;
        [committeLobbying, committeeCorpus, corpusMeta] = await Promise.all([
          fetchCommitteeLobbyingData(entityId),
          getCommitteeCorpusTotals(entityId),
          getCorpusMeta(),
        ]);
        dates = committeeLobbyingDates(corpusMeta);
        break;
      }
      default:
        notFound();
    }

    const leader = (m: (typeof committee.leadership)['chair']) =>
      m ? `${displayName(m.representative)} ${partyStateLabel(m.representative)}` : null;
    const shownBills = committeeActivity?.bills.slice(0, 10) ?? [];
    const lede =
      slug === 'committee-members'
        ? questionLede({
            slug,
            committee: committee.name,
            memberCount: committee.members.length,
            subcommitteeCount: committee.subcommittees.length,
            chair: leader(committee.leadership.chair),
            rankingMember: leader(committee.leadership.rankingMember),
          })
        : slug === 'committee-activity' && committeeActivity
          ? questionLede({
              slug,
              committee: committee.name,
              meetings: committeeActivity.meetings,
              billsShown: shownBills.length,
              // ISO dates compare as strings; keep the latest.
              newestBillDate: shownBills.reduce<string | null>(
                (latest, b) => (latest && latest >= b.introducedDate ? latest : b.introducedDate),
                null
              ),
              asOf: committeeActivity.fetchedAt,
            })
          : slug === 'committee-lobbying'
            ? questionLede({
                slug,
                committee: committee.name,
                corpus: committeeCorpus
                  ? {
                      reportCount: committeeCorpus.windowFilingCount,
                      firstQuarter: committeeCorpus.quarterly[0]?.quarter,
                      lastQuarter: committeeCorpus.quarterly.at(-1)?.quarter,
                    }
                  : null,
              })
            : null;

    const faqAnswer =
      lede ??
      buildFaqAnswer(slug, committee.name, {
        committeeMembers,
        committeeActivity,
        committeLobbying,
      });

    const podBody: ReactNode = (
      <>
        {slug === 'committee-members' && committeeMembers && (
          <CommitteeMembersAnswer committee={committeeMembers.committee} />
        )}
        {slug === 'committee-activity' && committeeActivity && (
          <CommitteeActivityAnswer
            meetings={committeeActivity.meetings}
            bills={committeeActivity.bills}
            jurisdiction={committeeActivity.jurisdiction}
            fetchedAt={committeeActivity.fetchedAt}
          />
        )}
        {slug === 'committee-lobbying' && (
          <CommitteeLobbyingAnswer
            lobbying={committeLobbying?.lobbying ?? null}
            corpus={committeeCorpus}
            committeeId={entityId}
            committeeName={committee.name}
            chamber={committee.chamber}
            jurisdiction={committee.jurisdiction}
          />
        )}
      </>
    );

    if (useRedesign) {
      const { score, basis } = computeConfidence(slug, {
        committeeMembers,
        committeeActivity,
        committeLobbying,
      });
      const entity: AskEntity = {
        type: 'committee',
        name: committee.name,
        committeeId: entityId.toUpperCase(),
        chamber: committee.chamber,
        jurisdiction: committee.jurisdiction,
      };
      return (
        <>
          <FAQPageSchema
            question={question}
            answer={faqAnswer}
            dateModified={dates?.latestRecord}
          />
          <AskResultPage
            slug={slug}
            category={template.category}
            question={question}
            entity={entity}
            confidence={score}
            confidenceBasis={basis}
            relatedQuestions={relatedQuestions}
          >
            {podBody}
          </AskResultPage>
        </>
      );
    }

    return (
      <>
        <FAQPageSchema question={question} answer={faqAnswer} dateModified={dates?.latestRecord} />
        <QuestionLayout
          question={question}
          category={template.category}
          lede={lede}
          datesLine={profileDatesLine(dates)}
          relatedQuestions={<RelatedQuestions questions={relatedQuestions} />}
        >
          {podBody}
        </QuestionLayout>
      </>
    );
  }

  // ── Representative entity resolution ─────────────────────────
  if (template.entityType !== 'representative') notFound();

  const rep = await getCachedRepresentative(entityId.toUpperCase());
  if (!rep) notFound();
  // A former member keeps only their votes and bills, and only while the site
  // serves a Congress they sat in; every other question goes to the short profile.
  if (
    isFormerMember(rep.status) &&
    !(FORMER_MEMBER_RECORD_QUESTIONS.includes(slug) && formerMemberFacts(rep).hasRecordOnSite)
  ) {
    // Someone who just left the House may be a senator once the roster updates.
    if (rep.justLeftHouse) redirect(`/representative/${rep.bioguideId}`);
    permanentRedirect(`/representative/${rep.bioguideId}`);
  }

  const name = commonName(rep);
  const entity = { name, party: rep.party, state: rep.state };
  const question = fillPattern(template.questionPattern, entity);
  const relatedQuestions = computeRelatedQuestions(slug, entityId, name);
  const id = entityId.toUpperCase();
  const congress = memberRecordCongress(rep);

  // Fetch template-specific data via direct service calls (no self-fetch).
  // donor-voting-alignment is intentionally NOT awaited here — its analyzer
  // can take 40–55 seconds cold, so the pod streams in via Suspense below.
  let campaign: CampaignContributionsData | undefined;
  let voting: VotingRecordTemplateData | undefined;
  let senateVoteFreshness: SenateVoteFreshness | null = null;
  let billsSponsored: BillsSponsoredData | undefined;
  let stockTrades: StockTradesData | undefined;
  // Latest record and Checked for the dates line and dateModified, read from
  // the data the page already has or from stored values (question-dates.ts).
  // donor-voting-alignment streams in later and carries its own "Data as of".
  let dates: QuestionDates | null = null;

  switch (slug) {
    case 'campaign-contributions':
      campaign = await fetchCampaignContributionsData(id, rep.state);
      if (campaign.financeUnavailable || campaign.industriesUnavailable) {
        await markFecDegradedRender();
      }
      dates = campaignContributionsDates(campaign);
      saveQuestionDates('campaign-contributions', id, dates);
      break;
    case 'voting-record':
      [voting, senateVoteFreshness, dates] = await Promise.all([
        fetchVotingRecordData(id, rep.chamber, congress),
        rep.chamber === 'Senate' ? getSenateVoteFreshness() : Promise.resolve(null),
        votingRecordDates(rep.chamber),
      ]);
      break;
    case 'bills-sponsored':
      billsSponsored = await fetchBillsSponsoredData(id, congress);
      dates = billsSponsoredDates(billsSponsored);
      saveQuestionDates('bills-sponsored', id, dates);
      break;
    case 'stock-trades': {
      let tradesCheckedAt: string | null = null;
      [stockTrades, tradesCheckedAt] = await Promise.all([
        fetchStockTradesData(id, rep.chamber),
        congressTradingMonitor
          .getTradesCheckedAt(id, rep.chamber === 'Senate' ? 'senate' : 'house')
          .catch(() => null),
      ]);
      if (!stockTrades.unavailable) {
        dates = stockTradesDates(stockTrades.trades, tradesCheckedAt);
        saveQuestionDates('stock-trades', id, dates);
      }
      break;
    }
    case 'contact-info':
      dates = await contactInfoDates(id);
      break;
    case 'donor-voting-alignment':
      break;
    default:
      notFound();
  }

  const surname = rep.fullName?.last?.trim() || name.split(' ').pop() || name;
  const latestSponsored = billsSponsored?.bills.find(b => b.relationship === 'sponsored');
  const lede =
    slug === 'voting-record'
      ? questionLede({
          slug,
          name,
          surname,
          votes: (voting?.votes?.votes ?? []).slice(0, RECENT_VOTES_SHOWN),
          hasLegislationSummary: Boolean(voting?.bills),
          congress,
        })
      : slug === 'bills-sponsored'
        ? questionLede({
            slug,
            name,
            surname,
            sponsoredCount: billsSponsored?.sponsoredCount ?? 0,
            congress,
            asOf: billsSponsored?.fetchedAt,
            latest: latestSponsored
              ? {
                  number: formatBillLabel(latestSponsored),
                  title: latestSponsored.title,
                  introducedDate: latestSponsored.introducedDate,
                  status: simplifyBillStatus(latestSponsored.status),
                }
              : null,
          })
        : slug === 'campaign-contributions'
          ? questionLede({ slug, name, surname, finance: campaign?.finance ?? null })
          : slug === 'contact-info'
            ? questionLede({
                slug,
                name,
                surname,
                phone: rep.currentTerm?.phone ?? rep.phone,
                office: rep.currentTerm?.address ?? rep.contact?.dcOffice?.address,
                website: rep.currentTerm?.website ?? rep.website,
                hasContactForm: Boolean(rep.currentTerm?.contactForm ?? rep.contact?.contactForm),
                districtOfficeCount: rep.contact?.districtOffices?.length ?? 0,
              })
            : slug === 'stock-trades'
              ? questionLede({
                  slug,
                  name,
                  surname,
                  trades: stockTrades && !stockTrades.unavailable ? stockTrades.trades : null,
                })
              : null;

  // The opening is the answer; the template sentence is the fallback.
  const faqAnswer =
    lede ??
    buildFaqAnswer(slug, name, {
      campaign,
      voting,
      billsSponsored,
      stockTrades,
    });

  const podBody: ReactNode = (
    <>
      {slug === 'campaign-contributions' && campaign && (
        <CampaignContributionsAnswer
          finance={campaign.finance}
          financeUnavailable={campaign.financeUnavailable}
          industries={campaign.industries}
          industriesUnavailable={campaign.industriesUnavailable}
          voteFinanceInsight={campaign.voteFinance}
        />
      )}
      {slug === 'voting-record' && voting && (
        <VotingRecordAnswer
          votes={voting.votes}
          bills={voting.bills}
          fullRecord={{ href: `/representative/${id}/votes`, name }}
          senateVoteFreshness={senateVoteFreshness}
          emptyNote={isFormerMember(rep.status) ? null : newCongressEmptyNote('roll-call votes')}
        />
      )}
      {slug === 'bills-sponsored' && billsSponsored && (
        <BillsSponsoredAnswer
          bills={billsSponsored.bills}
          sponsoredCount={billsSponsored.sponsoredCount}
          cosponsoredCount={billsSponsored.cosponsoredCount}
          fetchedAt={billsSponsored.fetchedAt}
        />
      )}
      {slug === 'stock-trades' && stockTrades && (
        <StockTradesAnswer
          trades={stockTrades.trades}
          unavailable={stockTrades.unavailable}
          name={name}
          chamber={rep.chamber}
        />
      )}
      {slug === 'contact-info' && (
        <ContactInfoAnswer
          phone={rep.currentTerm?.phone ?? rep.phone}
          address={rep.currentTerm?.address ?? rep.contact?.dcOffice?.address}
          office={rep.currentTerm?.office}
          contactForm={rep.currentTerm?.contactForm ?? rep.contact?.contactForm}
          website={rep.currentTerm?.website ?? rep.website}
          email={rep.email}
          socialMedia={rep.socialMedia}
          committees={rep.committees}
          districtOffices={rep.contact?.districtOffices}
        />
      )}
      {slug === 'donor-voting-alignment' && (
        <Suspense fallback={<DonorVotingAlignmentSkeleton />}>
          <StreamedDonorVotingAlignment bioguideId={id} />
        </Suspense>
      )}
    </>
  );

  if (useRedesign) {
    const { score, basis } = computeConfidence(slug, {
      rep,
      campaign,
      voting,
      billsSponsored,
      stockTrades,
    });
    const earliestTerm = rep.terms?.[0]?.startYear;
    const tenureCaption = earliestTerm ? `In office since ${earliestTerm}` : undefined;
    const repEntity: AskEntity = {
      type: 'representative',
      name,
      bioguideId: id,
      party: partyVariant(rep.party),
      chamber: rep.chamber,
      state: rep.state,
      district: rep.district,
      portraitSrc: rep.imageUrl,
      tenureCaption,
    };
    return (
      <>
        <FAQPageSchema question={question} answer={faqAnswer} dateModified={dates?.latestRecord} />
        <AskResultPage
          slug={slug}
          category={template.category}
          question={question}
          entity={repEntity}
          confidence={score}
          confidenceBasis={basis}
          relatedQuestions={relatedQuestions}
        >
          {podBody}
        </AskResultPage>
      </>
    );
  }

  return (
    <>
      <FAQPageSchema question={question} answer={faqAnswer} dateModified={dates?.latestRecord} />
      <QuestionLayout
        question={question}
        category={template.category}
        lede={lede}
        datesLine={profileDatesLine(dates)}
        relatedQuestions={<RelatedQuestions questions={relatedQuestions} />}
      >
        {podBody}
      </QuestionLayout>
    </>
  );
}

/**
 * Streams the donor-voting-alignment pods via Suspense so the page shell
 * and skeleton render immediately — the underlying analyzer takes 40–55s
 * on a cold cache for newly-visited representatives.
 */
async function StreamedDonorVotingAlignment({ bioguideId }: { bioguideId: string }) {
  const data = await fetchDonorVotingAlignmentData(bioguideId);
  return <DonorVotingAlignmentAnswer voteFinance={data.voteFinance} />;
}
