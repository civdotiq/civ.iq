/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/** House roll numbers restart at 1 with each Congress; alerts must not repeat or skip. */

const store = new Map<string, unknown>();
jest.mock('@/lib/cache/redis-client', () => ({
  getRedisCache: () => ({
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: unknown) => void store.set(k, v),
  }),
}));
const mockHouse = jest.fn();
jest.mock('@/features/representatives/services/batch-voting-service', () => ({
  batchVotingService: { getHouseMemberVotes: (...a: unknown[]) => mockHouse(...a) },
}));
const mockBills = jest.fn();
jest.mock('@/services/congress/optimized-congress.service', () => ({
  getComprehensiveBillsByMember: (...a: unknown[]) => mockBills(...a),
}));
jest.mock('@/lib/fec/fec-api-service', () => ({ fecApiService: {} }));

import { detectChanges, type VoteChangeData } from '@/lib/alerts/change-detector';

const entity = { type: 'representative', id: 'D000624', name: 'X', chamber: 'House' } as never;
const vote = (id: string, date: string) => ({ voteId: id, date, position: 'Yea', question: 'q' });
const ids = async (): Promise<string[]> => {
  const [change] = await detectChanges(entity, ['votes']);
  return change ? (change.data as VoteChangeData).votes.map(v => v.voteId) : [];
};

beforeEach(() => {
  store.clear();
  jest.useFakeTimers().setSystemTime(new Date('2027-01-05T14:00:00Z'));
});
afterEach(() => jest.useRealTimers());

it('sends only the new votes when roll numbers restart', async () => {
  mockHouse.mockResolvedValue([vote('house-119-2', '2026-12-18')]);
  expect(await ids()).toEqual([]);
  mockHouse.mockResolvedValue([
    vote('house-120-2', '2027-01-04'),
    vote('house-120-1', '2027-01-03'),
  ]);
  expect(await ids()).toEqual(['house-120-2', 'house-120-1']);
  expect(await ids()).toEqual([]);
});

it('keeps the last vote on record while the new Congress has none', async () => {
  mockHouse.mockResolvedValue([vote('house-119-362', '2026-12-18')]);
  await ids();
  mockHouse.mockResolvedValue([]);
  expect(await ids()).toEqual([]);
  mockHouse.mockResolvedValue([vote('house-120-1', '2027-01-03')]);
  expect(await ids()).toEqual(['house-120-1']);
});

it("sends a new member's first vote, but not old ones after a short look", async () => {
  mockHouse.mockResolvedValue([]);
  expect(await ids()).toEqual([]);
  mockHouse.mockResolvedValue([
    vote('house-120-1', '2027-01-03'),
    vote('house-119-9', '2025-01-15'),
  ]);
  expect(await ids()).toEqual(['house-120-1']);
});

it("sends a member's first bill of the Congress", async () => {
  mockBills.mockResolvedValue({ bills: [], metadata: { sponsoredCount: 0 } });
  await detectChanges(entity, ['legislation']);
  mockBills.mockResolvedValue({
    bills: [
      { id: '5', congress: 120, type: 'HR', number: '5', title: 't', introducedDate: '2027-01-03' },
    ],
  });
  const [change] = await detectChanges(entity, ['legislation']);
  expect(change?.data).toMatchObject({ bills: [{ billId: '120-hr-5' }] });
});
