/**
 * House roll calls in the shared cache: what is kept, what is not, and that a
 * restarted server answers from it without asking Congress.gov again.
 */

const store = new Map<string, unknown>();
const mockCache = {
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  set: jest.fn(async (key: string, value: unknown) => Boolean(store.set(key, value))),
  mget: jest.fn(async (keys: string[]) => keys.map(key => store.get(key) ?? null)),
};
jest.mock('@/lib/cache/redis-client', () => ({ getRedisCache: () => mockCache }));

import { circuitBreakers } from '@/lib/circuit-breaker';
import { BatchVotingService } from '@/features/representatives/services/batch-voting-service';

const service = BatchVotingService.getInstance();
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
const member = (id: string, voteParty: string, voteCast: string) => ({
  bioguideID: id,
  firstName: 'A',
  lastName: 'B',
  voteParty,
  voteState: 'CA',
  voteCast,
});

let rosters: Record<number, ReturnType<typeof member>[]>;
let billOk: boolean;

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
  service.clearCache();
  process.env.CONGRESS_API_KEY = 'test';
  billOk = true;
  rosters = {
    1: [member('J000001', 'R', 'Johnson (LA)'), member('D000001', 'D', 'Jeffries')],
    2: [member('J000001', 'R', 'Aye'), member('D000001', 'D', 'No')],
    3: [member('J000001', 'R', 'Yea'), member('D000001', 'D', 'Not Voting')],
  };
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const roster = url.match(/house-vote\/119\/1\/(\d+)\/members/);
    if (roster) {
      return json({
        houseRollCallVoteMemberVotes: {
          sessionNumber: 1,
          voteQuestion: roster[1] === '1' ? 'Election of the Speaker' : 'On Passage',
          result: 'Passed',
          results: rosters[Number(roster[1])],
        },
      });
    }
    if (/house-vote\/119\/1\/2\?/.test(url)) {
      return json({ houseRollCallVote: { legislationType: 'HR', legislationNumber: '8' } });
    }
    if (url.includes('/subjects')) return json({});
    if (url.includes('/bill/')) {
      return billOk ? json({ bill: { title: 'A Real Title' } }) : ({ ok: false } as Response);
    }
    const day = (n: number) => `2025-01-0${n + 2}T12:00:00Z`;
    return json({
      pagination: { count: 3 },
      houseRollCallVotes: [
        { rollCallNumber: 1, startDate: day(1) },
        { rollCallNumber: 2, startDate: day(2), amendmentNumber: '7' },
        { rollCallNumber: 3, startDate: day(3), legislationType: 'HR', legislationNumber: '9' },
      ],
    });
  }) as jest.Mock;
});

const votesOf = (id: string) => service.getHouseMemberVotes(id, 119, undefined, 50);
const rollKeys = () => [...store.keys()].filter(key => key.startsWith('house-roll:')).sort();

it('answers a restarted server from the shared cache', async () => {
  delete rosters[1];
  const first = await votesOf('J000001');
  expect(first.map(v => [v.rollCallNumber, v.position])).toEqual([
    [3, 'Yea'],
    [2, 'Yea'],
  ]);
  expect(first[0]!.partyTotals).toEqual({
    R: { yes: 1, no: 0, not_voting: 0, present: 0 },
    D: { yes: 0, no: 0, not_voting: 1, present: 0 },
  });
  expect(first[1]!.bill).toBeUndefined();
  expect(first[1]!.amendedBillTitle).toBe('A Real Title');

  service.clearCache();
  (global.fetch as jest.Mock).mockClear();
  const second = await votesOf('D000001');
  expect(second.map(v => v.position)).toEqual(['Not Voting', 'Nay']);
  const rosterCalls = (global.fetch as jest.Mock).mock.calls.filter(([u]) =>
    /\/[23]\/members/.test(u)
  );
  expect(rosterCalls).toHaveLength(0);
});

it('keeps the name each member voted for when electing the Speaker', async () => {
  const speakerVote = async (id: string) =>
    (await votesOf(id)).find(v => v.question === 'Election of the Speaker');
  expect(await speakerVote('J000001')).toMatchObject({
    position: 'By name',
    votedFor: 'Johnson (LA)',
  });
  service.clearCache();
  const saved = await speakerVote('D000001');
  expect(saved).toMatchObject({ position: 'By name', votedFor: 'Jeffries' });
  expect(saved?.partyTotals).toBeUndefined();
});

it('does not keep a vote whose bill title failed to load', async () => {
  billOk = false;
  await votesOf('J000001');
  // Only the Speaker vote, which has no bill.
  expect(rollKeys()).toEqual(['house-roll:v2:119:1:1']);
});

it('does not use the shared cache when told to bypass it', async () => {
  await service.getHouseMemberVotes('J000001', 119, undefined, 50, true);
  expect(mockCache.mget).not.toHaveBeenCalled();
  expect(store.size).toBe(0);
});

it('asks once more when Congress.gov hangs, instead of dropping the vote', async () => {
  const answer = (global.fetch as jest.Mock).getMockImplementation()!;
  let hung = false;
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/3/members') && !hung) {
      hung = true;
      throw Object.assign(new Error('timed out'), { name: 'AbortError' });
    }
    return answer(input);
  }) as jest.Mock;
  const votes = await votesOf('J000001');
  expect(hung).toBe(true);
  expect(circuitBreakers.congress.getStats().recentFailures).toBe(0);
  expect(votes.map(v => v.rollCallNumber)).toEqual([3, 2, 1]);
});

describe('when part of an answer fails to load', () => {
  const failing = (match: RegExp) => {
    const answer = (global.fetch as jest.Mock).getMockImplementation()!;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (match.test(String(input))) throw new Error('timed out');
      return answer(input);
    }) as jest.Mock;
  };
  afterEach(() => circuitBreakers.congress.forceClose());

  it('still loads the votes when subject tags hang, and keeps those bills only an hour', async () => {
    failing(/\/subjects/);
    const votes = await votesOf('J000001');
    expect(votes).toHaveLength(3);
    expect(votes[0]!.bill?.title).toBe('A Real Title');
    const saved = mockCache.set.mock.calls as unknown as Array<[string, unknown, number]>;
    expect(saved.find(([key]) => key === 'house-roll:v2:119:1:3')?.[2]).toBe(3600);
    expect(saved.find(([key]) => key === 'house-roll:v2:119:1:2')?.[2]).toBe(7 * 86400);
    expect(circuitBreakers.congress.getStats().recentFailures).toBe(0);
  });

  it('says so when a roll call is missing', async () => {
    const onIncomplete = jest.fn();
    await service.getHouseMemberVotes('J000001', 119, undefined, 50, false, onIncomplete);
    expect(onIncomplete).not.toHaveBeenCalled();
    store.clear();
    service.clearCache();
    failing(/\/3\/members/);
    const votes = await service.getHouseMemberVotes(
      'J000001',
      119,
      undefined,
      50,
      false,
      onIncomplete
    );
    expect(votes).toHaveLength(2);
    expect(onIncomplete).toHaveBeenCalledTimes(1);
    expect(onIncomplete).toHaveBeenCalledWith(2, 3);
  });

  it('says so when the vote list itself fails, which looks like a member with no votes', async () => {
    const onIncomplete = jest.fn();
    failing(/house-vote\/119\?/);
    const votes = await service.getHouseMemberVotes(
      'J000001',
      119,
      undefined,
      50,
      false,
      onIncomplete
    );
    expect(votes).toEqual([]);
    expect(onIncomplete).toHaveBeenCalledWith(0, 50);
  });
});
