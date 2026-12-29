/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 *
 * Legacy vote-detail body — preserves the pre-redesign UI verbatim so the
 * default `/vote/[voteId]` route renders unchanged. The route shell selects
 * between this and the redesigned RollCallDetail via the `?v=new` flag.
 */

import React from 'react';
import Link from 'next/link';
import {
  Calendar,
  FileText,
  Users,
  CheckCircle,
  XCircle,
  Clock,
  User,
  ExternalLink,
} from 'lucide-react';
import logger from '@/lib/logging/simple-logger';
import { findBioguideId } from '@/lib/data/senate-member-mappings';
import { Breadcrumb, SimpleBreadcrumb } from '@/components/shared/ui/Breadcrumb';
import { LegislativeEventSchema, BreadcrumbSchema } from '@/components/seo/JsonLd';
import { VoteFooter } from '@/components/seo/VoteFooter';
import { DataProvenance } from '@/shared/components/ui/DataProvenance';
import { votePageSources } from '@/lib/provenance/page-sources';
import { ShareButton } from '@/components/shared/social/ShareButton';
import type { MemberVote, UnifiedVoteDetail } from '@/lib/services/vote.service';
import { candidateTotalsText, type CandidateTotal } from '@/lib/votes/vote-by-name';
import { getPartyTextClass } from '@/lib/party-colors';
import {
  isBioguideId,
  nominationUrlForVote,
  officialVoteRecordUrl,
  voteMeasureBillHref,
} from '@/lib/votes/vote-links';
import { explainVoteOutcome, requiredMajorityLabel } from '@/lib/votes/vote-wording';
import { SenateVoteFreshness } from '@/components/votes/SenateVoteFreshness';
import type { SenateVoteFreshness as VoteFreshness } from '@/features/representatives/services/senate-vote-freshness';

/**
 * "HR 1234", but "PN12-1" rather than "PN PN12-1": Senate roll calls carry a
 * document_name that already starts with its document_type.
 */
export function documentLabel(type: string | undefined, number: string): string {
  const squash = (s: string) => s.replace(/[\s.]/g, '').toUpperCase();
  if (!type || squash(number).startsWith(squash(type))) return number;
  return `${type} ${number}`;
}

interface LegacyVoteDetailPageProps {
  voteId: string;
  voteDetail: UnifiedVoteDetail | null;
  fromBioguideId?: string;
  fromRepName?: string;
  /** Senate votes: "Vote held · Checked" (one past vote is never incomplete, so no notice). */
  senateVoteFreshness?: VoteFreshness | null;
}

const PARTY_LABELS = { D: 'Democrats', R: 'Republicans', I: 'Independents' } as const;

