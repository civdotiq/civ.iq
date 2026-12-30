/** Assembling a week: which votes, whose, and when the result may be saved. */
const store = new Map<string, unknown>();
const mockSet = jest.fn(async (key: string, value: unknown, _ttl?: number) => {
  store.set(key, value);
  return true;
});
jest.mock('@/lib/cache/redis-client', () => ({
  getRedisCache: () => ({
    get: async (key: string) => store.get(key) ?? null,
    set: (key: string, value: unknown, ttl?: number) => mockSet(key, value, ttl),
    mget: async (keys: string[]) => keys.map(() => null),
  }),
}));

const mockHouse = jest.fn();
const mockSenate = jest.fn();
jest.mock('@/features/representatives/services/batch-voting-service', () => ({
  batchVotingService: {
    getHouseRollCallsFor: (...args: unknown[]) => mockHouse(...args),
    getSenateChamberRollCalls: (...args: unknown[]) => mockSenate(...args),
  },
}));
const mockRoster = jest.fn();
jest.mock('@/services/core/representatives-core.service', () => ({
  RepresentativesCoreService: { getRepresentativesByState: () => mockRoster() },
}));
const mockMember = jest.fn();
jest.mock('@/features/representatives/services/congress.service', () => ({
  getEnhancedRepresentative: (id: string) => mockMember(id),
}));
const mockFreshness = jest.fn();
jest.mock('@/features/representatives/services/senate-vote-freshness', () => ({
  getSenateVoteFreshness: () => mockFreshness(),
}));
const mockFilings = jest.fn();
jest.mock('@/lib/fec/fec-api-service', () => ({
  fecApiService: { getFilingsByDateRange: (...args: unknown[]) => mockFilings(...args) },
}));
jest.mock('@/lib/data/bioguide-fec-mapping', () => ({ getFECIdFromBioguide: (id: string) => id }));
jest.mock('@/features/legislation/services/ai/bill-summary-cache', () => ({
  BillSummaryCache: { getBatchSummaries: async () => new Map() },
}));
jest.mock('@/lib/digest/vote-meaning', () => ({
  attachVoteMeanings: async (votes: unknown) => votes,
  attachCachedVoteMeanings: async (votes: unknown) => votes,
}));

import { getDigestIssue, warmWeekBills } from '@/lib/digest/assemble';

const DAY = 24 * 60 * 60;
type Cast = { id: string; position: string; votedFor?: string };
const roll = (congress: number, n: number, date: string, casts: Cast[], chamber = 'House') => {
  const count = (p: string) => casts.filter(c => c.position === p).length;
  return {
    voteId: `${chamber.toLowerCase()}-${congress}-${n}`,
    congress,
    chamber,
    date,
    question: 'On Passage',
    result: 'Passed',
    totals: {
      yea: count('Yea'),
      nay: count('Nay'),
      present: count('Present'),
      notVoting: count('Not Voting'),
    },
    memberVotes: casts.map(c => ({
      bioguideId: c.id,
      name: `Roll ${c.id}`,
      party: 'D',
      state: 'MI',
      position: c.position,
      ...(c.votedFor ? { votedFor: c.votedFor } : {}),
    })),
  };
};
type Roll = ReturnType<typeof roll>;

const rep = (id: string, district: string, congress: number) => ({
  bioguideId: id,
  name: `Member ${id}`,
  party: 'Democrat',
  chamber: 'House',
  state: 'MI',
  district,
  terms: [{ congress: String(congress), chamber: 'House', district }],
});

let houseRolls: Record<number, Roll[]>;
let houseMissing: number;
const issueWrites = () => mockSet.mock.calls.filter(([key]) => key.startsWith('digest:issue:'));
const realFetch = global.fetch;

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2027-01-04T08:00:00-05:00'), doNotFake: ['setTimeout'] });
  jest.clearAllMocks();
  store.clear();
  process.env.CONGRESS_API_KEY = 'x';
  houseMissing = 0;
  // OLD left on January 3, NEW took the seat, and KEEP serves in both.
  houseRolls = {
    119: [
      roll(119, 390, '2026-12-30T15:00:00-05:00', [
        { id: 'OLD', position: 'Yea' },
        { id: 'KEEP', position: 'Nay' },
      ]),
    ],
    120: [
      roll(120, 2, '2027-01-03T21:30:00-05:00', [
        { id: 'NEW', position: 'By name', votedFor: 'Jeffries' },
        { id: 'KEEP', position: 'By name', votedFor: 'Jeffries' },
      ]),
      roll(120, 1, '2027-01-03T12:30:00-05:00', [
        { id: 'NEW', position: 'Present' },
        { id: 'KEEP', position: 'Present' },
      ]),
    ],
  };
  mockHouse.mockImplementation(async (congress: number, pick: (list: Roll[]) => Roll[]) => ({
    rolls: pick(houseRolls[congress] ?? []),
    missing: houseMissing,
    settled: houseMissing === 0,
  }));
  mockSenate.mockImplementation(async (congress: number) =>
    congress === 119
      ? [roll(119, 900, '2026-12-20T12:00:00Z', [{ id: 'SEN', position: 'Yea' }], 'Senate')]
      : []
  );
  mockFreshness.mockResolvedValue({ missing: null });
  mockFilings.mockResolvedValue([]);
  mockRoster.mockResolvedValue([
    rep('NEW', '13', 120),
    {
      ...rep('KEEP', '12', 120),
      terms: [...rep('KEEP', '12', 120).terms, ...rep('KEEP', '11', 119).terms],
    },
  ]);
  mockMember.mockImplementation(async (id: string) =>
    id === 'OLD' ? rep('OLD', '13', 119) : null
  );
  global.fetch = jest.fn(async (url: string) => {
    const congress = Number(/bill\/(\d+)/.exec(url)?.[1]);
    return {
      ok: true,
      json: async () => ({
        bills: [
          {
            congress,
            type: 'HR',
            number: '1',
            title: `Bill of the ${congress}th`,
            latestAction: {
              actionDate: congress === 119 ? '2026-12-29' : '2027-01-03',
              text: congress === 119 ? 'Became Public Law No: 119-200.' : 'Introduced in House',
            },
          },
        ],
      }),
    };
  }) as unknown as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
  global.fetch = realFetch;
});

