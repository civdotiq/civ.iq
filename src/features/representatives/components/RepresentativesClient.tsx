'use client';

/**
 * Copyright (c) 2019-2025 Mark Sandford
 * Licensed under the Apache License, Version 2.0. See LICENSE and NOTICE files.
 */

import { useState, useCallback, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { Representative } from '@/features/representatives/services/congress-api';
import { SearchForm } from './SearchForm';
import { RepresentativeGrid } from './RepresentativeGrid';
import { ErrorState } from '@/components/shared/ui/DataQualityIndicator';
import CongressHeader from './CongressHeader';
import { AddressPrompt } from './AddressPrompt';
import { DistrictHeader } from '@/components/DistrictHeader';
import { RedistrictingNote } from '@/components/RedistrictingNote';
import { DistrictInfo } from '@/lib/multi-district/detection';
import { FilterState } from '@/types/filters';
import logger from '@/lib/logging/simple-logger';
import { foldForSearch } from '@/lib/utils/fold-for-search';
import { classifySearchInput, extractZip5 } from '@/features/representatives/utils/search-input';

// Dynamic imports for heavy components
const FilterSidebar = dynamic(
  () => import('./FilterSidebar').then(mod => ({ default: mod.FilterSidebar })),
  {
    loading: () => <div className="w-64 h-96 bg-gray-50 animate-pulse"></div>,
  }
);

interface RepresentativesClientProps {
  initialRepresentatives: Representative[];
  compareIds: string[];
  initialFilters?: {
    chamber?: string;
    party?: string;
    state?: string;
  };
}

// New simplified search state interface
interface SearchState {
  isLoading: boolean;
  error: string | null;
  zipCode: string | null;
  isMultiDistrict: boolean;
  districts: DistrictInfo[];
  representatives: Representative[];
  selectedDistrictInfo: DistrictInfo | null;
  showAddressPrompt: boolean;
  /** How the current results were found. Address is authoritative; ZIP is approximate. */
  searchMode: 'address' | 'zip' | null;
  /** Honesty caveat returned by ZIP-based lookups (10–20% of ZIPs span districts). */
  accuracyNote: string | null;
  /** 2026-ballot (120th Congress) district when it differs from the current one. */
  ballotDistrict2026: { differsFromCurrent: boolean; note?: string } | null;
  /** Last submitted query, so the error state can retry either mode. */
  lastQuery: string | null;
}

/**
 * Normalizes district identifiers for consistent comparison.
 * Handles various formats including numeric districts and at-large representations.
 *
 * @param d - The district identifier (can be null, undefined, or string)
 * @returns A normalized value for comparison (number for numeric districts, 'AT_LARGE' for at-large)
 */
const normalizeDistrict = (d: string | null | undefined): string | number => {
  // Handle null, undefined, and common at-large string formats
  if (!d || d === 'AL' || d === 'At-Large' || d === '00' || d === '0') {
    return 'AT_LARGE';
  }

  // Handle numeric districts like "2" or "02"
  const parsed = parseInt(d, 10);

  // If parsing fails (e.g., for an unexpected format), fallback to the original string
  // Special case: if parsed is 0, treat as at-large (handles edge case where "0" wasn't caught above)
  if (isNaN(parsed)) {
    return d;
  }
  return parsed === 0 ? 'AT_LARGE' : parsed;
};

export function RepresentativesClient({
  initialRepresentatives,
  compareIds,
  initialFilters,
}: RepresentativesClientProps) {
  const router = useRouter();

  // Simplified state management - single source of truth
  const [searchState, setSearchState] = useState<SearchState>({
    isLoading: false,
    error: null,
    zipCode: null,
    isMultiDistrict: false,
    districts: [],
    representatives: initialRepresentatives,
    selectedDistrictInfo: null,
    showAddressPrompt: false,
    searchMode: null,
    accuracyNote: null,
    ballotDistrict2026: null,
    lastQuery: null,
  });

  const [viewMode, setViewMode] = useState<'grid' | 'list' | 'network'>('grid');
  const [searchTerm, setSearchTerm] = useState('');
  const [filters, setFilters] = useState<FilterState>({
    chamber: initialFilters?.chamber || 'all',
    party: initialFilters?.party || 'all',
    state: initialFilters?.state || 'all',
    committee: 'all',
  });

  const [filteredReps, setFilteredReps] = useState<Representative[]>(searchState.representatives);

  // Address-first dispatch (security rule: full address → Census Geocoder →
  // district; ZIP is a fallback whose results carry the accuracy caveat).
  const handleSearch = async (query: string) => {
    const kind = classifySearchInput(query);
    if (kind === 'zip') {
      await handleZipSearch(extractZip5(query));
      return;
    }
    if (kind === 'too-short') {
      setSearchState(prev => ({
        ...prev,
        error:
          'Please enter a full street address (e.g., 123 Main St, Detroit, MI) or a 5-digit ZIP code.',
      }));
      return;
    }
    await handleAddressSearch(query);
  };

  // Authoritative path: geocode the full address to its congressional district
  const handleAddressSearch = async (address: string) => {
    setSearchState(prev => ({
      ...prev,
      isLoading: true,
      error: null,
      zipCode: null,
      lastQuery: address,
    }));

    try {
      const response = await fetch('/api/geocode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'address', address }),
      });

      const data = await response.json();

      if (!response.ok || !data.success || !data.district) {
        throw new Error(
          data.error?.message ||
            'Could not find a congressional district for this address. Check the street, city, and state.'
        );
      }

      const districtInfo: DistrictInfo = {
        state: data.district.state,
        district: data.district.district,
        primary: true,
        confidence: 'high',
      };

      setSearchState(prev => ({
        ...prev,
        isLoading: false,
        isMultiDistrict: false,
        districts: [districtInfo],
        representatives: data.representatives || [],
        selectedDistrictInfo: districtInfo,
        showAddressPrompt: false,
        searchMode: 'address',
        accuracyNote: data.accuracyNote ?? null,
        ballotDistrict2026: data.ballotDistrict2026 ?? null,
      }));

      logger.info('Address search completed', {
        state: districtInfo.state,
        district: districtInfo.district,
        representativeCount: data.representatives?.length || 0,
      });
    } catch (error) {
      logger.error('Address search failed', error as Error);
      setSearchState(prev => ({
        ...prev,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to search representatives',
      }));
    }
  };

  // Fallback path: ZIP → multi-district API (approximate; carries accuracyNote)
  const handleZipSearch = async (zip: string) => {
    setSearchState(prev => ({
      ...prev,
      isLoading: true,
      error: null,
      zipCode: zip,
      lastQuery: zip,
    }));

    try {
      // Use the multi-district API as primary source of truth
      const response = await fetch(
        `/api/representatives-multi-district?zip=${encodeURIComponent(zip)}`
      );

      if (!response.ok) {
        throw new Error(`API request failed: ${response.status}`);
      }

      // BackboneResponse envelope: failure is signaled by `error`, payload
      // lives under `data`, accuracyNote stays top-level
      const envelope = await response.json();

      if (envelope.error) {
        throw new Error(envelope.error.message || 'Failed to fetch representatives');
      }

      const payload = envelope.data;

      // Update state based on API response
      setSearchState(prev => ({
        ...prev,
        isLoading: false,
        isMultiDistrict: payload.isMultiDistrict,
        districts: payload.districts || [],
        representatives: payload.representatives || [],
        showAddressPrompt: payload.isMultiDistrict,
        selectedDistrictInfo: null, // Reset selection
        searchMode: 'zip',
        accuracyNote: envelope.accuracyNote ?? null,
        // ZIP has no coordinate to test against the CD120 polygons
        ballotDistrict2026: null,
      }));

      logger.info('ZIP search completed', {
        zip,
        isMultiDistrict: payload.isMultiDistrict,
        districtCount: payload.districts?.length || 0,
        representativeCount: payload.representatives?.length || 0,
      });
    } catch (error) {
      logger.error('ZIP search failed', error as Error, { zip });
      setSearchState(prev => ({
        ...prev,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to search representatives',
      }));
    }
  };

  const handleDistrictSelect = async (district: DistrictInfo) => {
    if (!searchState.zipCode) return;

    try {
      setSearchState(prev => ({ ...prev, isLoading: true }));

      // Fetch representatives for specific district
      const response = await fetch(
        `/api/representatives-multi-district?zip=${encodeURIComponent(searchState.zipCode)}&district=${district.state}-${district.district}`
      );

      const envelope = await response.json();

      if (!envelope.error && envelope.data?.representatives) {
        setSearchState(prev => ({
          ...prev,
          isLoading: false,
          selectedDistrictInfo: district,
          representatives: envelope.data.representatives,
          showAddressPrompt: false,
        }));

        logger.info('District selected', {
          zipCode: searchState.zipCode,
          district: `${district.state}-${district.district}`,
          representativeCount: envelope.data.representatives.length,
        });
      } else {
        throw new Error(envelope.error?.message || 'Failed to fetch district representatives');
      }
    } catch (error) {
      logger.error('District selection failed', error as Error, {
        zipCode: searchState.zipCode,
        district: `${district.state}-${district.district}`,
      });
      setSearchState(prev => ({
        ...prev,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to select district',
      }));
    }
  };

  const handleAddressSubmit = async (address: string) => {
    if (!searchState.zipCode) return;

    try {
      setSearchState(prev => ({ ...prev, isLoading: true }));

      const response = await fetch('/api/geocode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'address',
          address,
          zipCode: searchState.zipCode,
        }),
      });

      const data = await response.json();

      if (data.success && data.district) {
        // Find the district from our available districts
        const matchingDistrict = searchState.districts.find(
          d => d.state === data.district.state && d.district === data.district.district
        );

        if (matchingDistrict) {
          await handleDistrictSelect(matchingDistrict);
        } else {
          throw new Error('District not found in available options');
        }
      } else {
        throw new Error(data.error?.message || 'Could not determine district from address');
      }
    } catch (error) {
      logger.error('Address geocoding failed', error as Error);
      setSearchState(prev => ({
        ...prev,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Failed to geocode address',
      }));
    }
  };

  const handleCloseAddressPrompt = () => {
    setSearchState(prev => ({
      ...prev,
      showAddressPrompt: false,
    }));
  };

  const handleFilterChange = useCallback(
    (newFilters: FilterState) => {
      let filtered = [...searchState.representatives];

      if (newFilters.chamber !== 'all') {
        const chamberMapping: Record<string, string> = {
          house: 'House',
          senate: 'Senate',
        };
        const actualChamber = chamberMapping[newFilters.chamber] || newFilters.chamber;
        filtered = filtered.filter(r => r.chamber === actualChamber);
      }
      if (newFilters.party !== 'all') {
        filtered = filtered.filter(r => r.party === newFilters.party);
      }
      if (newFilters.state !== 'all') {
        filtered = filtered.filter(r => r.state === newFilters.state);
      }
      if (newFilters.committee !== 'all') {
        filtered = filtered.filter(r => r.committees?.some(c => c.name === newFilters.committee));
      }

      // Filter by selected district when one is chosen
      if (searchState.selectedDistrictInfo) {
        const selectedDistrict = searchState.selectedDistrictInfo;
        filtered = filtered.filter(
          rep =>
            rep.chamber === 'Senate' || // Always include Senators
            (rep.chamber === 'House' &&
              rep.state === selectedDistrict.state &&
              normalizeDistrict(rep.district) === normalizeDistrict(selectedDistrict.district))
        );
      }

      if (searchTerm) {
        filtered = filtered.filter(
          rep =>
            foldForSearch(rep.name).includes(foldForSearch(searchTerm)) ||
            rep.state.toLowerCase().includes(searchTerm.toLowerCase()) ||
            (rep.district && rep.district.includes(searchTerm))
        );
      }

      setFilteredReps(filtered);
    },
    [searchState.representatives, searchState.selectedDistrictInfo, searchTerm]
  );

  // Update filtered reps when representatives or filters change
  useEffect(() => {
    handleFilterChange(filters);
  }, [searchState.representatives, filters, handleFilterChange]);

  if (searchState.isLoading) {
    return (
      <div className="text-center py-12">
        <div className="inline-block animate-spin h-12 w-12 border-b-2 border-civiq-blue"></div>
        <p className="mt-4 text-gray-600">Loading representatives...</p>
      </div>
    );
  }

  if (searchState.error) {
    return (
      <ErrorState
        error={{ code: 'SEARCH_ERROR', message: searchState.error }}
        onRetry={() => handleSearch(searchState.lastQuery || '')}
      />
    );
  }

  return (
    <>
      <SearchForm onSearch={handleSearch} />

      {/* Accuracy caveat: ZIP lookups are always approximate; address lookups
          carry a note only when the boundary service degraded to bbox matching */}
      {searchState.accuracyNote && (
        <div className="mb-6 border-l-4 border-amber-600 bg-amber-50 p-4 text-sm text-amber-800">
          <p className="font-bold uppercase tracking-wide text-xs mb-1">Approximate results</p>
          <p>{searchState.accuracyNote}</p>
        </div>
      )}

      {/* 2026 redistricting: the ballot district differs from the current rep's */}
      <RedistrictingNote ballotDistrict2026={searchState.ballotDistrict2026} className="mb-6" />

      {/* Multi-district Address Prompt - now controlled by API response */}
      {searchState.showAddressPrompt && searchState.isMultiDistrict && (
        <AddressPrompt
          isOpen={searchState.showAddressPrompt}
          onClose={handleCloseAddressPrompt}
          zipCode={searchState.zipCode || ''}
          districts={searchState.districts}
          onAddressSubmit={handleAddressSubmit}
          onDistrictSelect={handleDistrictSelect}
        />
      )}

      {/* Conditional Header: District-specific or Congress-wide */}
      {searchState.searchMode === 'address' && searchState.selectedDistrictInfo ? (
        // useEnhancedDistrictData accepts "XX-NN" district IDs as well as ZIPs
        <DistrictHeader
          zipCode={`${searchState.selectedDistrictInfo.state}-${searchState.selectedDistrictInfo.district.padStart(2, '0')}`}
        />
      ) : searchState.zipCode &&
        searchState.districts[0]?.district !== '' &&
        (searchState.selectedDistrictInfo || !searchState.isMultiDistrict) ? (
        <DistrictHeader zipCode={searchState.zipCode || ''} />
      ) : (
        <CongressHeader
          chamber={filters.chamber as 'all' | 'house' | 'senate'}
          onChamberChange={chamber => {
            const newFilters = { ...filters, chamber };
            setFilters(newFilters);
            handleFilterChange(newFilters);

            // Update URL to reflect the chamber filter
            const params = new URLSearchParams(window.location.search);
            if (chamber === 'all') {
              params.delete('chamber');
            } else {
              params.set('chamber', chamber);
            }
            const newUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`;
            router.push(newUrl);
          }}
        />
      )}

      {/* Search and view controls */}
      <div className="bg-white border-2 border-black p-4 mb-6">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex-1 min-w-full sm:min-w-[300px]">
            <div className="relative">
              <input
                type="text"
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                placeholder="Filter by name, state, or district..."
                className="w-full pl-10 pr-4 py-2 border border-gray-300 focus:outline-none focus:ring-2 focus:ring-civiq-blue focus:border-civiq-blue"
              />
              <svg
                className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
                />
              </svg>
            </div>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setViewMode('grid')}
              className={`px-4 py-2 transition-colors ${
                viewMode === 'grid'
                  ? 'bg-civiq-blue text-white'
                  : 'bg-white border-2 border-gray-300 text-gray-700 hover:bg-gray-200'
              }`}
            >
              Grid
            </button>
            <button
              onClick={() => setViewMode('list')}
              className={`px-4 py-2 transition-colors ${
                viewMode === 'list'
                  ? 'bg-civiq-blue text-white'
                  : 'bg-white border-2 border-gray-300 text-gray-700 hover:bg-gray-200'
              }`}
            >
              List
            </button>
          </div>
        </div>
      </div>

      <div className="flex gap-8 overflow-hidden">
        {/* Sidebar */}
        <div className="w-64 flex-shrink-0 hidden lg:block">
          <FilterSidebar
            onFilterChange={newFilters => {
              setFilters(newFilters);
              handleFilterChange(newFilters);
            }}
            representatives={searchState.representatives}
            initialFilters={filters}
          />
        </div>

        {/* Main content */}
        <div className="flex-1 min-w-0">
          <div className="mb-4 flex items-center justify-between">
            <p className="text-gray-600">
              Showing {filteredReps.length} of {searchState.representatives.length} representatives
            </p>
          </div>

          {viewMode === 'grid' && (
            <RepresentativeGrid representatives={filteredReps} compareIds={compareIds} />
          )}

          {viewMode === 'list' && (
            <div className="bg-white border-2 border-black overflow-hidden">
              <div className="overflow-x-auto">
                <table className="min-w-full">
                  <thead className="bg-white">
                    <tr>
                      <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Representative
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        State/District
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Party
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Chamber
                      </th>
                      <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody className="bg-white divide-y divide-gray-200">
                    {filteredReps.map(rep => (
                      <tr key={rep.bioguideId} className="hover:bg-white">
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="flex items-center">
                            <div>
                              <div className="text-sm font-medium text-gray-900">{rep.name}</div>
                              <div className="text-sm text-gray-500">{rep.chamber}</div>
                            </div>
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-900">
                          {rep.state}
                          {rep.district && `-${rep.district}`}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <span
                            className={`px-2 py-1 inline-flex text-xs leading-5 font-semibold ${
                              rep.party === 'D'
                                ? 'bg-party-dem/10 text-party-dem'
                                : 'bg-civiq-red/10 text-civiq-red'
                            }`}
                          >
                            {rep.party}
                          </span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-900">
                          {rep.chamber}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                          <Link
                            href={`/representative/${rep.bioguideId}`}
                            className="text-civiq-blue hover:underline mr-4"
                          >
                            View
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