/** Totals per candidate and party, for a vote cast by name (electing the Speaker). */
function CandidateResults({
  candidates,
  voteDetail,
}: {
  candidates: CandidateTotal[];
  voteDetail: UnifiedVoteDetail;
}) {
  const { members, present, absent, totalVotes } = voteDetail;
  const rows: Array<{ label: string; votes: number; says: (m: MemberVote) => boolean }> = [
    ...candidates.map(c => ({
      label: c.name,
      votes: c.votes,
      says: (m: MemberVote) => m.votedFor === c.name,
    })),
    { label: 'Present', votes: present, says: m => m.position === 'Present' },
    { label: 'Not voting', votes: absent, says: m => m.position === 'Not Voting' },
  ];
  const parties = (['D', 'R', 'I'] as const).filter(p => members.some(m => m.party === p));

  return (
    <div className="aicher-card mb-6 p-4 sm:p-6">
      <h2 className="aicher-heading text-xl text-gray-900 mb-4">Votes by candidate</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm tabular-nums">
          <thead>
            <tr className="border-b-2 border-gray-900 text-gray-600">
              <th scope="col" className="py-2 pr-3 last:pr-0 font-medium">
                Candidate
              </th>
              <th scope="col" className="py-2 pr-3 last:pr-0 text-right font-medium">
                Votes
              </th>
              <th
                scope="col"
                className="hidden sm:table-cell py-2 pr-3 last:pr-0 text-right font-medium"
              >
                Share
              </th>
              {parties.map(p => (
                <th
                  key={p}
                  scope="col"
                  className={`py-2 pr-3 last:pr-0 text-right font-medium ${getPartyTextClass(p)}`}
                >
                  {PARTY_LABELS[p]}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.label} className="border-b border-gray-200">
                <th scope="row" className="py-2 pr-3 last:pr-0 font-semibold text-gray-900">
                  {row.label}
                </th>
                <td className="py-2 pr-3 last:pr-0 text-right text-lg font-bold text-gray-900">
                  {row.votes}
                </td>
                <td className="hidden sm:table-cell py-2 pr-3 last:pr-0 text-right text-gray-600">
                  {totalVotes > 0 ? `${((row.votes / totalVotes) * 100).toFixed(1)}%` : '—'}
                </td>
                {parties.map(p => (
                  <td key={p} className="py-2 pr-3 last:pr-0 text-right text-gray-700">
                    {members.filter(m => m.party === p && row.says(m)).length}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function LegacyVoteDetailPage({
  voteId,
  voteDetail,
  fromBioguideId,
  fromRepName,
  senateVoteFreshness,
}: LegacyVoteDetailPageProps) {
  if (!voteDetail) {
    return (
      <div className="min-h-screen aicher-background py-8">
        <div className="max-w-4xl mx-auto px-4">
          {fromBioguideId && fromRepName ? (
            <Breadcrumb
              currentPage="Vote unavailable"
              fromBioguideId={fromBioguideId}
              fromRepName={fromRepName}
            />
          ) : (
            <SimpleBreadcrumb />
          )}

          <div className="aicher-card p-4 sm:p-8 text-center">
            <h1 className="aicher-heading text-2xl text-gray-900 mb-4">Vote unavailable</h1>
            <p className="text-gray-600 mb-6">
              The official record for this vote (ID: {voteId}) couldn&apos;t be loaded right now.
              Try again in a few minutes.
            </p>
            <Link
              href="/"
              className="inline-flex items-center gap-2 bg-civiq-blue text-white px-4 py-2 hover:bg-civiq-blue transition-colors"
            >
              Return Home
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const officialRecordUrl = officialVoteRecordUrl(voteDetail.metadata?.xmlUrl);
  const billHref = voteDetail.bill
    ? voteMeasureBillHref(
        voteDetail.congress,
        voteDetail.chamber,
        voteDetail.bill.type,
        voteDetail.bill.number
      )
    : null;
  const nominationUrl = voteDetail.bill
    ? nominationUrlForVote(voteDetail.congress, voteDetail.bill.type, voteDetail.bill.number)
    : null;

  const { candidates } = voteDetail;
  const votesByPosition: Record<string, UnifiedVoteDetail['members']> = {
    ...Object.fromEntries(
      (candidates ?? []).map(c => [
        `For ${c.name}`,
        voteDetail.members.filter(member => member.votedFor === c.name),
      ])
    ),
    Yea: voteDetail.members.filter(member => member.position === 'Yea'),
    Nay: voteDetail.members.filter(member => member.position === 'Nay'),
    Present: voteDetail.members.filter(member => member.position === 'Present'),
    'Not Voting': voteDetail.members.filter(member => member.position === 'Not Voting'),
  };

  const votesByParty = {
    D: voteDetail.members.filter(member => member.party === 'D'),
    R: voteDetail.members.filter(member => member.party === 'R'),
    I: voteDetail.members.filter(member => member.party === 'I'),
  };

  const partyBreakdown = {
    D: {
      yea: votesByParty.D.filter(m => m.position === 'Yea').length,
      nay: votesByParty.D.filter(m => m.position === 'Nay').length,
      present: votesByParty.D.filter(m => m.position === 'Present').length,
      absent: votesByParty.D.filter(m => m.position === 'Not Voting').length,
    },
    R: {
      yea: votesByParty.R.filter(m => m.position === 'Yea').length,
      nay: votesByParty.R.filter(m => m.position === 'Nay').length,
      present: votesByParty.R.filter(m => m.position === 'Present').length,
      absent: votesByParty.R.filter(m => m.position === 'Not Voting').length,
    },
    I: {
      yea: votesByParty.I.filter(m => m.position === 'Yea').length,
      nay: votesByParty.I.filter(m => m.position === 'Nay').length,
      present: votesByParty.I.filter(m => m.position === 'Present').length,
      absent: votesByParty.I.filter(m => m.position === 'Not Voting').length,
    },
  };

  return (
    <div className="min-h-screen aicher-background density-detailed py-8">
      <LegislativeEventSchema
        name={`${voteDetail.chamber} Roll Call #${voteDetail.rollNumber}: ${voteDetail.title}`}
        description={`${voteDetail.question} — Result: ${voteDetail.result}. ${candidates ? candidateTotalsText(candidates) : `Yeas: ${voteDetail.yeas}, Nays: ${voteDetail.nays}`}.`}
        startDate={voteDetail.date}
        url={`https://civdotiq.org/vote/${voteId}`}
        organizer={
          voteDetail.chamber === 'Senate'
            ? 'United States Senate'
            : 'United States House of Representatives'
        }
      />
      <BreadcrumbSchema
        items={[
          { name: 'Home', url: 'https://civdotiq.org' },
          { name: 'Votes', url: 'https://civdotiq.org/legislation' },
          {
            name: `Roll Call #${voteDetail.rollNumber}`,
            url: `https://civdotiq.org/vote/${voteId}`,
          },
        ]}
      />

      <div className="max-w-6xl mx-auto px-4">
        {fromBioguideId && fromRepName ? (
          <Breadcrumb
            currentPage={voteDetail.title}
            fromBioguideId={fromBioguideId}
            fromRepName={fromRepName}
          />
        ) : (
          <SimpleBreadcrumb />
        )}

        <div className="aicher-card mb-6 p-4 sm:p-6">
          <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 mb-4">
            <div>
              <h1 className="aicher-heading text-2xl sm:text-3xl text-gray-900 mb-2">
                {voteDetail.title}
                {voteDetail.bill?.number &&
                  `: ${documentLabel(voteDetail.bill.type, voteDetail.bill.number)}`}
              </h1>
              {voteDetail.bill?.title &&
                voteDetail.bill.title !==
                  documentLabel(voteDetail.bill.type, voteDetail.bill.number) && (
                  <p className="text-lg text-civiq-blue font-medium mb-2">
                    {voteDetail.bill.title}
                  </p>
                )}
              <p className="text-gray-600">
                {voteDetail.chamber} Roll Call #{voteDetail.rollNumber} • {voteDetail.congress}th
                Congress
              </p>
            </div>
            {voteDetail.amendment?.number && (
              <a
                href={`https://www.congress.gov/amendment/${voteDetail.congress}th-congress/senate-amendment/${voteDetail.amendment.number.replace(/\D/g, '')}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-sm text-civiq-blue hover:underline self-start"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                View on Congress.gov
              </a>
            )}
            <div className="sm:text-right">
              <div
                className={`text-2xl font-bold ${
                  voteDetail.result.toLowerCase().includes('passed') ||
                  voteDetail.result.toLowerCase().includes('agreed') ||
                  candidates?.some(c => c.name === voteDetail.result)
                    ? 'text-civiq-blue'
                    : 'text-amber-600'
                }`}
              >
                {voteDetail.result}
              </div>
              <div className="text-sm text-gray-500">Roll Call #{voteDetail.rollNumber}</div>
              <ShareButton
                url={`/vote/${voteId}`}
                title={`${voteDetail.chamber} Roll Call #${voteDetail.rollNumber}: ${voteDetail.title}`}
                className="mt-3"
              />
            </div>
          </div>

          {voteDetail.documentText && !voteDetail.amendment?.purpose && (
            <div className="bg-gray-50 border-2 border-black p-4 mb-4">
              <h3 className="font-semibold text-gray-900 mb-2 flex items-center gap-2">
                <FileText className="h-4 w-4" />
                About This Measure
              </h3>
              <p className="text-gray-800 leading-relaxed">{voteDetail.documentText}</p>
            </div>
          )}

          {voteDetail.amendment?.purpose && (
            <div className="bg-gray-50 border-2 border-black p-4 mb-4">
              <h3 className="font-semibold text-gray-900 mb-2 flex items-center gap-2">
                <FileText className="h-4 w-4" />
                What This Amendment Does
              </h3>
              <p className="text-gray-800 leading-relaxed">{voteDetail.amendment.purpose}</p>
              {voteDetail.documentText &&
                voteDetail.documentText !== voteDetail.amendment.purpose && (
                  <p className="text-sm text-gray-600 mt-2 leading-relaxed">
                    {voteDetail.documentText}
                  </p>
                )}
              {voteDetail.amendment.number && (
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <a
                    href={`https://www.congress.gov/amendment/${voteDetail.congress}th-congress/senate-amendment/${voteDetail.amendment.number.replace(/\D/g, '')}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 bg-civiq-blue text-white px-3 py-1.5 text-sm font-medium hover:bg-civiq-blue/90 transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Read Full Amendment Text
                  </a>
                  {voteDetail.bill?.number && (
                    <span className="text-sm text-gray-500">
                      Amends {documentLabel(voteDetail.bill.type, voteDetail.bill.number)}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="bg-civiq-blue/10 border-l-4 border-civiq-blue p-4 mb-4">
            <h3 className="font-semibold text-civiq-blue mb-2">What This Vote Means</h3>
            <p className="text-sm text-civiq-blue">{explainVoteOutcome(voteDetail)}</p>
            {voteDetail.requiredMajority && (
              <p className="text-xs text-civiq-blue mt-2">
                <strong>Required to pass:</strong>{' '}
                {requiredMajorityLabel(voteDetail.requiredMajority, voteDetail.chamber)}
              </p>
            )}
            {officialRecordUrl && (
              <div className="mt-3 pt-3 border-t border-civiq-blue">
                <a
                  href={officialRecordUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs text-civiq-blue hover:text-civiq-blue hover:underline transition-colors"
                >
                  <ExternalLink className="h-3 w-3" />
                  View official vote record on{' '}
                  {voteDetail.chamber === 'House' ? 'House.gov' : 'Senate.gov'}
                </a>
              </div>
            )}
          </div>

          {voteDetail.bill && voteDetail.bill.number && (
            <div className="bg-gray-50 border-l-4 border-gray-400 p-4">
              <h3 className="font-semibold text-gray-900 mb-2 flex items-center gap-2">
                <FileText className="h-4 w-4" />
                About {voteDetail.bill.number}
              </h3>
              {voteDetail.bill.title && (
                <p className="text-sm text-gray-700 mb-3">{voteDetail.bill.title}</p>
              )}
              {voteDetail.bill.summary && (
                <div className="bg-white border border-gray-200 p-3 mb-3">
                  <p className="text-xs font-medium text-gray-500 mb-1">Congressional Summary</p>
                  <p className="text-sm text-gray-700 leading-relaxed">{voteDetail.bill.summary}</p>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-3">
                {billHref && (
                  <Link
                    href={billHref}
                    className="inline-flex items-center gap-2 bg-civiq-blue text-white px-4 py-2 hover:bg-civiq-blue/90 transition-colors text-sm font-medium"
                  >
                    <FileText className="h-4 w-4" />
                    View Full Bill Details →
                  </Link>
                )}
                {nominationUrl && (
                  <a
                    href={nominationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border-2 border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:border-civiq-blue hover:text-civiq-blue transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Nomination on Congress.gov
                  </a>
                )}
                {voteDetail.bill.url && (
                  <a
                    href={voteDetail.bill.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 border-2 border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:border-civiq-blue hover:text-civiq-blue transition-colors"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Congress.gov
                  </a>
                )}
              </div>
              {billHref && (
                <p className="text-xs text-gray-500 mt-2">
                  See sponsors, cosponsors, summary, and legislative timeline
                </p>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-4 border-t">
            <div className="flex items-center gap-2">
              <Calendar className="h-4 w-4 text-gray-400" />
              <span className="text-sm text-gray-600">
                {new Date(voteDetail.date).toLocaleDateString('en-US', {
                  year: 'numeric',
                  month: 'long',
                  day: 'numeric',
                  timeZone: 'UTC',
                })}
                {voteDetail.time && ` at ${voteDetail.time}`}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Users className="h-4 w-4 text-gray-400" />
              <span className="text-sm text-gray-600">
                {voteDetail.congress}th Congress, Session {voteDetail.session}
              </span>
            </div>
            {voteDetail.bill && (
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-gray-400" />
                <span className="text-sm text-gray-600">
                  {voteDetail.bill.number} - {voteDetail.bill.type}
                </span>
              </div>
            )}
          </div>
          {voteDetail.chamber === 'Senate' && (
            <SenateVoteFreshness
              freshness={senateVoteFreshness}
              voteDate={voteDetail.date}
              className="mt-3"
            />
          )}
        </div>

        {candidates ? (
          <CandidateResults candidates={candidates} voteDetail={voteDetail} />
        ) : (
          <>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
              <div className="aicher-card p-4 sm:p-6 text-center">
                <div className="text-3xl font-bold text-civiq-green">{voteDetail.yeas}</div>
                <div className="text-sm text-gray-500">Yea</div>
                <div className="text-xs text-gray-400 mt-1">
                  {((voteDetail.yeas / voteDetail.totalVotes) * 100).toFixed(1)}%
                </div>
              </div>
              <div className="aicher-card p-4 sm:p-6 text-center">
                <div className="text-3xl font-bold text-civiq-red">{voteDetail.nays}</div>
                <div className="text-sm text-gray-500">Nay</div>
                <div className="text-xs text-gray-400 mt-1">
                  {((voteDetail.nays / voteDetail.totalVotes) * 100).toFixed(1)}%
                </div>
              </div>
              <div className="aicher-card p-4 sm:p-6 text-center">
                <div className="text-3xl font-bold text-gray-600">{voteDetail.present}</div>
                <div className="text-sm text-gray-500">Present</div>
                <div className="text-xs text-gray-400 mt-1">
                  {((voteDetail.present / voteDetail.totalVotes) * 100).toFixed(1)}%
                </div>
              </div>
              <div className="aicher-card p-4 sm:p-6 text-center">
                <div className="text-3xl font-bold text-gray-600">{voteDetail.absent}</div>
                <div className="text-sm text-gray-500">Not Voting</div>
                <div className="text-xs text-gray-400 mt-1">
                  {((voteDetail.absent / voteDetail.totalVotes) * 100).toFixed(1)}%
                </div>
              </div>
            </div>

            <div className="aicher-card mb-6 p-4 sm:p-6">
              <h2 className="aicher-heading text-xl text-gray-900 mb-4">Vote by Party</h2>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div className="text-center">
                  <h3 className="font-semibold text-civiq-blue mb-2">
                    Democrats ({votesByParty.D.length})
                  </h3>
                  <div className="space-y-1 text-sm">
                    <div>Yea: {partyBreakdown.D.yea}</div>
                    <div>Nay: {partyBreakdown.D.nay}</div>
                    {partyBreakdown.D.present > 0 && <div>Present: {partyBreakdown.D.present}</div>}
                    {partyBreakdown.D.absent > 0 && (
                      <div>Not Voting: {partyBreakdown.D.absent}</div>
                    )}
                  </div>
                </div>
                <div className="text-center">
                  <h3 className="font-semibold text-civiq-red mb-2">
                    Republicans ({votesByParty.R.length})
                  </h3>
                  <div className="space-y-1 text-sm">
                    <div>Yea: {partyBreakdown.R.yea}</div>
                    <div>Nay: {partyBreakdown.R.nay}</div>
                    {partyBreakdown.R.present > 0 && <div>Present: {partyBreakdown.R.present}</div>}
                    {partyBreakdown.R.absent > 0 && (
                      <div>Not Voting: {partyBreakdown.R.absent}</div>
                    )}
                  </div>
                </div>
                <div className="text-center">
                  <h3 className="font-semibold text-civiq-green mb-2">
                    Independents ({votesByParty.I.length})
                  </h3>
                  <div className="space-y-1 text-sm">
                    <div>Yea: {partyBreakdown.I.yea}</div>
                    <div>Nay: {partyBreakdown.I.nay}</div>
                    {partyBreakdown.I.present > 0 && <div>Present: {partyBreakdown.I.present}</div>}
                    {partyBreakdown.I.absent > 0 && (
                      <div>Not Voting: {partyBreakdown.I.absent}</div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {voteDetail.members.length === 0 && (
          <div className="bg-amber-50 border-l-4 border-amber-400 p-4 mb-6">
            <div className="flex items-start">
              <div className="flex-shrink-0">
                <svg
                  className="h-5 w-5 text-amber-400 mt-0.5"
                  fill="currentColor"
                  viewBox="0 0 20 20"
                >
                  <path
                    fillRule="evenodd"
                    d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
                    clipRule="evenodd"
                  />
                </svg>
              </div>
              <div className="ml-3">
                <h3 className="text-sm font-medium text-amber-800">
                  Individual Member Votes Loading
                </h3>
                <div className="mt-2 text-sm text-amber-700">
                  {voteDetail.metadata?.source?.includes('house') || voteId.startsWith('house-') ? (
                    <div>
                      <p className="mb-2">
                        <strong>House Roll Call:</strong> Individual member positions are being
                        processed from official XML data.
                      </p>
                      <p>
                        The vote totals shown above reflect the final counts. Individual
                        representative positions will be displayed once the XML parsing is complete.
                        This process may take a few moments for House votes with 435 members.
                      </p>
                    </div>
                  ) : (
                    <div>
                      <p className="mb-2">
                        <strong>Senate Roll Call:</strong> Individual senator positions are being
                        loaded from official sources.
                      </p>
                      <p>
                        The vote totals are accurate. Senator-by-senator breakdowns will appear
                        shortly as the data is processed from the Senate XML feed.
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {Object.entries(votesByPosition).map(([position, senators]) => {
            if (senators.length === 0) return null;

            const positionColors: Record<string, string> = {
              Yea: 'bg-civiq-green/10 border-civiq-green',
              Nay: 'bg-civiq-red/10 border-civiq-red',
              Present: 'bg-gray-100 border-gray-300',
              'Not Voting': 'bg-white border-gray-200',
            };

            const iconColors: Record<string, string> = {
              Yea: 'text-civiq-green',
              Nay: 'text-civiq-red',
              Present: 'text-gray-600',
              'Not Voting': 'text-gray-600',
            };

            return (
              <div
                key={position}
                className={`aicher-card p-6 ${positionColors[position] ?? 'bg-white border-gray-300'}`}
              >
                <h3 className="aicher-heading text-lg text-gray-900 mb-4 flex items-center gap-2">
                  {position === 'Yea' && (
                    <CheckCircle className={`h-5 w-5 ${iconColors[position]}`} />
                  )}
                  {position === 'Nay' && <XCircle className={`h-5 w-5 ${iconColors[position]}`} />}
                  {position === 'Present' && (
                    <Clock className={`h-5 w-5 ${iconColors[position]}`} />
                  )}
                  {position === 'Not Voting' && (
                    <User className={`h-5 w-5 ${iconColors[position]}`} />
                  )}
                  {position} ({senators.length})
                </h3>
                <div className="grid grid-cols-1 gap-2">
                  {senators.map(senator => (
                    <div
                      key={senator.id}
                      className="flex items-center justify-between py-2 px-3 bg-white border"
                    >
                      <div>
                        <div className="font-medium text-gray-900">
                          {(() => {
                            const bioguideId = findBioguideId({
                              firstName: senator.firstName,
                              lastName: senator.lastName,
                              fullName: senator.fullName,
                              state: senator.state,
                              bioguideId: isBioguideId(senator.bioguideId)
                                ? senator.bioguideId
                                : undefined,
                            });
                            const displayName =
                              `${senator.firstName} ${senator.lastName}`.trim() || senator.fullName;

                            if (!isBioguideId(bioguideId)) {
                              logger.warn('No bioguide ID found for senator', {
                                firstName: senator.firstName,
                                lastName: senator.lastName,
                                state: senator.state,
                                fullName: senator.fullName,
                                memberId: senator.id,
                              });
                            }

                            return isBioguideId(bioguideId) ? (
                              <Link
                                href={`/representative/${bioguideId}`}
                                className="text-civiq-blue hover:text-civiq-blue hover:underline transition-colors"
                                title={`View ${displayName}'s profile`}
                              >
                                {displayName}
                              </Link>
                            ) : (
                              <span>{displayName}</span>
                            );
                          })()}
                        </div>
                        <div className="text-sm text-gray-500">{senator.state}</div>
                      </div>
                      <div
                        className={`text-sm font-medium ${
                          senator.party === 'D'
                            ? 'text-party-dem'
                            : senator.party === 'R'
                              ? 'text-civiq-red'
                              : 'text-party-ind'
                        }`}
                      >
                        {senator.party === 'D'
                          ? 'Democrat'
                          : senator.party === 'R'
                            ? 'Republican'
                            : 'Independent'}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        <DataProvenance variant="block" className="mt-8" sources={votePageSources(voteDetail)} />

        <VoteFooter
          chamber={voteDetail.chamber}
          congress={voteDetail.congress}
          rollNumber={voteDetail.rollNumber}
          result={voteDetail.result}
          date={voteDetail.date}
          bill={
            voteDetail.bill
              ? {
                  number: voteDetail.bill.number,
                  type: voteDetail.bill.type,
                  title: voteDetail.bill.title,
                }
              : undefined
          }
          notableVoters={(() => {
            const crossovers: Array<{
              name: string;
              bioguideId: string;
              party: string;
              note: string;
            }> = [];
            const dMajority = partyBreakdown.D.yea > partyBreakdown.D.nay ? 'Yea' : 'Nay';
            const rMajority = partyBreakdown.R.yea > partyBreakdown.R.nay ? 'Yea' : 'Nay';

            for (const member of voteDetail.members) {
              if (crossovers.length >= 5) break;
              // Only yes and no have a party majority here; a vote by name does not.
              if (member.position !== 'Yea' && member.position !== 'Nay') continue;

              const bioguideId = findBioguideId({
                firstName: member.firstName,
                lastName: member.lastName,
                fullName: member.fullName,
                state: member.state,
                bioguideId: member.bioguideId,
              });
              if (!isBioguideId(bioguideId)) continue;

              const partyMajority =
                member.party === 'D' ? dMajority : member.party === 'R' ? rMajority : null;
              if (partyMajority && member.position !== partyMajority) {
                crossovers.push({
                  name: `${member.firstName} ${member.lastName}`,
                  bioguideId,
                  party: member.party,
                  note: `Voted ${member.position} against party`,
                });
              }
            }
            return crossovers;
          })()}
        />
      </div>
    </div>
  );
}
