/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Unified Geocode Result Type
 * Shared type for the unified geocoding response that returns all districts and representatives
 */

import type { IncomingHouseMember } from '@/lib/data-sources/members-elect';
import type { StateMember, StateSeat } from '@/services/lookup/resolve-representatives.service';

export interface UnifiedGeocodeResult {
  success: boolean;
  matchedAddress?: string;
  coordinates?: {
    lat: number;
    lon: number;
  };
  districts?: {
    federal: {
      state: string;
      district: string;
      districtId: string;
    };
    stateSenate?: {
      number: string;
      name: string;
    };
    stateHouse?: {
      number: string;
      name: string;
    };
  };
  /**
   * The 120th-Congress district on the Nov 3, 2026 ballot (CD120 corpus).
   * `districts.federal` stays the current (119th Congress) answer; in the ten
   * states redrawn for 2026 the two differ, and `note` explains the split.
   * Absent when the corpus was unavailable or no coordinates were resolved.
   */
  ballotDistrict2026?: {
    cdSession: '120';
    state: string;
    district: string;
    districtId: string;
    name: string;
    differsFromCurrent: boolean;
    note?: string;
  };
  /** Who takes the House seat on January 3, 2027; absent from then on, or when unknown. */
  incomingHouse?: IncomingHouseMember;
  federalRepresentatives?: Array<{
    bioguideId: string;
    name: string;
    party: string;
    state: string;
    district?: string;
    chamber: 'House' | 'Senate';
    title: string;
    phone?: string;
    website?: string;
    contactForm?: string;
    imageUrl?: string;
    /** Their term has ended; the roster doesn't yet show who holds the seat. */
    termEnded?: boolean;
    /** The seat comes from the House Clerk's unofficial list; the roster hasn't caught up. */
    fromClerkList?: { source: string; published: string };
  }>;
  stateLegislators?: {
    senator?: {
      id: string;
      name: string;
      party: string;
      district: string;
      chamber: 'upper';
      image?: string;
      email?: string;
      phone?: string;
      website?: string;
    };
    representative?: {
      id: string;
      name: string;
      party: string;
      district: string;
      chamber: 'lower';
      image?: string;
      email?: string;
      phone?: string;
      website?: string;
    };
    /** Every upper-bucket member for the address, at-large members last. */
    senators?: StateMember[];
    /** Every lower-bucket member for the address, at-large members last. */
    representatives?: StateMember[];
  };
  /** Per Census district: how it maps to the legislature and who holds it. */
  stateSeats?: StateSeat[];
  error?: {
    code: string;
    message: string;
    userMessage?: string;
  };
}
