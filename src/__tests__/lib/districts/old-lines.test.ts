/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { oldLinesNote } from '@/lib/districts/old-lines';

const BEFORE = new Date('2027-01-03T16:59:59Z');
const AFTER = new Date('2027-01-03T17:00:00Z');

describe('oldLinesNote', () => {
  it('warns about a redrawn seat only once the new lines are in force', () => {
    expect(oldLinesNote('TX-37', undefined, BEFORE)).toBeNull();
    expect(oldLinesNote('tx-37', undefined, AFTER)).toBe(
      'Texas’s congressional districts changed on January 3, 2027. The Census figures, counties and cities shown here still describe the old TX-37.'
    );
  });

  it('says nothing about an unchanged state or a whole state', () => {
    expect(oldLinesNote('MI-13', undefined, AFTER)).toBeNull();
    expect(oldLinesNote('TX-STATE', undefined, AFTER)).toBeNull();
  });
});