describe('the week of January 3', () => {
  it('holds the votes and bills of both Congresses, a Sunday evening vote included', async () => {
    const issue = await getDigestIssue('MI', '2026-W53');
    expect(issue?.votes.map(v => v.voteId)).toEqual([
      'house-120-2',
      'house-120-1',
      'house-119-390',
    ]);
    expect(issue?.bills.map(b => b.billId)).toEqual(['119-hr-1', '120-hr-1']);
    expect(issue?.votes[0]?.candidates).toEqual([{ name: 'Jeffries', votes: 2 }]);
    expect(issue?.votes[1]?.present).toBe(2);
    expect(issue?.votes[2]?.present).toBeUndefined();
  });

  it('includes a member who voted that week and then left, each with that day’s district', async () => {
    const issue = await getDigestIssue('MI', '2026-W53');
    expect(issue?.delegation.map(m => m.bioguideId).sort()).toEqual(['KEEP', 'NEW', 'OLD']);
    const districts = (n: number) =>
      issue?.votes[n]?.delegationPositions.map(p => `${p.bioguideId} ${p.district}`);
    expect(districts(2)).toEqual(['KEEP 11', 'OLD 13']);
    expect(districts(0)).toEqual(['KEEP 12', 'NEW 13']);
    expect(mockFilings).toHaveBeenCalledWith('OLD', '2026-12-28', '2027-01-03');
  });

  it('saves a fresh issue for hours, and one whose week is well past for a month', async () => {
    await getDigestIssue('MI', '2026-W53');
    expect(issueWrites()[0]?.[2]).toBe(6 * 60 * 60);
    store.clear();
    mockSet.mockClear();
    jest.setSystemTime(new Date('2027-01-12T08:00:00-05:00'));
    await getDigestIssue('MI', '2026-W53');
    expect(issueWrites()[0]?.[2]).toBe(30 * DAY);
  });
});

describe('when a source fails', () => {
  it('names the House and saves nothing when its votes could not be read', async () => {
    mockHouse.mockRejectedValue(new Error('down'));
    mockSenate.mockResolvedValue([
      roll(119, 901, '2026-12-30T12:00:00Z', [{ id: 'SEN', position: 'Yea' }], 'Senate'),
    ]);
    const issue = await getDigestIssue('MI', '2026-W53');
    expect(issue?.votes.map(v => v.chamber)).toContain('Senate');
    expect(issue?.votes.map(v => v.chamber)).not.toContain('House');
    expect(issue?.votesIncomplete).toEqual(['House']);
    expect(issueWrites()).toHaveLength(0);
  });

  it('calls votes unavailable when a chamber failed and there is no vote to show', async () => {
    jest.setSystemTime(new Date('2026-12-28T08:00:00-05:00'));
    mockHouse.mockRejectedValue(new Error('down'));
    const issue = await getDigestIssue('MI', '2026-W52');
    expect(issue?.unavailable).toEqual(['votes']);
    expect(issueWrites()).toHaveLength(0);
  });

  it('shows but does not save a week with a roll call missing', async () => {
    houseMissing = 1;
    const issue = await getDigestIssue('MI', '2026-W53');
    expect(issue?.votes).toHaveLength(3);
    expect(issue?.votesIncomplete).toEqual(['House']);
    expect(issueWrites()).toHaveLength(0);
  });

  it('does not save a week with bills or filings missing', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    expect((await getDigestIssue('MI', '2026-W53'))?.unavailable).toEqual(['bills']);
    expect(issueWrites()).toHaveLength(0);
  });

  it('does not call a week free of filings when the FEC could not be read for someone', async () => {
    mockFilings.mockImplementation(async (id: string) => {
      if (id === 'NEW') throw new Error('429');
      return [];
    });
    expect((await getDigestIssue('MI', '2026-W53'))?.unavailable).toEqual(['filings']);
    mockFilings.mockImplementation(async (id: string) => {
      if (id === 'NEW') throw new Error('429');
      return [{ file_number: 1, committee_id: 'C1', receipt_date: '2026-12-31' }];
    });
    const issue = await getDigestIssue('MI', '2026-W53');
    expect(issue?.unavailable).toEqual([]);
    expect(issue?.filingsIncomplete).toBe(true);
    expect(issueWrites()).toHaveLength(0);
  });

  it('saves a week for hours only while Senate votes are known to be missing', async () => {
    jest.setSystemTime(new Date('2027-01-20T08:00:00-05:00'));
    mockFreshness.mockResolvedValue({ missing: { recordIssueDate: '2026-12-31' } });
    await getDigestIssue('MI', '2026-W53');
    expect(issueWrites()[0]?.[2]).toBe(6 * 60 * 60);
  });
});

