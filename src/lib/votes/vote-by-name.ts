/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Votes cast by name. To elect the Speaker, each House member says a
 * candidate's name instead of yes or no. Such a vote is neither a yea, a nay
 * nor a missed vote, so it has its own position plus the name that was said.
 */

export type VotePosition = 'Yea' | 'Nay' | 'Present' | 'Not Voting' | 'By name';

export interface CandidateTotal {
  /** As the official record prints it, e.g. "Johnson (LA)". */
  name: string;
  votes: number;
}

interface VoteCast {
  position: VotePosition;
  /** Set only with position "By name". */
  votedFor?: string;
}

export function isVoteByName(question: string | undefined): boolean {
  return /\belection of (the )?speaker\b/i.test(question ?? '');
}

/** Read the word or name the House record gives for one member. */
export function readHouseVoteCast(raw: string, byName: boolean): VoteCast {
  const text = raw.trim();
  const word = text.toLowerCase();
  if (word === 'yea' || word === 'aye' || word === 'yes') return { position: 'Yea' };
  if (word === 'nay' || word === 'no') return { position: 'Nay' };
  if (word === 'present') return { position: 'Present' };
  if (byName && text && word !== 'not voting') return { position: 'By name', votedFor: text };
  return { position: 'Not Voting' };
}

/** Votes per candidate, most first. Empty when nobody voted by name. */
export function countCandidates(casts: ReadonlyArray<{ votedFor?: string }>): CandidateTotal[] {
  const counts = new Map<string, number>();
  for (const { votedFor } of casts) {
    if (votedFor) counts.set(votedFor, (counts.get(votedFor) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, votes]) => ({ name, votes }))
    .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name));
}

/** Congress.gov's totals for such a vote, most first, without its "Present" and "Not Voting" rows. */
export function officialCandidates(
  totals: ReadonlyArray<{ candidate?: string; total?: number }> | undefined
): CandidateTotal[] {
  return (totals ?? [])
    .map(t => ({ name: t.candidate ?? '', votes: t.total ?? 0 }))
    .filter(c => c.name && c.votes > 0 && !/^(present|not voting)$/i.test(c.name))
    .sort((a, b) => b.votes - a.votes);
}

export const NO_SPEAKER_ELECTED = 'No Speaker elected';

/**
 * The official result names whoever got the most votes, even on a ballot that
 * elected nobody (January 3, 2023, roll call 2: "Jeffries", with 212 of 434).
 * The Speaker needs more than half of the votes cast by name.
 */
export function namedVoteResult(
  official: string,
  candidates: readonly CandidateTotal[] | undefined
): string {
  if (!candidates?.length) return official;
  const cast = candidates.reduce((sum, c) => sum + c.votes, 0);
  return candidates.some(c => c.votes * 2 > cast) ? official : NO_SPEAKER_ELECTED;
}

/** "Johnson (LA) 218, Jeffries 215, Emmer 1" */
export function candidateTotalsText(candidates: readonly CandidateTotal[]): string {
  return candidates.map(c => `${c.name} ${c.votes}`).join(', ');
}

/** For a badge or table cell: "Yea", or "For Johnson (LA)". */
export function votePositionLabel(vote: { position: string; votedFor?: string }): string {
  return vote.votedFor ? `For ${vote.votedFor}` : vote.position;
}

/** After "voted": "Yea on H.R. 1", or "for Johnson (LA) in the Election of the Speaker". */
export function votedPhrase(vote: { position: string; votedFor?: string }, on: string): string {
  return vote.votedFor ? `for ${vote.votedFor} in the ${on}` : `${vote.position} on ${on}`;
}

/** "Voted Yea on H.R. 1", "Did not vote on H.R. 1", or with a name, "Nancy Pelosi did not vote on H.R. 1". */
export function voteStatement(
  vote: { position: string; votedFor?: string },
  on: string,
  name?: string
): string {
  const did =
    vote.position === 'Not Voting' ? `did not vote on ${on}` : `voted ${votedPhrase(vote, on)}`;
  return name ? `${name} ${did}` : did.charAt(0).toUpperCase() + did.slice(1);
}
