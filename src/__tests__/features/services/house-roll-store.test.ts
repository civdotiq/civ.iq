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
    // Past the end of the list Congress.gov gives an empty page and the full count.
    if (/offset=[1-9]/.test(url)) return json({ pagination: { count: 3 }, houseRollCallVotes: [] });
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

describe('a vote list Congress.gov is slow to build', () => {
  const listCalls = () =>
    (global.fetch as jest.Mock).mock.calls.filter(([u]) =>
      /house-vote\/119\?.*offset=0/.test(String(u))
    ).length;
  /** The nth request for the list answers after delays[n] ms; "fail" throws at once. */
  const listAnswers = (...delays: Array<number | 'fail'>) => {
    const answer = (global.fetch as jest.Mock).getMockImplementation()!;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (/house-vote\/119\?.*offset=0/.test(String(input))) {
        const delay = delays.shift() ?? 0;
        if (delay === 'fail') throw new Error('timed out');
        await new Promise(resolve => setTimeout(resolve, delay));
      }
      return answer(input);
    }) as jest.Mock;
  };
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }));
  afterEach(() => {
    jest.useRealTimers();
    circuitBreakers.congress.forceClose();
  });

  it.each([
    ['asks once when the answer is quick', [100], 1, 3],
    ['keeps waiting for the first request while it sends a second', [8000, 20000], 2, 3],
    ['takes the second answer when the first hangs', [60000, 500], 2, 3],
    ['asks again at once after an error', ['fail', 100], 2, 3],
    ['gives up only when both fail', ['fail', 'fail'], 2, 0],
  ] as Array<[string, Array<number | 'fail'>, number, number]>)(
    '%s',
    async (_name, delays, calls, votes) => {
      listAnswers(...delays);
      const pending = votesOf('J000001');
      await jest.advanceTimersByTimeAsync(9000);
      expect(await pending).toHaveLength(votes);
      expect(listCalls()).toBe(calls);
    }
  );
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

describe('the long lists the analyses read', () => {
  const COUNT = 120;
  let rosterCalls: number[];
  /** Every tenth roll call fails its first `failures` requests. */
  const longList = (failures: number) => {
    rosterCalls = [];
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const roll = Number(url.match(/house-vote\/119\/1\/(\d+)\/members/)?.[1]);
      if (roll) {
        rosterCalls.push(roll);
        if (roll % 10 === 0 && rosterCalls.filter(n => n === roll).length <= failures) {
          throw new Error('timed out');
        }
        return json({
          houseRollCallVoteMemberVotes: { sessionNumber: 1, results: rosters[3] },
        });
      }
      if (/offset=[1-9]/.test(url)) {
        return json({ pagination: { count: COUNT }, houseRollCallVotes: [] });
      }
      return json({
        pagination: { count: COUNT },
        houseRollCallVotes: Array.from({ length: COUNT }, (_, i) => ({
          rollCallNumber: i + 1,
          startDate: new Date(Date.UTC(2025, 1, 1, i)).toISOString(),
        })),
      });
    }) as jest.Mock;
  };
  const load = async (id = 'J000001') => {
    const onIncomplete = jest.fn();
    const votes = await service.getHouseMemberVotes(id, 119, undefined, 200, false, onIncomplete);
    return { votes, onIncomplete };
  };
  afterEach(() => {
    circuitBreakers.congress.forceClose();
    (service as unknown as { circuitBreaker: { reset(): void } }).circuitBreaker.reset();
  });

  it('loads every vote when a tenth of them fail at first', async () => {
    longList(2);
    const { votes, onIncomplete } = await load();
    expect(votes).toHaveLength(COUNT);
    expect(onIncomplete).not.toHaveBeenCalled();
    // A dozen slow roll calls must not block every other Congress.gov request.
    expect(circuitBreakers.congress.getState()).toBe('CLOSED');
  });

  it('keeps what loaded, so the next try asks only for the rest', async () => {
    longList(3);
    const first = await load();
    expect(first.onIncomplete).toHaveBeenCalledWith(COUNT - 12, COUNT);
    service.clearCache();
    const before = rosterCalls.length;
    const second = await load('D000001');
    expect(second.votes).toHaveLength(COUNT);
    expect(rosterCalls.slice(before)).toHaveLength(12);
  });

  it('stops asking during a real outage instead of trying all of them', async () => {
    longList(0);
    const answer = (global.fetch as jest.Mock).getMockImplementation()!;
    let tries = 0;
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/members')) return answer(input);
      tries++;
      throw new Error('down');
    }) as jest.Mock;
    const { votes, onIncomplete } = await load();
    expect(votes).toEqual([]);
    expect(onIncomplete).toHaveBeenCalledWith(0, COUNT);
    expect(tries).toBeLessThanOrEqual(60);
  });

  it('downloads each roll call once for analyses that run together', async () => {
    longList(0);
    await Promise.all([load('J000001'), load('D000001'), load('J000001')]);
    expect(rosterCalls).toHaveLength(COUNT);
  });
});