it('gives a quiet week with every source answering no votes, and saves it', async () => {
  jest.setSystemTime(new Date('2026-12-28T08:00:00-05:00'));
  const issue = await getDigestIssue('MI', '2026-W52');
  expect(issue?.votes).toEqual([]);
  expect(issue?.unavailable).toEqual([]);
  expect(issue?.votesIncomplete).toBeUndefined();
  expect(issueWrites()).toHaveLength(1);
});

it('gives a week of a past Congress the delegation of that time', async () => {
  // No votes that week: the last roll call before it says who served.
  houseRolls[119] = [
    roll(119, 380, '2026-12-17T10:00:00-05:00', [
      { id: 'OLD', position: 'Yea' },
      { id: 'KEEP', position: 'Yea' },
    ]),
  ];
  const issue = await getDigestIssue('MI', '2026-W52');
  expect(issue?.votes).toEqual([]);
  expect(issue?.delegation.map(m => `${m.bioguideId} ${m.district ?? m.chamber}`)).toEqual([
    'SEN Senate',
    'KEEP 11',
    'OLD 13',
  ]);
});

it('does not assemble a week before it ends in Washington', async () => {
  jest.setSystemTime(new Date('2027-01-03T20:00:00-05:00'));
  expect(await getDigestIssue('MI', '2026-W53')).toBeNull();
});

describe('the bills of a week', () => {
  // 600 bills over 3 pages; the two that got furthest are on the last page.
  const bill = (n: number) => ({
    congress: 119,
    type: 'HR',
    number: String(n),
    title: `Bill ${n}`,
    latestAction: {
      actionDate: n === 1 ? '2026-12-28' : '2026-12-23',
      text:
        n === 600
          ? 'Became Public Law No: 119-200.'
          : n === 599
            ? 'Received in the Senate.'
            : 'Referred to the House Committee on Rules.',
    },
  });
  let failingOffset: number | null;
  const billWrites = () =>
    mockSet.mock.calls.filter(([key]) => key.startsWith('digest:week-bills:'));

  beforeEach(() => {
    jest.setSystemTime(new Date('2026-12-28T08:00:00-05:00'));
    failingOffset = null;
    global.fetch = jest.fn(async (url: string) => {
      const offset = Number(/offset=(\d+)/.exec(url)?.[1]);
      if (offset === failingOffset) return { ok: false, status: 500 };
      const bills = Array.from({ length: 600 }, (_, i) => bill(i + 1)).slice(offset, offset + 250);
      return { ok: true, json: async () => ({ bills, pagination: { count: 600 } }) };
    }) as unknown as typeof fetch;
  });

  it('reads every page since the week began and lists the 15 that got furthest', async () => {
    const issue = await getDigestIssue('MI', '2026-W52');
    expect(issue?.bills).toHaveLength(15);
    expect(issue?.bills.slice(0, 2).map(b => b.number)).toEqual(['600', '599']);
    expect(issue?.bills.map(b => b.number)).not.toContain('1'); // acted on the next Monday
    const urls = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
    expect(urls).toHaveLength(3);
    for (const url of urls) expect(url).toContain('fromDateTime=2026-12-21T00:00:00Z');
  });

  it('reads them once for all states', async () => {
    await getDigestIssue('MI', '2026-W52');
    await getDigestIssue('CA', '2026-W52');
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(billWrites()).toHaveLength(1);
  });

  it('can be read ahead for the archive, once, and kept until the week leaves it', async () => {
    jest.setSystemTime(new Date('2027-02-01T08:30:00-05:00'));
    expect(await warmWeekBills('2026-W52')).toBe(true);
    expect(await warmWeekBills('2026-W52')).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(billWrites().map(([, , ttl]) => ttl)).toEqual([100 * DAY]);
    failingOffset = 250;
    expect(await warmWeekBills('2026-W51')).toBe(false);
    expect(billWrites()).toHaveLength(1);
  });

  it('shows what loaded but saves nothing when a page is missing', async () => {
    failingOffset = 500;
    const issue = await getDigestIssue('MI', '2026-W52');
    expect(issue?.bills).toHaveLength(15);
    expect(issue?.unavailable).toEqual([]);
    expect(billWrites()).toHaveLength(0);
    expect(issueWrites()).toHaveLength(0);
  });
});
