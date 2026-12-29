import {
  candidateTotalsText,
  countCandidates,
  isVoteByName,
  namedVoteResult,
  officialCandidates,
  readHouseVoteCast,
  votedPhrase,
  votePositionLabel,
} from '@/lib/votes/vote-by-name';
import { explainVoteOutcome, voteMetaDescription } from '@/lib/votes/vote-wording';
import { summarizeVoteTally } from '@/lib/vote-tally';
import { computeChamberBaselines } from '@/lib/intelligence/analyzers/chamber-baselines';
import { compactRoll, expandRoll } from '@/features/representatives/services/roll-call-corpus';
import type { UnifiedVoteDetail } from '@/lib/services/vote.service';
import type { StandardizedVote } from '@/features/representatives/services/batch-voting-service';

const candidates = [
  { name: 'Johnson (LA)', votes: 218 },
  { name: 'Jeffries', votes: 215 },
  { name: 'Emmer', votes: 1 },
];
const speaker = {
  chamber: 'House' as const,
  rollNumber: 2,
  question: 'Election of the Speaker',
  result: 'Johnson (LA)',
  yeas: 0,
  nays: 0,
  candidates,
};

describe('votes cast by name', () => {
  it('keeps the name only when electing the Speaker', () => {
    expect(isVoteByName('Election of the Speaker')).toBe(true);
    expect(isVoteByName('On Motion to Suspend the Rules and Pass')).toBe(false);
    expect(readHouseVoteCast('Johnson (LA)', true)).toEqual({
      position: 'By name',
      votedFor: 'Johnson (LA)',
    });
    expect(readHouseVoteCast('Present', true)).toEqual({ position: 'Present' });
    expect(readHouseVoteCast('Not Voting', true)).toEqual({ position: 'Not Voting' });
    expect(readHouseVoteCast('', true)).toEqual({ position: 'Not Voting' });
    expect(readHouseVoteCast('Aye', false)).toEqual({ position: 'Yea' });
    expect(readHouseVoteCast('Something else', false)).toEqual({ position: 'Not Voting' });
  });

  it('words a named vote and leaves other votes as they were', () => {
    const cast = { position: 'By name', votedFor: 'Jeffries' };
    expect(votePositionLabel(cast)).toBe('For Jeffries');
    expect(votePositionLabel({ position: 'Nay' })).toBe('Nay');
    expect(votedPhrase(cast, speaker.question)).toBe('for Jeffries in the Election of the Speaker');
    expect(votedPhrase({ position: 'Yea' }, 'H.R. 1')).toBe('Yea on H.R. 1');
  });

  it('counts candidates, most votes first', () => {
    const casts = [{ votedFor: 'B' }, { votedFor: 'A' }, { votedFor: 'B' }, {}];
    expect(candidateTotalsText(countCandidates(casts))).toBe('B 2, A 1');
  });

  it('names a winner only with more than half of the votes cast by name', () => {
    // January 3, 2023, roll call 2: the official result is "Jeffries", but nobody was elected.
    const failed = officialCandidates([
      { candidate: 'McCarthy', total: 203 },
      { candidate: 'Jeffries', total: 212 },
      { candidate: 'Biggs', total: 19 },
      { candidate: 'Present', total: 0 },
    ]);
    expect(failed.map(c => c.name)).toEqual(['Jeffries', 'McCarthy', 'Biggs']);
    expect(namedVoteResult('Jeffries', failed)).toBe('No Speaker elected');
    // January 7, 2023, roll call 20: 216 of 428, because six members said "present".
    const won = officialCandidates([
      { candidate: 'McCarthy', total: 216 },
      { candidate: 'Jeffries', total: 212 },
      { candidate: 'Present', total: 6 },
    ]);
    expect(namedVoteResult('McCarthy', won)).toBe('McCarthy');
    expect(namedVoteResult('Johnson (LA)', candidates)).toBe('Johnson (LA)');
    expect(namedVoteResult('Passed', undefined)).toBe('Passed');
  });

  it('explains the result, and claims a winner only when the record names one', () => {
    expect(explainVoteOutcome(speaker)).toContain('The House elected Johnson (LA) as Speaker.');
    const undecided = explainVoteOutcome({ ...speaker, result: 'No Speaker elected' });
    expect(undecided).toContain('this ballot did not elect a Speaker');
    expect(undecided).not.toContain('The House elected');
    expect(voteMetaDescription(speaker)).toContain('Johnson (LA) 218, Jeffries 215, Emmer 1');
    expect(voteMetaDescription(speaker)).not.toContain('yea');
  });

  it('gives the tally candidates instead of a 0–0 party split', () => {
    const tally = summarizeVoteTally({
      ...speaker,
      voteId: 'house-119-1-2',
      present: 0,
      absent: 0,
      members: [{ party: 'R', position: 'By name', votedFor: 'Johnson (LA)' }],
    } as unknown as UnifiedVoteDetail);
    expect(tally.candidates).toEqual(candidates);
    expect(tally.parties).toEqual([]);
  });

  it('never counts a named vote as missed, also after it is stored', () => {
    const member = { name: 'M', party: 'R', state: 'LA' };
    const roll = {
      rollCallNumber: 2,
      session: 1,
      date: '2025-01-03',
      memberVotes: [
        { ...member, bioguideId: 'A000001', position: 'By name', votedFor: 'Johnson (LA)' },
        { ...member, bioguideId: 'B000001', position: 'Not Voting' },
      ],
    } as unknown as StandardizedVote;
    const stored = expandRoll(compactRoll(roll), 119, 'House');
    expect(stored.totals.notVoting).toBe(1);
    const { members } = computeChamberBaselines([stored], 'House', 119, true);
    expect(members.A000001).toMatchObject({ cast: 1, missed: 0 });
    expect(members.B000001).toMatchObject({ cast: 0, missed: 1 });
  });
});
