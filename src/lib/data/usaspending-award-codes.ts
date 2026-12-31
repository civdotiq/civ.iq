/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * USASpending award type codes, one list per group. A request may only name
 * codes from one group (HTTP 422 otherwise).
 *
 * Grants carry two generations of codes: '02'-'05' until fiscal year 2026 and
 * 'F001'/'F002' since fiscal year 2027. Asking for the old ones alone returns
 * an empty list, not an error, so every district looked like it had no grants.
 * Source: https://api.usaspending.gov/api/v2/references/award_types/
 */
export const CONTRACT_AWARD_CODES = ['A', 'B', 'C', 'D'];
export const GRANT_AWARD_CODES = ['02', '03', '04', '05', 'F001', 'F002'];
export const IDV_CODES = [
  'IDV_A',
  'IDV_B',
  'IDV_B_A',
  'IDV_B_B',
  'IDV_B_C',
  'IDV_C',
  'IDV_D',
  'IDV_E',
];
export const DIRECT_PAYMENT_AWARD_CODES = ['06', '10', 'F006', 'F007'];
export const LOAN_AWARD_CODES = ['07', '08', 'F003', 'F004'];
export const OTHER_ASSISTANCE_AWARD_CODES = ['09', '11', '-1', 'F005', 'F008', 'F009', 'F010'];

/**
 * Defense contracts reach USASpending about 90 days late, so the department's
 * fiscal-year-to-date figure reads far too low without saying so.
 */
export function defenseDelayNote(agencies: Array<{ name: string }>): string | null {
  return agencies.some(a => a.name === 'Department of Defense')
    ? 'Defense Department contracts are published about 90 days late, so its figure is incomplete.'
    : null;
}
