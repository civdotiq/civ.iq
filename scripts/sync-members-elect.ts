/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * Build src/data/members-elect-120.json from the House Clerk's unofficial
 * member-elect list. The Clerk may revise the list before January 3, 2027;
 * rerun this to pick up a revision. Any parse failure exits non-zero and
 * writes nothing.
 *
 * Usage:
 *   npx tsx scripts/sync-members-elect.ts
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseMembersElect } from '../src/lib/data-sources/members-elect/parse-clerk';

const SOURCE = 'https://clerk.house.gov/xml/lists/unofficial-120-member-elect-data.xml';
const OUT_PATH = resolve(process.cwd(), 'src/data/members-elect-120.json');

async function main(): Promise<void> {
  const response = await fetch(SOURCE, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Clerk returned ${response.status}`);
  const file = parseMembersElect(await response.text(), SOURCE);
  writeFileSync(OUT_PATH, `${JSON.stringify(file, null, 2)}\n`);
  process.stdout.write(
    `Wrote ${Object.keys(file.seats).length} seats, published ${file.published}\n`
  );
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
