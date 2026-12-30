/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/** Told how many roll calls loaded when that is fewer than were asked for. */
export type OnIncompleteVotes = (loaded: number, wanted: number) => void;

/** A sample may miss this share of its roll calls and still be worth keeping. */
const SAMPLE_MAY_MISS = 0.1;

/**
 * Tells a list that failed to load from a member who has no votes: both arrive
 * as an empty list. Pass `onIncomplete` to `getHouseMemberVotes`, then ask.
 */
export function trackVoteLoad() {
  let missing = 0;
  return {
    onIncomplete: ((loaded, wanted) => {
      missing = Math.max(missing, wanted > 0 ? 1 - loaded / wanted : 1);
    }) as OnIncompleteVotes,
    /** Every roll call loaded. Lists shown as "the latest votes" need this to be saved. */
    isComplete: () => missing === 0,
    /** Enough loaded for a statistic over many votes. */
    isUsableSample: () => missing <= SAMPLE_MAY_MISS,
  };
}
