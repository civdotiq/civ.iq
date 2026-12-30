/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * parseVoteId — chamber/congress/session/roll extraction for all voteId
 * formats in the wild (see memory: voteid-format-sprawl).
 *
 * Regression anchor: 4-part House ids ("house-119-1-100", emitted by
 * sitemap.ts vote URLs) used to fall through every pattern into the
 * Senate fallback, so Google-indexed House vote URLs served Senate votes.
 */

import {
  lookupVote,
  parseVoteId,
  senateRollAbsentFromMenu,
  sessionsToTry,
} from '@/lib/services/vote.service';
import { districtOn, type LegislatorInfo } from '@/lib/data/legislator-mappings';
import type { SenateVoteMenu } from '@/features/representatives/services/roll-call-corpus';

describe('parseVoteId', () => {
  describe('4-part House format (sitemap URLs) — regression', () => {
    it('parses house-119-1-100 as a House vote, not Senate', () => {
      expect(parseVoteId('house-119-1-100')).toEqual({
        chamber: 'House',
        congress: '119',
        session: '1',
        rollNumber: '100',
        numericId: '100',
      });
    });

    it('parses session 2 ids', () => {
      expect(parseVoteId('house-118-2-345')).toEqual({
        chamber: 'House',
        congress: '118',
        session: '2',
        rollNumber: '345',
        numericId: '345',
      });
    });
  });

  describe('3-part House format (batch-voting-service)', () => {
    it('parses house-119-345 without a session', () => {
      expect(parseVoteId('house-119-345')).toEqual({
        chamber: 'House',
        congress: '119',
        rollNumber: '345',
        numericId: '345',
      });
    });

    it('treats a roll number of 1 or 2 as a roll, not a session', () => {
      expect(parseVoteId('house-119-1')).toEqual({
        chamber: 'House',
        congress: '119',
        rollNumber: '1',
        numericId: '1',
      });
    });
  });

  describe('4-part Senate format (batch-voting-service, analyzers, sitemap)', () => {
    it('parses senate-119-2-00042 with session and padded roll', () => {
      expect(parseVoteId('senate-119-2-00042')).toEqual({
        chamber: 'Senate',
        congress: '119',
        session: '2',
        rollNumber: '00042',
        numericId: '00042',
      });
    });
  });

  describe('3-part Senate format (public v1)', () => {
    it('parses senate-119-42', () => {
      expect(parseVoteId('senate-119-42')).toEqual({
        chamber: 'Senate',
        congress: '119',
        rollNumber: '42',
        numericId: '42',
      });
    });
  });

  describe('legacy congress-first Senate format (recent-votes generator)', () => {
    it('parses 119-senate-00499', () => {
      expect(parseVoteId('119-senate-00499')).toEqual({
        chamber: 'Senate',
        congress: '119',
        rollNumber: '00499',
        numericId: '00499',
      });
    });
  });

  describe('bare numeric fallback', () => {
    it('parses 499 as a Senate roll in the current congress', () => {
      expect(parseVoteId('499')).toEqual({
        chamber: 'Senate',
        congress: '119',
        rollNumber: '499',
        numericId: '499',
      });
    });
  });
});

describe('districtOn', () => {
  const info = {
    houseTerms: [
      { start: '2023-01-03', end: '2025-01-03', district: 13 },
      { start: '2025-01-03', end: '2027-01-03', district: 12 },
      { start: '2027-01-03', end: '2029-01-03', district: 7 },
    ],
  } as LegislatorInfo;

  it('uses the term that covers the day, and the new one on January 3', () => {
    expect(districtOn(info, '2024-06-01')).toBe(13);
    expect(districtOn(info, '2026-12-17')).toBe(12);
    expect(districtOn(info, '2027-01-03')).toBe(7);
    expect(districtOn(info, '2020-06-01')).toBeUndefined();
  });
});

describe('sessionsToTry', () => {
  it('returns only the known session when provided', () => {
    expect(sessionsToTry('119', '1')).toEqual([1]);
    expect(sessionsToTry('119', '2')).toEqual([2]);
  });

  it('returns both sessions when the session is unknown', () => {
    const sessions = sessionsToTry('119');
    expect(sessions).toHaveLength(2);
    expect(sessions).toEqual(expect.arrayContaining([1, 2]));
  });

  it.each([
    ['2025-06-01', [1, 2]],
    ['2026-12-30', [2, 1]],
    ['2027-01-02', [2, 1]], // the 119th's last days, and every day after it
    ['2027-06-01', [2, 1]],
  ])('on %s tries the 119th’s newest session first', (day, expected) => {
    jest.useFakeTimers({ now: new Date(`${day}T12:00:00Z`) });
    expect(sessionsToTry('119')).toEqual(expected);
    jest.useRealTimers();
  });

  it('falls back to [1, 2] for a malformed congress', () => {
    expect(sessionsToTry('not-a-congress')).toEqual([1, 2]);
  });
});

