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
import yaml from 'js-yaml';
import type { CongressLegislator } from '../src/features/representatives/services/congress.service';
import { parseMembersElect } from '../src/lib/data-sources/members-elect/parse-clerk';

const SOURCE = 'https://clerk.house.gov/xml/lists/unofficial-120-member-elect-data.xml';
const OUT_PATH = resolve(process.cwd(), 'src/data/members-elect-120.json');

const ROSTER = 'https://unitedstates.github.io/congress-legislators';

async function roster(file: string): Promise<CongressLegislator[]> {
  const response = await fetch(`${ROSTER}/${file}`, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
  const parsed = yaml.load(await response.text());
  if (!Array.isArray(parsed)) throw new Error(`${file}: expected a list`);
  return parsed as CongressLegislator[];
}

async function main(): Promise<void> {
  const response = await fetch(SOURCE, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Clerk returned ${response.status}`);
  const list = parseMembersElect(await response.text(), SOURCE);

  // Members-elect with earlier service who hold no seat today.
  const [current, historical] = await Promise.all([
    roster('legislators-current.yaml'),
    roster('legislators-historical.yaml'),
  ]);
  const sitting = new Set(current.map(l => l.id.bioguide));
  const former = new Map(historical.map(l => [l.id.bioguide, l]));
  const returning: Record<string, CongressLegislator> = {};
  for (const elect of Object.values(list.seats)) {
    if (sitting.has(elect.bioguideId)) continue;
    const record = former.get(elect.bioguideId);
    if (record) returning[elect.bioguideId] = record;
    else if (elect.priorCongress !== null) {
      throw new Error(`${elect.name} served before but has no earlier record`);
    }
  }
  const file = { ...list, returning };
  writeFileSync(OUT_PATH, `${JSON.stringify(file, null, 2)}\n`);
  process.stdout.write(
    `Wrote ${Object.keys(file.seats).length} seats, published ${file.published}\n`
  );
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
