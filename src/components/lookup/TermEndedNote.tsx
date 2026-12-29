/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

/**
 * For a member whose recorded term ended as the new Congress convened. They may
 * have been re-elected or replaced; the roster doesn't say yet.
 */
export function TermEndedNote({ className = '' }: { className?: string }) {
  return (
    <p className={`border-l-4 border-amber-600 bg-amber-50 p-2 text-sm text-gray-900 ${className}`}>
      This term ended on January 3. Our records don’t yet show who holds the seat now.
    </p>
  );
}