describe('senateRollAbsentFromMenu', () => {
  const now = new Date('2026-10-07T12:00:00Z');
  const entry = (n: number) => ({ n, d: '2026-01-01', q: 'On the Motion', r: 'Agreed to', i: '' });
  const menu = (sessions: SenateVoteMenu['sessions'], updatedAt = '2026-10-07T08:15:00Z') => ({
    congress: 119,
    sessions,
    updatedAt,
  });

  it('is false for a roll the menu lists', () => {
    expect(senateRollAbsentFromMenu(menu({ '2': [entry(1), entry(2)] }), 2, [2], now)).toBe(false);
  });

  it('is true for a number below the latest that the menu skips', () => {
    expect(senateRollAbsentFromMenu(menu({ '2': [entry(1), entry(3)] }), 2, [2], now)).toBe(true);
  });

  it('is false just above the latest: it may have been cast since the sync', () => {
    expect(senateRollAbsentFromMenu(menu({ '2': [entry(500)] }), 550, [2], now)).toBe(false);
  });

  it('is true far beyond anything the Senate could cast since the sync', () => {
    expect(senateRollAbsentFromMenu(menu({ '2': [entry(500)] }), 9999, [2], now)).toBe(true);
  });

  it('widens the headroom when the menu is days old', () => {
    const stale = menu({ '2': [entry(500)] }, '2026-10-01T08:15:00Z');
    expect(senateRollAbsentFromMenu(stale, 1000, [2], now)).toBe(false);
  });

  it('proves nothing for a session the menu does not carry', () => {
    expect(senateRollAbsentFromMenu(menu({ '2': [entry(500)] }), 9999, [2, 1], now)).toBe(false);
  });

  it('treats a session that has not started as empty', () => {
    const before = new Date('2025-06-01T12:00:00Z');
    const m = menu({ '1': [entry(300)] }, '2025-06-01T08:15:00Z');
    expect(senateRollAbsentFromMenu(m, 5, [2], before)).toBe(true);
  });

  it('is false when the sync time is unreadable', () => {
    expect(senateRollAbsentFromMenu(menu({ '2': [entry(1)] }, 'bad'), 9999, [2], now)).toBe(false);
  });

  describe('with the Congressional Record count (senate.gov mirror stopped 2026-10-23)', () => {
    // The live case on 2026-10-30: menu last synced Oct 22, newest roll 256;
    // the Record check read every issue through Oct 29 and counts 256.
    const oct30 = new Date('2026-10-30T17:00:00Z');
    const synced = menu({ '2': [entry(255), entry(256)] }, '2026-10-22T13:50:10.743Z');
    const record = { totals: { '2': 256 }, throughDate: '2026-10-29' };

    it('proves a roll beyond the count plus a day of votes absent', () => {
      expect(senateRollAbsentFromMenu(synced, 600, [2], oct30, record)).toBe(true);
      // Without the Record count, eight days since the sync leave room for 800 more.
      expect(senateRollAbsentFromMenu(synced, 600, [2], oct30)).toBe(false);
    });

    it('keeps room for votes held since the newest issue read', () => {
      expect(senateRollAbsentFromMenu(synced, 300, [2], oct30, record)).toBe(false);
    });

    it('never calls a roll the Record counts absent, even if we lack it', () => {
      const ahead = { totals: { '2': 258 }, throughDate: '2026-11-09' };
      const nov10 = new Date('2026-11-10T17:00:00Z');
      expect(senateRollAbsentFromMenu(synced, 258, [2], nov10, ahead)).toBe(false);
      expect(senateRollAbsentFromMenu(synced, 9999, [2], nov10, ahead)).toBe(true);
    });
  });
});

