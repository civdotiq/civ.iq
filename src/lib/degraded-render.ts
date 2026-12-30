/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { unstable_cache } from 'next/cache';

/**
 * A page drawn while a source was failing must not be served for its full hour.
 * Next keeps the lowest revalidate seen during a render, so reading this entry
 * shortens just that render's life to five minutes.
 */
export const markDegradedRender = unstable_cache(async () => true, ['degraded-render'], {
  revalidate: 300,
});
