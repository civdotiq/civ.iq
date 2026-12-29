/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

export interface PartyCounts {
  democrats: number;
  republicans: number;
  independents: number;
}

/** Voting members of one chamber by party, from the roster; null when it is empty. */
export function chamberPartyCounts(
  roster: ReadonlyArray<{ chamber: string; party: string; votingMember: boolean }>,
  chamber: 'House' | 'Senate'
): PartyCounts | null {
  const members = roster.filter(r => r.chamber === chamber && r.votingMember);
  if (members.length === 0) return null;
  const democrats = members.filter(r => r.party.startsWith('Democrat')).length;
  const republicans = members.filter(r => r.party.startsWith('Republican')).length;
  return { democrats, republicans, independents: members.length - democrats - republicans };
}
