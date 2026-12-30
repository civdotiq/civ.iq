/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 *
 * Weekly digest issue — one complete ISO week of votes (with the featured
 * state delegation's positions), bills that moved, and new FEC filings.
 */

import type { Metadata } from 'next';
import Link from 'next/link';
import { markDegradedRender } from '@/lib/degraded-render';
import { notFound, permanentRedirect } from 'next/navigation';
import { RepLink, BillLink, VoteLink } from '@/components/shared/links/EntityLinks';
import { getPartyTextClass } from '@/lib/party-colors';
import { getDigestIssue } from '@/lib/digest/assemble';
import { issueModifiedOn, recordIssueDates } from '@/lib/digest/issue-dates';
import { profileDatesLine } from '@/lib/provenance/profile-dates-line';
import { congressesInWeek, parseWeekId, formatWeekRange } from '@/lib/digest/week';
import { getStateName, isValidStateCode } from '@/lib/data/us-states';
import {
  voteQuestionContext,
  fecFormContext,
  billActionContext,
  extractBillRefs,
} from '@/lib/digest/context';
import {
  issueHighlights,
  orderVotes,
  orderBills,
  delegationSplit,
  voteOutcome,
} from '@/lib/digest/curate';
import { VoteMarginBar, DelegationBreakdown } from '@/components/digest/DigestVisuals';
import { ArticleSchema, BreadcrumbSchema } from '@/components/seo/JsonLd';
import type { DigestIssue, DigestVote } from '@/lib/digest/types';
import { SenateVoteFreshness } from '@/components/votes/SenateVoteFreshness';
import {
  getSenateVoteFreshness,
  type SenateVoteFreshness as VoteFreshness,
} from '@/features/representatives/services/senate-vote-freshness';

/** Only weeks at or after our newest stored Senate vote can be incomplete,
 *  so only they get the line. The notice belongs only on weeks the missing
 *  votes could fall in: after our newest vote, up to the Record issue that
 *  counted them. */
function freshnessForWeek(
  freshness: VoteFreshness | null,
  weekStart: string,
  weekEnd: string
): VoteFreshness | null {
  if (!freshness) return null;
  const { latestVoteDate, missing } = freshness;
  if (!latestVoteDate && !missing) return null;
  if (latestVoteDate && weekEnd.slice(0, 10) < latestVoteDate) return null;
  if (!missing) return freshness;
  const inWeek =
    weekEnd.slice(0, 10) > (missing.ourLatestDate ?? '') &&
    weekStart.slice(0, 10) <= missing.recordIssueDate;
  return inWeek ? freshness : { ...freshness, stale: false, missing: null };
}

export const revalidate = 3600;
// Base assembly only (votes/bills/filings) — AI meanings are read from cache,
// never generated here. 120s is headroom for a cold cache on a large-
// delegation state; warmed weeks return in ~1s.
export const maxDuration = 120;

// Empty generateStaticParams activates on-demand ISR — without it a
// dynamic-segment route renders per-request and `revalidate` is ignored.
export async function generateStaticParams(): Promise<Array<{ state: string; week: string }>> {
  return [];
}

interface PageProps {
  params: Promise<{ state: string; week: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { state, week } = await params;
  const range = parseWeekId(week);
  const label = range ? formatWeekRange(range) : week;
  const stateName = getStateName(state) ?? state.toUpperCase();
  const canonical = `https://civdotiq.org/digest/${state.toLowerCase()}/${week}`;
  return {
    // Root layout's title template appends "| CIV.IQ" — don't repeat the brand.
    title: `This week in Congress — ${label} | ${stateName} weekly digest`,
    description: `Roll-call votes with every ${stateName} position, bills that moved, and new FEC filings for ${label}. Public records with citations.`,
    alternates: { canonical },
  };
}

function currencyFmt(value: number | undefined): string | null {
  if (typeof value !== 'number') return null;
  return value.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  });
}

