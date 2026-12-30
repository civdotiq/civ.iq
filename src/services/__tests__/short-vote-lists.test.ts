/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * A House vote list that loaded only in part, or not at all, may be shown once
 * but must never be saved: the next visitor would take it as the full record.
 */

import type { OnIncompleteVotes } from '@/features/representatives/services/vote-load';

const mockHouse = jest.fn();
const mockSenate = jest.fn();
let mockChamber = 'House';

jest.mock('@/services/cache', () => ({
  govCache: jest.requireMock('@/lib/cache/redis-client').getRedisCache(),
}));
jest.mock('@/lib/cache/redis-client', () => {
  const store = new Map<string, unknown>();
  const redis = {
    get: async (key: string) => store.get(key) ?? null,
    set: async (key: string, value: unknown) => Boolean(store.set(key, value)),
  };
  return { getRedisCache: () => redis, store };
});
jest.mock('@/features/representatives/services/congress.service', () => ({
  getEnhancedRepresentative: async () => ({ chamber: mockChamber, name: 'Test Member' }),
}));
jest.mock('@/features/representatives/services/batch-voting-service', () => ({
  batchVotingService: {
    getHouseMemberVotes: (...args: unknown[]) => mockHouse(...args),
    getSenateMemberVotes: (...args: unknown[]) => mockSenate(...args),
  },
}));
jest.mock('@/services/congress/optimized-congress.service', () => ({
  getComprehensiveBillsByMember: async () => null,
}));
jest.mock('@/lib/intelligence/analyzers/vote-finance-analyzer', () => ({}));
jest.mock('@/lib/intelligence/analyzers/lobbying-pipeline-analyzer', () => ({}));
jest.mock('@/services/congress/bill-response-utils', () => ({ createLegacyResponse: jest.fn() }));

import { executeBatchRequest } from '@/services/batch/representative-batch.service';
import { fetchVotingRecordData } from '@/lib/questions/template-data-fetchers';
import { fetchMemberBillVotes } from '@/lib/intelligence/analyzers/member-bill-votes';
import { detectChanges } from '@/lib/alerts/change-detector';
import type { WatchedEntity } from '@/lib/alerts/subscription-store';

const saved = jest.requireMock('@/lib/cache/redis-client').store as Map<string, unknown>;

const vote = (roll: number) => ({
  voteId: `house-119-${roll}`,
  date: '2026-12-17T12:00:00Z',
  question: 'On Passage',
  position: 'Yea',
  result: 'Passed',
  rollCallNumber: roll,
  bill: { congress: 119, type: 'HR', number: String(roll), title: `Bill ${roll}` },
});

/** Answers with `rolls` after reporting that `wanted` were asked for. */
const house = (rolls: number[], wanted = rolls.length) =>
  mockHouse.mockImplementation(async (...args: unknown[]) => {
    const onIncomplete = args[5] as OnIncompleteVotes | undefined;
    if (rolls.length < wanted) onIncomplete?.(rolls.length, wanted);
    return rolls.map(vote);
  });

beforeEach(() => {
  saved.clear();
  jest.clearAllMocks();
  mockChamber = 'House';
  mockSenate.mockResolvedValue([]);
});

describe('profile votes', () => {
  const load = async () => {
    const res = await executeBatchRequest({ bioguideId: 'T000001', endpoints: ['votes'] });
    return res.data.votes as { votes: unknown[]; success: boolean };
  };

  it('saves a complete list', async () => {
    house([3, 2, 1]);
    expect((await load()).votes).toHaveLength(3);
    expect(saved.size).toBeGreaterThan(0);
  });

  it('shows a short list without saving it', async () => {
    house([3, 1], 3);
    expect(await load()).toMatchObject({ success: true, votes: [{}, {}] });
    expect(saved.size).toBe(0);
  });

  it('reports a failure when nothing loaded', async () => {
    house([], 10);
    expect(await load()).toMatchObject({ success: false, votes: [] });
    expect(saved.size).toBe(0);
  });

  it('saves the true empty list of a member who has not voted yet', async () => {
    house([]);
    expect(await load()).toMatchObject({ success: true, votes: [] });
    expect(saved.size).toBeGreaterThan(0);
  });

  it('does not save an empty Senate list', async () => {
    mockChamber = 'Senate';
    await load();
    expect(saved.size).toBe(0);
  });
});

describe('question page votes', () => {
  it('saves a complete list and not a short one', async () => {
    house([2, 1], 3);
    const short = await fetchVotingRecordData('T000001', 'House', 119);
    expect(short).toMatchObject({ votesIncomplete: true, votes: { totalResults: 2 } });
    expect(saved.size).toBe(0);

    house([3, 2, 1]);
    const full = await fetchVotingRecordData('T000001', 'House', 119);
    expect(full).toMatchObject({ votesIncomplete: false, votes: { totalResults: 3 } });
    expect([...saved.keys()]).toEqual(['question:votes:119:T000001']);
  });

  it('tells a failed load from a member with no votes', async () => {
    house([], 20);
    expect(await fetchVotingRecordData('T000001', 'House', 119)).toMatchObject({
      votes: null,
      votesIncomplete: true,
    });
    house([]);
    expect(await fetchVotingRecordData('T000001', 'House', 119)).toMatchObject({
      votes: null,
      votesIncomplete: false,
    });
  });
});

describe('analysis samples', () => {
  const rolls = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('accepts a sample missing a few votes and refuses one missing many', async () => {
    house(rolls(114), 120);
    expect(await fetchMemberBillVotes('T000001', 'House', 120, '[Test]')).toHaveLength(114);
    house(rolls(60), 120);
    expect(await fetchMemberBillVotes('T000001', 'House', 120, '[Test]')).toBeNull();
    house([], 120);
    expect(await fetchMemberBillVotes('T000001', 'House', 120, '[Test]')).toBeNull();
  });
});

describe('vote alerts', () => {
  const entity = { type: 'representative', id: 'T000001', chamber: 'House' } as WatchedEntity;
  const state = () =>
    [...saved.values()][0] as { votes?: { latestVoteId: string | null } } | undefined;

  it('keeps the last marker when votes fail to load, then announces only the new vote', async () => {
    house([2, 1]);
    await detectChanges(entity, ['votes']);
    expect(state()?.votes?.latestVoteId).toBe('house-119-2');

    house([1], 2);
    expect(await detectChanges(entity, ['votes'])).toEqual([]);
    expect(state()?.votes?.latestVoteId).toBe('house-119-2');

    house([3, 2, 1]);
    const [change] = await detectChanges(entity, ['votes']);
    expect(change?.data).toMatchObject({ type: 'vote', votes: [{ voteId: 'house-119-3' }] });
  });
});
