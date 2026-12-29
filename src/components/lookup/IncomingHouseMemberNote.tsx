/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * What changes for one address when the 120th Congress convenes: who takes
 * its House seat, and whether the address moves to another district. Shown
 * until noon ET on January 3, 2027; the API stops sending `incoming` then.
 */

import Link from 'next/link';
import { buildRepresentativeUrl } from '@/lib/helpers/url-builders';
import { getPartyTextClass } from '@/lib/party-colors';
import { partyAdjective } from '@/lib/party-label';
import type { IncomingHouseMember } from '@/lib/data-sources/members-elect';

interface IncomingHouseMemberNoteProps {
  incoming: IncomingHouseMember;
  /** Today's House member or delegate; undefined when the seat is vacant. */
  current?: { bioguideId: string; name: string };
  /** Today's district id when the address moves to a different one. */
  movesFrom?: string;
  /** "representative", "delegate" or "resident commissioner". */
  role: string;
}

function longDate(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

function DistrictLink({ id }: { id: string }) {
  return (
    <Link href={`/districts/${id}`} className="text-civiq-blue hover:underline">
      {id}
    </Link>
  );
}

export function IncomingHouseMemberNote({
  incoming,
  current,
  movesFrom,
  role,
}: IncomingHouseMemberNoteProps) {
  const stays = current?.bioguideId === incoming.bioguideId;
  // New members have no profile page until they are sworn in.
  const name = incoming.servingNow ? (
    <Link
      href={buildRepresentativeUrl(incoming.bioguideId)}
      className="font-semibold text-civiq-blue hover:underline"
    >
      {incoming.name}
    </Link>
  ) : (
    <span className="font-semibold">{incoming.name}</span>
  );
  const background = incoming.servingNow
    ? 'already in the House'
    : incoming.servedBefore
      ? 'served in the House before'
      : 'new to the House';

  return (
    <div className="mt-3 border-2 border-gray-300 p-3 text-sm text-gray-900">
      <h4 className="text-base font-semibold">From noon Eastern on January 3, 2027</h4>
      {movesFrom && (
        <p className="mt-1">
          New district lines move this address from <DistrictLink id={movesFrom} /> to{' '}
          <DistrictLink id={incoming.districtId} />.
        </p>
      )}
      <p className="mt-1">
        {stays ? (
          <>
            {name} stays your {role}.
          </>
        ) : (
          <>
            {name} (
            <span className={getPartyTextClass(incoming.party)}>
              {partyAdjective(incoming.party)}
            </span>
            , {background}) becomes your {role}
            {current
              ? movesFrom
                ? ` instead of ${current.name}`
                : `, replacing ${current.name}`
              : null}
            .
          </>
        )}
      </p>
      <p className="mt-2 text-xs text-gray-600">
        House only; Senate changes are not shown here. Source:{' '}
        <a href={incoming.source} className="text-civiq-blue underline">
          House Clerk’s unofficial list
        </a>
        , {longDate(incoming.published)}.
      </p>
    </div>
  );
}