/** Result chip: solid for passage, outline for failure. */
function ResultChip({ vote }: { vote: DigestVote }) {
  const { result } = vote;
  const passed =
    vote.present === undefined && /pass|agree|adopt/i.test(result) && !/fail|reject/i.test(result);
  return (
    <span
      className={`whitespace-nowrap px-1.5 py-0.5 text-xs font-bold uppercase tracking-[0.05em] ${
        passed ? 'bg-black text-white' : 'border-2 border-gray-400 text-gray-600'
      }`}
    >
      {voteOutcome(vote)}
    </span>
  );
}

function VoteCard({ vote, stateName }: { vote: DigestVote; stateName: string }) {
  // "house-120-2": a week can hold votes of two Congresses.
  const congress = Number(vote.voteId.split('-')[1]);
  const questionCtx = voteQuestionContext(vote.question);
  const underlying = extractBillRefs(vote.bill?.title, congress, vote.bill?.billId);
  const split = delegationSplit(vote);
  return (
    <div className="border-2 border-gray-200 bg-white p-grid-2">
      <div className="flex flex-wrap items-center justify-between gap-x-grid-2 gap-y-1">
        <span className="text-xs font-bold uppercase tracking-[0.08em] text-gray-500">
          {vote.chamber} · {vote.date.slice(0, 10)}
        </span>
        <ResultChip vote={vote} />
      </div>
      <VoteMarginBar yeas={vote.yeas} nays={vote.nays} />
      {vote.meaning ? (
        <>
          <p className="mt-grid-2 text-[15px] font-medium leading-snug">{vote.meaning.decided}</p>
          <p className="mt-1 text-sm text-gray-600">
            <span className="font-mono text-xs font-bold">Y</span> = {vote.meaning.yeaMeant}{' '}
            <span className="ml-2 font-mono text-xs font-bold">N</span> = {vote.meaning.nayMeant}
          </p>
          <p className="mt-1 text-xs text-gray-400">
            <VoteLink voteId={vote.voteId} label={vote.question} /> · AI summary · as of{' '}
            {vote.meaning.generatedAt.slice(0, 10)} ·{' '}
            <Link href="/corrections" className="underline hover:text-[#3ea2d4]">
              report an error
            </Link>
          </p>
        </>
      ) : (
        <>
          <p className="mt-grid-2 text-[15px] font-medium leading-snug">
            <VoteLink voteId={vote.voteId} label={vote.question} />
          </p>
          {questionCtx && (
            <p className="mt-1 border-l-2 border-gray-200 pl-2 text-sm text-gray-600">
              {questionCtx.text}
            </p>
          )}
        </>
      )}
      {vote.bill && (
        <p className="mt-1 text-sm text-gray-600">
          <BillLink billId={vote.bill.billId} title={vote.bill.title ?? vote.bill.billId} />
        </p>
      )}
      {underlying.length > 0 && (
        <p className="mt-1 text-sm text-gray-600">
          Referenced measures:{' '}
          {underlying.map((ref, i) => (
            <span key={ref.billId}>
              {i > 0 && ', '}
              <BillLink billId={ref.billId} title={ref.label} />
            </span>
          ))}
        </p>
      )}
      {vote.delegationPositions.length > 0 && (
        <div className="mt-grid-2 border-t border-gray-100 pt-grid-1">
          <p className="text-sm font-semibold text-gray-700">
            {stateName}
            {split.note ? ` · ${split.note}` : ''}
          </p>
          <DelegationBreakdown members={vote.delegationPositions} />
        </div>
      )}
      {vote.sourceUrl && (
        <p className="mt-grid-1 text-xs text-gray-400">
          <a
            href={vote.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hover:text-[#3ea2d4]"
          >
            Official record
          </a>
        </p>
      )}
    </div>
  );
}

/** Procedural votes are subordinate — one dense row, no full card weight. */
function ProceduralRow({ vote, stateName }: { vote: DigestVote; stateName: string }) {
  const split = delegationSplit(vote);
  return (
    <div className="flex flex-wrap items-baseline gap-x-grid-2 gap-y-1 border-b border-gray-100 py-grid-1 last:border-b-0">
      <ResultChip vote={vote} />
      <span className="flex-1 text-sm text-gray-700">
        <VoteLink voteId={vote.voteId} label={vote.question} />
      </span>
      {split.note && (
        <span className="text-xs text-gray-500">
          {stateName} {split.note}
        </span>
      )}
    </div>
  );
}

export default async function DigestIssuePage({ params }: PageProps) {
  const { state, week } = await params;
  if (!isValidStateCode(state)) notFound();
  // Canonical URLs use a lowercase state code; 308 other casings.
  if (state !== state.toLowerCase()) permanentRedirect(`/digest/${state.toLowerCase()}/${week}`);

  const issue = await getDigestIssue(state, week);
  if (!issue) notFound();
  // A gap is shown for five minutes, not the page's full hour.
  if (issue.unavailable.length > 0 || issue.votesIncomplete || issue.filingsIncomplete) {
    await markDegradedRender();
  }
  // Latest record (newest fact in the issue) and Checked (when it was
  // assembled) for the Sources line; a dateModified only when a re-assembly
  // changed the content (issue-dates.ts). Never the render time.
  const issueDates = await recordIssueDates(issue);

  const range = parseWeekId(issue.weekId);
  const label = range ? formatWeekRange(range) : issue.weekId;
  // The newest of the week's Congresses whose Senate votes we know about.
  const freshness = await Promise.all(
    (range ? congressesInWeek(range) : []).map(c => getSenateVoteFreshness(c))
  );
  const senateVoteFreshness =
    freshness
      .map(f => freshnessForWeek(f, issue.weekStart, issue.weekEnd))
      .filter(f => f !== null)
      .at(-1) ?? null;
  const unavailable = (section: DigestIssue['unavailable'][number]) =>
    issue.unavailable.includes(section);
  const senateVotesMissing = Boolean(senateVoteFreshness?.missing);
  const { substantive, procedural } = orderVotes(issue.votes);
  const highlights = issueHighlights(issue.votes, issue.bills);
  // Group stage-ordered bills under their stage label so the "how far did
  // it get" ladder reads as sections instead of one flat list.
  const billGroups = orderBills(issue.bills).reduce<
    Array<{ label: string; bills: ReturnType<typeof orderBills> }>
  >((groups, bill) => {
    const label = bill.stage.label ?? 'Other action';
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.bills.push(bill);
    else groups.push({ label, bills: [bill] });
    return groups;
  }, []);
  const hasHighlights = Boolean(
    highlights.closestVote || highlights.mostBipartisanVote || highlights.furthestBill
  );

  const canonicalUrl = `https://civdotiq.org/digest/${issue.state.toLowerCase()}/${issue.weekId}`;
  // An issue covers Monday–Sunday; the Sunday end date is its publication date.
  const datePublished = (range ? range.end : new Date(issue.weekStart)).toISOString().slice(0, 10);

  return (
    <>
      <ArticleSchema
        headline={`This week in Congress — ${label} | ${issue.stateName} weekly digest`}
        description={`Roll-call votes with every ${issue.stateName} position, bills that moved, and new FEC filings for ${label}. Public records with citations.`}
        url={canonicalUrl}
        datePublished={datePublished}
        dateModified={issueModifiedOn(issueDates) ?? undefined}
        about={{ name: issue.stateName, type: 'AdministrativeArea' }}
      />
      <BreadcrumbSchema
        items={[
          { name: 'Home', url: 'https://civdotiq.org' },
          { name: 'Weekly digest', url: 'https://civdotiq.org/digest' },
          {
            name: issue.stateName,
            url: `https://civdotiq.org/digest/${issue.state.toLowerCase()}`,
          },
          { name: label, url: canonicalUrl },
        ]}
      />
      <div className="min-h-screen bg-gray-50">
        <div className="mx-auto max-w-[828px] px-grid-2 py-grid-3 md:px-grid-3">
          <nav className="mb-grid-3 text-sm text-gray-500">
            <Link href="/" className="hover:text-[#3ea2d4]">
              Home
            </Link>
            <span className="mx-2">&rsaquo;</span>
            <Link href="/digest" className="hover:text-[#3ea2d4]">
              Weekly digest
            </Link>
            <span className="mx-2">&rsaquo;</span>
            <Link href={`/digest/${issue.state.toLowerCase()}`} className="hover:text-[#3ea2d4]">
              {issue.stateName}
            </Link>
            <span className="mx-2">&rsaquo;</span>
            <span className="font-medium text-gray-900">{issue.weekId}</span>
          </nav>

          <header className="border-[3px] border-black bg-white p-grid-3">
            <div className="text-xs font-bold uppercase tracking-[0.08em]">
              This week in Congress
            </div>
            <h1 className="mt-grid-1 text-[28px] font-bold leading-[1.1] tracking-[0.02em]">
              {label}
            </h1>
            <p className="mt-grid-1 text-sm text-gray-600">
              {[
                unavailable('votes')
                  ? 'Votes: data unavailable'
                  : `${issue.votes.length} roll-call vote${issue.votes.length === 1 ? '' : 's'}`,
                unavailable('bills')
                  ? 'Bills: data unavailable'
                  : `${issue.bills.length} bill${issue.bills.length === 1 ? '' : 's'} listed`,
                unavailable('filings')
                  ? 'Filings: data unavailable'
                  : `${issue.filings.length} new ${issue.stateName} filing${issue.filings.length === 1 ? '' : 's'}`,
              ].join(' · ')}
            </p>
          </header>

          {/* At a glance */}
          {hasHighlights && (
            <div className="mt-grid-3 border-2 border-black bg-white">
              <div className="border-b-2 border-black px-grid-2 py-1 text-xs font-bold uppercase tracking-[0.08em]">
                At a glance
              </div>
              <ul className="divide-y divide-gray-100">
                {highlights.closestVote && (
                  <li className="p-grid-2 text-sm leading-snug">
                    <span className="font-semibold">
                      Closest vote ({highlights.closestVote.yeas}-{highlights.closestVote.nays})
                    </span>{' '}
                    — {highlights.closestVote.meaning?.decided ?? highlights.closestVote.question}{' '}
                    <VoteLink
                      voteId={highlights.closestVote.voteId}
                      label="Roll call"
                      className="text-xs"
                    />
                  </li>
                )}
                {highlights.mostBipartisanVote && (
                  <li className="p-grid-2 text-sm leading-snug">
                    <span className="font-semibold">
                      Broadest support ({highlights.mostBipartisanVote.yeas}-
                      {highlights.mostBipartisanVote.nays})
                    </span>{' '}
                    —{' '}
                    {highlights.mostBipartisanVote.meaning?.decided ??
                      highlights.mostBipartisanVote.question}{' '}
                    <VoteLink
                      voteId={highlights.mostBipartisanVote.voteId}
                      label="Roll call"
                      className="text-xs"
                    />
                  </li>
                )}
                {highlights.furthestBill && (
                  <li className="p-grid-2 text-sm leading-snug">
                    <span className="font-semibold">Furthest along</span> —{' '}
                    <BillLink
                      billId={highlights.furthestBill.billId}
                      title={`${highlights.furthestBill.type} ${highlights.furthestBill.number}: ${highlights.furthestBill.title}`}
                    />
                  </li>
                )}
              </ul>
            </div>
          )}

          {/* Votes */}
          <section className="mt-grid-4">
            <h2 className="text-xl font-bold tracking-[0.02em]">
              Roll-call votes, with every {issue.stateName} position
            </h2>
            <SenateVoteFreshness freshness={senateVoteFreshness} className="mt-grid-1" />
            {issue.votesIncomplete && (
              <p
                role="status"
                className="mt-grid-1 border-l-4 border-amber-600 bg-amber-50 p-3 text-sm text-gray-900"
              >
                Some {issue.votesIncomplete.join(' and ')} vote records for this week could not be
                loaded, so votes may be missing from this list.
              </p>
            )}
            {unavailable('votes') ? (
              <p className="mt-grid-2 border-2 border-gray-200 bg-white p-grid-3 text-sm text-gray-600">
                Data unavailable. The official vote records could not be loaded. This does not mean
                no votes were held.
              </p>
            ) : issue.votes.length === 0 ? (
              <p className="mt-grid-2 border-2 border-gray-200 bg-white p-grid-3 text-sm text-gray-600">
                {senateVotesMissing
                  ? 'No roll-call votes are shown for this week yet.'
                  : 'No roll-call votes were held this week. Congress was likely in recess or in committee work periods.'}
              </p>
            ) : (
              <div className="mt-grid-2 space-y-grid-2">
                {substantive.map(vote => (
                  <VoteCard key={vote.voteId} vote={vote} stateName={issue.stateName} />
                ))}
                {procedural.length > 0 && (
                  <div className="mt-grid-3 border-2 border-gray-200 bg-white p-grid-2">
                    <h3 className="text-xs font-bold uppercase tracking-[0.08em] text-gray-500">
                      Procedural votes ({procedural.length})
                    </h3>
                    <p className="mt-1 text-sm text-gray-600">
                      Votes that move the process along — setting debate terms, ending debate,
                      approving the record. Positions here often follow party strategy rather than
                      the underlying issue.
                    </p>
                    <div className="mt-grid-1">
                      {procedural.map(vote => (
                        <ProceduralRow key={vote.voteId} vote={vote} stateName={issue.stateName} />
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Bills */}
          <section className="mt-grid-4">
            <h2 className="text-xl font-bold tracking-[0.02em]">Bills that moved</h2>
            {!unavailable('bills') && issue.bills.length > 0 && (
              <p className="mt-1 text-sm text-gray-600">
                Up to 15 bills whose latest action was this week, furthest along first. This is not
                a full count.
              </p>
            )}
            {unavailable('bills') ? (
              <p className="mt-grid-2 border-2 border-gray-200 bg-white p-grid-3 text-sm text-gray-600">
                Bill data is unavailable for this week — the upstream source could not be reached.
              </p>
            ) : issue.bills.length === 0 ? (
              <p className="mt-grid-2 border-2 border-gray-200 bg-white p-grid-3 text-sm text-gray-600">
                No bill has its latest recorded action in this week.
              </p>
            ) : (
              <div className="mt-grid-2 space-y-grid-3">
                {billGroups.map(group => (
                  <div key={group.label}>
                    <h3 className="text-xs font-bold uppercase tracking-[0.08em] text-gray-500">
                      {group.label}
                    </h3>
                    <div className="mt-1 border-2 border-gray-200 bg-white">
                      <ul>
                        {group.bills.map(bill => {
                          const actionCtx = billActionContext(bill.latestActionText);
                          return (
                            <li
                              key={bill.billId}
                              className="border-b border-gray-100 p-grid-2 last:border-b-0"
                            >
                              <p className="text-[15px] font-medium leading-snug">
                                <BillLink
                                  billId={bill.billId}
                                  title={`${bill.type} ${bill.number}: ${bill.title}`}
                                />
                              </p>
                              {bill.aiSummary && (
                                <p className="mt-1 border-l-2 border-gray-200 pl-2 text-sm text-gray-700">
                                  {bill.aiSummary.whatItDoes}
                                  <span className="block text-xs text-gray-400">
                                    {bill.aiSummary.source === 'ai-generated'
                                      ? 'AI summary'
                                      : 'Congressional summary'}{' '}
                                    · as of {bill.aiSummary.lastUpdated.slice(0, 10)} ·{' '}
                                    <Link
                                      href="/corrections"
                                      className="hover:text-[#3ea2d4] underline"
                                    >
                                      report an error
                                    </Link>
                                  </span>
                                </p>
                              )}
                              <p className="mt-1 text-sm text-gray-600">
                                {bill.latestActionDate}: {bill.latestActionText}
                              </p>
                              {actionCtx && (
                                <p className="mt-0.5 border-l-2 border-gray-200 pl-2 text-sm text-gray-500">
                                  {actionCtx}
                                </p>
                              )}
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Filings */}
          <section className="mt-grid-4">
            <h2 className="text-xl font-bold tracking-[0.02em]">
              New money filings — {issue.stateName} delegation
            </h2>
            {issue.filingsIncomplete && (
              <p
                role="status"
                className="mt-grid-1 border-l-4 border-amber-600 bg-amber-50 p-3 text-sm text-gray-900"
              >
                FEC records could not be loaded for every member, so filings may be missing from
                this list.
              </p>
            )}
            {unavailable('filings') ? (
              <p className="mt-grid-2 border-2 border-gray-200 bg-white p-grid-3 text-sm text-gray-600">
                FEC filing data is unavailable for this week — the upstream source could not be
                reached.
              </p>
            ) : issue.filings.length === 0 ? (
              <p className="mt-grid-2 border-2 border-gray-200 bg-white p-grid-3 text-sm text-gray-600">
                No new FEC filings were received from {issue.stateName} delegation committees this
                week.
              </p>
            ) : (
              <div className="mt-grid-2 border-2 border-gray-200 bg-white">
                <ul>
                  {issue.filings.map(filing => {
                    const receipts = currencyFmt(filing.totalReceipts);
                    const formCtx = fecFormContext(filing.formType);
                    return (
                      <li
                        key={`${filing.fileNumber}-${filing.bioguideId}`}
                        className="border-b border-gray-100 p-grid-2 last:border-b-0"
                      >
                        <p className="text-[15px] font-medium">
                          <RepLink bioguideId={filing.bioguideId} name={filing.memberName} />
                          <span className={`ml-1 text-xs ${getPartyTextClass(filing.party)}`}>
                            ({filing.party.charAt(0)})
                          </span>
                          <span className="ml-2 text-sm font-normal text-gray-600">
                            {filing.reportType ?? filing.formType ?? 'Filing'}
                          </span>
                        </p>
                        {formCtx && (
                          <p className="mt-1 border-l-2 border-gray-200 pl-2 text-sm text-gray-600">
                            {formCtx}
                          </p>
                        )}
                        <p className="mt-1 text-sm text-gray-600">
                          Received {filing.receiptDate.slice(0, 10)}
                          {filing.committeeName ? ` · ${filing.committeeName}` : ''}
                          {receipts ? ` · ${receipts} receipts` : ''}
                          {' · '}
                          <Link
                            href={`/finance/filings/${filing.fileNumber}`}
                            className="text-[#3ea2d4] underline hover:no-underline"
                          >
                            filing detail
                          </Link>
                          {' · '}
                          <a
                            href={filing.fecUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-[#3ea2d4] underline hover:no-underline"
                          >
                            FEC record
                          </a>
                        </p>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </section>

          {/* Sources, with the issue's Latest record and Checked dates */}
          <footer className="mt-grid-4 border-t-2 border-gray-200 pt-grid-2 text-xs text-gray-500">
            <p>
              Sources: Congress.gov, U.S. Senate roll-call records, House Clerk, Federal Election
              Commission.
              {profileDatesLine(issueDates) ? ` ${profileDatesLine(issueDates)}.` : ''} Something
              look wrong?{' '}
              <Link href="/corrections" className="text-[#3ea2d4] underline hover:no-underline">
                Report an error
              </Link>
              .
            </p>
          </footer>
        </div>
      </div>
    </>
  );
}
