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
