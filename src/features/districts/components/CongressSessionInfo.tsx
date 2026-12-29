'use client';

/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import {
  congressLabel,
  congressOrdinal,
  currentCongressYears,
  getCurrentCongressNumber,
} from '@/lib/data/congressional-constants';
import { Calendar, Users, MapPin, ExternalLink } from 'lucide-react';

/**
 * Congress Session Information Component
 * Displays contextual information about the current congressional
 * session, worked out from the calendar.
 */
export default function CongressSessionInfo() {
  const congress = getCurrentCongressNumber();
  const { start, end } = currentCongressYears();
  const congressInfo = {
    session: congressLabel(congress),
    period: `${start}–${end}`,
    startDate: `January 3, ${start}`,
    endDate: `January 3, ${end}`,
    type: 'Current Legislative Session',
    totalDistricts: 435,
    description: `Current meeting of the U.S. legislature following the ${start - 1} elections`,
  };

  return (
    <div className="bg-gradient-to-r from-civiq-blue/10 to-indigo-50 border border-civiq-blue p-4 mb-6">
      <div className="flex items-start justify-between">
        <div className="flex-1">
          <div className="flex items-center gap-2 mb-2">
            <Users className="w-5 h-5 text-civiq-blue" />
            <h3 className="text-lg font-semibold text-civiq-blue">
              {congressInfo.session} ({congressInfo.period})
            </h3>
            <span className="px-2 py-1 bg-civiq-green/10 text-civiq-green text-xs font-medium">
              Current
            </span>
          </div>

          <p className="text-sm text-civiq-blue mb-3">{congressInfo.description}</p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-sm">
            <div className="flex items-center gap-2">
              <Calendar className="w-4 h-4 text-civiq-blue" />
              <div>
                <span className="font-medium text-civiq-blue">Session Period</span>
                <p className="text-civiq-blue">
                  {congressInfo.startDate} - {congressInfo.endDate}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <MapPin className="w-4 h-4 text-civiq-blue" />
              <div>
                <span className="font-medium text-civiq-blue">Districts</span>
                <p className="text-civiq-blue">{congressInfo.totalDistricts} House districts</p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <ExternalLink className="w-4 h-4 text-civiq-blue" />
              <div>
                <span className="font-medium text-civiq-blue">Source</span>
                <a
                  href={`https://en.wikipedia.org/wiki/${congressOrdinal(congress)}_United_States_Congress`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-civiq-blue hover:text-civiq-blue hover:underline"
                >
                  Wikipedia
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
