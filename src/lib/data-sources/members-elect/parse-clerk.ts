/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Parse the House Clerk's unofficial member-elect list for the 120th Congress.
 * Any surprise throws: a sync must fail rather than write a partial list.
 */

import { XMLParser } from 'fast-xml-parser';
import { STATE_FIPS_TO_CODE } from '@/lib/data/us-states';

export interface MemberElect {
  bioguideId: string;
  name: string;
  /** As the Clerk codes it: "D", "R" or "I". */
  party: string;
  /** The last Congress they served in; null when they have never served. */
  priorCongress: number | null;
}

export interface MembersElectFile {
  source: string;
  /** The Clerk's own publish date, YYYY-MM-DD. */
  published: string;
  /** Keyed by district id: "LA-04", "AK-AL", "DC-AL". */
  seats: Record<string, MemberElect>;
}

/** 435 districts, five delegates and Puerto Rico's Resident Commissioner. */
const HOUSE_SEATS = 441;

/** The Clerk codes American Samoa AQ; the rest of the site uses AS. */
const CLERK_STATE_CODES: Record<string, string> = { AQ: 'AS' };

const USPS_CODES = new Set<string>(Object.values(STATE_FIPS_TO_CODE));

type Row = Record<string, unknown>;

function text(row: Row | undefined, key: string): string {
  const value = row?.[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** "Jerry L. Carl" reads "Jerry Carl"; "J. French Hill" keeps its middle name. */
function displayName(info: Row): string {
  const middle = text(info, 'middlename');
  const parts = [text(info, 'firstname'), /^[A-Z]\.?$/.test(middle) ? '' : middle];
  return [...parts, text(info, 'lastname')].filter(Boolean).join(' ');
}

export function parseMembersElect(xml: string, source: string): MembersElectFile {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@',
    parseTagValue: false,
    isArray: name => name === 'member',
  });
  const root = (parser.parse(xml) as { MemberData?: Row }).MemberData;
  const congress = text(root?.['title-info'] as Row | undefined, 'congress-num');
  if (congress !== '120') throw new Error(`Expected the 120th Congress, got "${congress}"`);

  const publishedMs = Date.parse(`${text(root, '@publish-date')} UTC`);
  if (Number.isNaN(publishedMs)) throw new Error('The list has no readable publish date');

  const seats: Record<string, MemberElect> = {};
  for (const member of ((root?.members as Row | undefined)?.member ?? []) as Row[]) {
    const code = text(member, 'statedistrict');
    const match = /^([A-Z]{2})(\d{2})$/.exec(code);
    const state = match?.[1] ? (CLERK_STATE_CODES[match[1]] ?? match[1]) : '';
    if (!match || !USPS_CODES.has(state)) throw new Error(`Unknown seat "${code}"`);
    const seat = `${state}-${match[2] === '00' ? 'AL' : match[2]}`;
    if (seats[seat]) throw new Error(`Seat ${seat} is listed twice`);

    const info = (member['member-info'] ?? {}) as Row;
    const bioguideId = text(info, 'bioguideID');
    const name = displayName(info);
    const party = text(info, 'party');
    if (!/^[A-Z]\d{6}$/.test(bioguideId) || !name || !party) {
      throw new Error(`Seat ${seat} is missing a name, party or Bioguide ID`);
    }
    seats[seat] = {
      bioguideId,
      name,
      party,
      priorCongress: Number(text(info, 'prior-congress')) || null,
    };
  }

  const count = Object.keys(seats).length;
  if (count !== HOUSE_SEATS) throw new Error(`Expected ${HOUSE_SEATS} seats, got ${count}`);
  return { source, published: new Date(publishedMs).toISOString().slice(0, 10), seats };
}
