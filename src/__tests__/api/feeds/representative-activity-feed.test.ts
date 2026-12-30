/** The member activity feed at /feeds/representative/{id}. */
import type { NextRequest } from 'next/server';

// jsdom has no Response, which NextResponse extends.
jest.mock('next/server', () => ({
  NextResponse: class {
    status: number;
    headers: Headers;
    constructor(
      private body: string,
      init?: { status?: number; headers?: Record<string, string> }
    ) {
      this.status = init?.status ?? 200;
      this.headers = new Headers(init?.headers);
    }
    async text() {
      return this.body;
    }
  },
}));

const mockMember = jest.fn();
const mockListReadable = jest.fn();
jest.mock('@/features/representatives/services/congress.service', () => ({
  getEnhancedRepresentative: (id: string) => mockMember(id),
  currentLegislatorsAvailable: () => mockListReadable(),
}));

import { GET } from '@/app/feeds/representative/[bioguideId]/route';

const vote = (position: string, extra: object = {}) => ({
  voteId: 'house-119-2-383',
  bill: { number: '6504', type: 'HR', title: 'Wildfire Relief Act' },
  question: 'On Motion to Suspend the Rules and Pass',
  result: 'Passed',
  date: '2026-12-21T21:41:00Z',
  position,
  chamber: 'House',
  ...extra,
});

const bill = {
  number: '9999',
  type: 'HR',
  congress: 119,
  title: 'Test Act',
  introducedDate: '2026-05-15',
};

let sections: Record<string, unknown>;
let headers: Record<string, Record<string, string>>;
const realFetch = global.fetch;
const fetchMock = jest.fn(async (url: string) => {
  const name = /\/(votes|bills|news)\?/.exec(url)?.[1] ?? 'other';
  const body = sections[name];
  return { ok: body !== undefined, json: async () => body, headers: new Headers(headers[name]) };
});

const get = async (id: string) => {
  const res = await GET({} as NextRequest, {
    params: Promise.resolve({ bioguideId: id }),
  });
  return { res, xml: await res.text() };
};

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
  mockMember.mockResolvedValue({ name: 'Nancy Pelosi', party: 'Democrat', state: 'CA' });
  mockListReadable.mockResolvedValue(true);
  headers = {};
  sections = {
    votes: { votes: [vote('Yea')] },
    bills: { sponsoredLegislation: [bill] },
    news: { articles: [] },
  };
});
afterAll(() => {
  global.fetch = realFetch;
});

it('names the member in the title and in each vote', async () => {
  const { res, xml } = await get('P000197');
  expect(res.status).toBe(200);
  expect(xml).toContain('<title>Nancy Pelosi (D-CA) - Activity Feed | CIV.IQ</title>');
  expect(xml).toContain('Nancy Pelosi voted Yea on Motion to Suspend the Rules and Pass.');
  expect(xml).not.toContain('undefined');
});

it('says "did not vote" for a missed vote and names the choice for Speaker', async () => {
  sections.votes = {
    votes: [
      vote('Not Voting'),
      vote('By name', { votedFor: 'Jeffries', question: 'Election of the Speaker' }),
    ],
  };
  const { xml } = await get('P000197');
  expect(xml).toContain('<title>Did not vote on ');
  expect(xml).toContain('Nancy Pelosi did not vote on Motion to Suspend');
  expect(xml).toContain('Nancy Pelosi voted for Jeffries in the Election of the Speaker.');
});

it('gives a new member with no votes or bills yet a named, empty feed', async () => {
  mockMember.mockResolvedValue({ name: 'New Member', party: 'Republican', state: 'TX' });
  sections = { votes: { votes: [] }, bills: { sponsoredLegislation: [] }, news: { articles: [] } };
  const { res, xml } = await get('N000001');
  expect(res.status).toBe(200);
  expect(xml).toContain('New Member (R-TX)');
  expect(xml).not.toContain('<entry>');
});

it('looks up a lowercase ID as uppercase everywhere', async () => {
  await get('p000197');
  expect(mockMember).toHaveBeenCalledWith('P000197');
  for (const [url] of fetchMock.mock.calls) expect(url).toContain('/P000197/');
});

it.each(['votes', 'bills', 'news'])('does not keep a feed whose %s failed to load', async name => {
  sections[name] = undefined;
  const { res } = await get('P000197');
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
});

it('does not keep a feed whose votes came back empty or short', async () => {
  headers.votes = { 'CDN-Cache-Control': 'no-store' };
  expect((await get('P000197')).res.headers.get('Cache-Control')).toBe('no-store');
  headers = {};
  sections.votes = { votes: [] };
  expect((await get('P000197')).res.headers.get('Cache-Control')).toBe('no-store');
});

it('keeps a complete feed', async () => {
  const { res } = await get('P000197');
  expect(res.headers.get('Cache-Control')).toContain('s-maxage=1800');
});

it('leaves out an entry with no date instead of dating it today', async () => {
  sections.bills = {
    sponsoredLegislation: [{ number: '1', type: 'HR', congress: 119, title: 'Undated' }],
  };
  const { res, xml } = await get('P000197');
  expect(res.status).toBe(200);
  expect(xml).not.toContain('Undated');
});

it('answers 404 for an unknown ID, but 503 when the member list is down', async () => {
  mockMember.mockResolvedValue(null);
  expect((await get('Z999995')).res.status).toBe(404);
  mockListReadable.mockResolvedValue(false);
  const { res } = await get('P000197');
  expect(res.status).toBe(503);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
});
