/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { NextRequest, NextResponse } from 'next/server';
import logger from '@/lib/logging/simple-logger';
import { getAllEnhancedRepresentatives } from '@/features/representatives/services/congress.service';
import { congressStatistics, type CongressStatistics } from '@/lib/data/congress-statistics';

export const dynamic = 'force-dynamic';

/**
 * Counts of the sitting Congress, taken from the current member roster. The
 * address keeps its original "119th" so existing callers don't break.
 */

// Response interface for Congress statistics
interface CongressStatsResponse {
  success: boolean;
  statistics?: CongressStatistics;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
  metadata: {
    timestamp: string;
    dataSource: string;
    cacheable: boolean;
    processingTime?: number;
  };
}

export async function GET(request: NextRequest) {
  const startTime = Date.now();

  try {
    // Check for optional chamber filter
    const { searchParams } = request.nextUrl;
    const chamber = searchParams.get('chamber'); // 'house', 'senate', or null for all

    const roster = await getAllEnhancedRepresentatives();
    if (roster.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: {
            code: 'ROSTER_UNAVAILABLE',
            message: 'The member roster could not be read. Try again shortly.',
          },
          metadata: {
            timestamp: new Date().toISOString(),
            dataSource: 'congress-legislators',
            cacheable: false,
            processingTime: Date.now() - startTime,
          },
        } as CongressStatsResponse,
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    let responseStats = congressStatistics(roster);

    // Apply chamber filter if specified
    if (chamber && chamber !== 'all') {
      const chamberLower = chamber.toLowerCase();
      if (chamberLower === 'house' || chamberLower === 'senate') {
        responseStats = {
          ...responseStats,
          total: {
            members: responseStats.total[chamberLower],
            house: responseStats.total.house,
            senate: responseStats.total.senate,
          },
          byParty: {
            democrat: {
              ...responseStats.byParty.democrat,
              total: responseStats.byParty.democrat[chamberLower],
            },
            republican: {
              ...responseStats.byParty.republican,
              total: responseStats.byParty.republican[chamberLower],
            },
            independent: {
              ...responseStats.byParty.independent,
              total: responseStats.byParty.independent[chamberLower],
            },
          },
        };
      }
    }

    logger.info('Statistics served successfully', {
      totalMembers: responseStats.total.members,
      chamber: chamber || 'all',
    });

    const response: CongressStatsResponse = {
      success: true,
      statistics: responseStats,
      metadata: {
        timestamp: new Date().toISOString(),
        dataSource: 'congress-legislators',
        cacheable: true,
        processingTime: Date.now() - startTime,
      },
    };

    // The roster is itself cached; an hour keeps the page fast
    return NextResponse.json(response, {
      status: 200,
      headers: {
        'Cache-Control': 'public, max-age=3600, stale-while-revalidate=7200',
      },
    });
  } catch (error) {
    logger.error('Error serving Congress statistics:', error);

    return NextResponse.json(
      {
        success: false,
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to serve Congress statistics',
          details: process.env.NODE_ENV === 'development' ? error : undefined,
        },
        metadata: {
          timestamp: new Date().toISOString(),
          dataSource: 'congress-legislators',
          cacheable: false,
          processingTime: Date.now() - startTime,
        },
      } as CongressStatsResponse,
      { status: 500 }
    );
  }
}
