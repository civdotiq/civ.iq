/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { longDate } from '@/lib/seo/answer-first';

/**
 * Says that a House seat comes from the Clerk's unofficial list, shown while
 * the congressional roster catches up with the new Congress.
 */
export function ClerkListNote({
  source,
  published,
  children,
}: {
  source: string;
  published: string;
  children?: string;
}) {
  return (
    <p className="text-sm text-gray-600">
      {children ? `${children} ` : null}
      Source:{' '}
      <a href={source} className="text-civiq-blue underline">
        House Clerk’s unofficial list
      </a>
      , {longDate(published)}.
    </p>
  );
}