describe('lookupVote', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  const status = (code: number) => ({ ok: code < 400, status: code, json: async () => ({}) });

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it.each(['nonsense', 'house-119-1-0', 'senate-200-1-1', 'house-150-5'])(
    'is not_found for %s without any upstream call',
    async id => {
      expect(await lookupVote(id, new Date('2026-10-07T12:00:00Z'))).toEqual({
        status: 'not_found',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it('is not_found when Congress.gov 404s every session of a House roll', async () => {
    fetchMock.mockResolvedValue(status(404));
    expect(await lookupVote('house-119-99999')).toEqual({ status: 'not_found' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is unavailable when Congress.gov fails, never not_found', async () => {
    fetchMock.mockResolvedValueOnce(status(503)).mockResolvedValueOnce(status(404));
    expect(await lookupVote('house-119-99999')).toEqual({ status: 'unavailable' });
  });

  it('reads member positions from indented Clerk XML', async () => {
    // Clerk EVS XML puts each tag on its own indented line.
    const clerkXml = `<?xml version="1.0" encoding="utf-8"?>
<rollcall-vote>
  <vote-data>
    <recorded-vote>
      <legislator name-id="A000370" sort-field="Adams" unaccented-name="Adams" party="D" state="NC" role="legislator">Adams</legislator>
      <vote>Nay</vote>
    </recorded-vote>
    <recorded-vote>
      <legislator name-id="A000055" sort-field="Aderholt" unaccented-name="Aderholt" party="R" state="AL" role="legislator">Aderholt</legislator>
      <vote>Yea</vote>
    </recorded-vote>
  </vote-data>
</rollcall-vote>`;
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          houseRollCallVote: {
            startDate: '2025-05-22T06:00:00-04:00',
            result: 'Passed',
            voteQuestion: 'On Passage',
            sourceDataURL: 'https://clerk.house.gov/evs/2025/roll145.xml',
            votePartyTotal: [],
          },
        }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => clerkXml });

    const lookup = await lookupVote('house-119-1-145');
    expect(lookup.status).toBe('found');
    const members = lookup.status === 'found' ? lookup.vote.members : [];
    expect(members.map(m => [m.bioguideId, m.position])).toEqual([
      ['A000370', 'Nay'],
      ['A000055', 'Yea'],
    ]);
  });

  it('gives each member the party and district they had on the day of the vote', async () => {
    // Kevin Kiley (K000401) left the Republican Party on March 9, 2026.
    const kileyOn = async (startDate: string, party: string) => {
      fetchMock
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            houseRollCallVote: {
              startDate,
              voteQuestion: 'On Passage',
              sourceDataURL: 'https://clerk.house.gov/evs/roll.xml',
            },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          text: async () =>
            `<recorded-vote><legislator name-id="K000401"${party} state="CA">Kiley (CA)</legislator><vote>Yea</vote></recorded-vote>`,
        });
      const lookup = await lookupVote('house-119-1-100');
      return lookup.status === 'found' ? lookup.vote.members[0] : undefined;
    };

    const before = await kileyOn('2025-04-10T10:00:00-04:00', ' party="R"');
    expect(before).toMatchObject({ party: 'R', district: '3', fullName: 'Kevin Kiley' });
    expect(before).not.toHaveProperty('partyRecorded');
    expect(await kileyOn('2026-09-15T10:00:00-04:00', ' party="I"')).toMatchObject({ party: 'I' });
    // The Clerk left the party out: today's is the only one we have.
    expect((await kileyOn('2026-09-15T10:00:00-04:00', ''))?.party).toBe('I');
  });

  it('reads a Speaker election as candidate totals and names, not missed votes', async () => {
    const cast = (id: string, vote: string) =>
      `<recorded-vote><legislator name-id="${id}" party="R" state="LA">X</legislator><vote>${vote}</vote></recorded-vote>`;
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          houseRollCallVote: {
            result: 'Johnson (LA)',
            voteQuestion: 'Election of the Speaker',
            sourceDataURL: 'https://clerk.house.gov/evs/2025/roll002.xml',
            votePartyTotal: [
              { candidate: 'Jeffries', total: 1 },
              { candidate: 'Johnson (LA)', total: 2 },
            ],
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          cast('A000001', 'Johnson (LA)') +
          cast('A000002', 'Johnson (LA)') +
          cast('A000003', 'Jeffries') +
          cast('A000004', 'Present') +
          cast('A000005', 'Not Voting'),
      });

    const lookup = await lookupVote('house-119-1-2');
    const vote = lookup.status === 'found' ? lookup.vote : null;
    expect(vote).toMatchObject({ yeas: 0, nays: 0, present: 1, absent: 1, totalVotes: 5 });
    expect(vote?.candidates).toEqual([
      { name: 'Johnson (LA)', votes: 2 },
      { name: 'Jeffries', votes: 1 },
    ]);
    expect(vote?.members.map(m => m.votedFor ?? m.position)).toEqual([
      'Johnson (LA)',
      'Johnson (LA)',
      'Jeffries',
      'Present',
      'Not Voting',
    ]);
  });

  it('is unavailable when the House request times out', async () => {
    fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    expect(await lookupVote('house-119-1-100')).toEqual({ status: 'unavailable' });
  });
});
