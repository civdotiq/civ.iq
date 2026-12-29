/**
 * Copyright (c) 2019-2026 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import {
  parseBillSlug,
  billLinkTarget,
  isValidFederalRegisterDocumentNumber,
  isValidFecCommitteeId,
  isCongressionalSystemCode,
} from '@/lib/data/route-slugs';
import { getCurrentCongressNumber } from '@/lib/data/congressional-constants';

describe('parseBillSlug', () => {
  describe('canonical shape', () => {
    it('accepts `<congress>-<type>-<number>` (lowercase)', () => {
      expect(parseBillSlug('119-hr-7682')).toEqual({
        kind: 'canonical',
        canonical: '119-hr-7682',
      });
    });

    it('treats uppercase canonical shape as recoverable, not canonical', () => {
      expect(parseBillSlug('119-HR-7682')).toEqual({
        kind: 'recoverable',
        canonical: '119-hr-7682',
      });
    });

    it('accepts all recognized bill types', () => {
      for (const type of ['hr', 's', 'hres', 'sres', 'hjres', 'sjres', 'hconres', 'sconres']) {
        const result = parseBillSlug(`119-${type}-1`);
        expect(result.kind).toBe('canonical');
      }
    });

    it('rejects unknown bill types', () => {
      expect(parseBillSlug('119-xyz-1')).toEqual({ kind: 'invalid' });
    });
  });

  describe('recoverable shapes', () => {
    const currentCongress = String(getCurrentCongressNumber());

    it('recovers `<type>-<number>` by assuming current Congress', () => {
      expect(parseBillSlug('hr-7682')).toEqual({
        kind: 'recoverable',
        canonical: `${currentCongress}-hr-7682`,
      });
    });

    it('recovers `<TYPE><number>` (no dashes, uppercase)', () => {
      expect(parseBillSlug('HR7682')).toEqual({
        kind: 'recoverable',
        canonical: `${currentCongress}-hr-7682`,
      });
    });

    it('recovers `<type><number>-<congress>`', () => {
      expect(parseBillSlug('hr7682-119')).toEqual({
        kind: 'recoverable',
        canonical: '119-hr-7682',
      });
    });
  });

  describe('invalid inputs', () => {
    it.each([
      ['empty string', ''],
      ['garbage', 'not-a-bill'],
      ['trailing slash', 'hr-7682/'],
      ['zero number', 'hr-0'],
      ['letters in number', 'hr-abc'],
      ['negative sign', '-hr-7682'],
      ['unknown suffix', '119-hr-7682-extra'],
      ['earlier Congress', '114-hr-2029'],
      ['earlier Congress, type-first', 'hr2029-114'],
      ['future Congress', '125-hr-1'],
    ])('rejects %s', (_label, slug) => {
      expect(parseBillSlug(slug)).toEqual({ kind: 'invalid' });
    });
  });
});

describe('billLinkTarget', () => {
  it('links a served bill to its CIV.IQ page', () => {
    expect(billLinkTarget('119-hr-22')).toEqual({ href: '/bill/119-hr-22', external: false });
  });

  it('links an earlier-Congress bill out to Congress.gov', () => {
    expect(billLinkTarget('118-hr-8281')).toEqual({
      href: 'https://www.congress.gov/bill/118th-congress/house-bill/8281',
      external: true,
    });
    expect(billLinkTarget('102-sconres-3')).toEqual({
      href: 'https://www.congress.gov/bill/102nd-congress/senate-concurrent-resolution/3',
      external: true,
    });
  });

  it('returns null for ids that do not name a bill', () => {
    expect(billLinkTarget('119-unknown-Unknown')).toBeNull();
    expect(billLinkTarget('118-xyz-1')).toBeNull();
  });
});

describe('isValidFederalRegisterDocumentNumber', () => {
  it.each(['2024-12345', '2026-123456', '1995-00001'])('accepts %s', id => {
    expect(isValidFederalRegisterDocumentNumber(id)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['year-only', '2024'],
    ['short year', '24-12345'],
    ['short suffix', '2024-123'],
    ['long suffix', '2024-1234567'],
    ['letters', 'abc-12345'],
  ])('rejects %s', (_label, id) => {
    expect(isValidFederalRegisterDocumentNumber(id)).toBe(false);
  });
});

describe('isValidFecCommitteeId', () => {
  it('accepts C followed by exactly 8 digits', () => {
    expect(isValidFecCommitteeId('C00401224')).toBe(true);
  });

  it.each([
    ['too short', 'C1234'],
    ['too long', 'C123456789'],
    ['lowercase c', 'c00401224'],
    ['congressional systemCode', 'HSBA'],
    ['empty', ''],
  ])('rejects %s', (_label, id) => {
    expect(isValidFecCommitteeId(id)).toBe(false);
  });
});

describe('isCongressionalSystemCode', () => {
  it.each([
    ['House 4-letter', 'HSBA'],
    ['Senate 4-letter', 'SSJU'],
    ['Joint 4-letter', 'JSEC'],
    ['House subcommittee', 'HSBA16'],
    ['Senate subcommittee', 'SSJU05'],
  ])('accepts %s (%s)', (_label, code) => {
    expect(isCongressionalSystemCode(code)).toBe(true);
  });

  it.each([
    ['FEC committee id', 'C00401224'],
    ['lowercase', 'hsba'],
    ['3 letters', 'HSB'],
    ['5 letters no digits', 'HSBAX'],
    ['wrong first letter', 'ASBA'],
    ['only digits', '1234'],
    ['single-digit subcommittee', 'HSBA1'],
    ['3-digit subcommittee', 'HSBA123'],
    ['empty', ''],
  ])('rejects %s (%s)', (_label, code) => {
    expect(isCongressionalSystemCode(code)).toBe(false);
  });
});
