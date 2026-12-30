import { createMockRequest } from '../utils/test-helpers';

const mockRoster = jest.fn();
jest.mock('@/features/representatives/services/congress.service', () => ({
  getAllEnhancedRepresentatives: () => mockRoster(),
}));

import { GET } from '@/app/api/representatives/by-district/route';

const member = (name: string, state: string, chamber: string, district?: string) => ({
  bioguideId: name,
  name,
  state,
  chamber,
  district,
});
const ask = async (state: string, district: string) => {
  const url = `http://localhost/api/representatives/by-district?state=${state}&district=${district}`;
  const body = await (await GET(createMockRequest(url))).json();
  return { names: body.representatives.map((r: { name: string }) => r.name), body };
};

beforeEach(() =>
  mockRoster.mockResolvedValue([
    member('MI six', 'MI', 'House', '6'),
    member('MI ten', 'MI', 'House', '10'),
    member('MI senator', 'MI', 'Senate'),
    member('AK only', 'AK', 'House', '0'),
    member('AK senator', 'AK', 'Senate'),
    member('DC delegate', 'DC', 'House', '0'),
  ])
);

it.each([
  ['MI', '6', ['MI six', 'MI senator']],
  ['MI', '06', ['MI six', 'MI senator']],
  ['mi', '10', ['MI ten', 'MI senator']],
  ['AK', '0', ['AK only', 'AK senator']],
  ['AK', '00', ['AK only', 'AK senator']],
  ['AK', 'AL', ['AK only', 'AK senator']],
  ['AK', '1', ['AK only', 'AK senator']],
  ['DC', '98', ['DC delegate']],
])('finds the House member for %s-%s', async (state, district, expected) => {
  const { names, body } = await ask(state, district);
  expect(names).toEqual(expected);
  expect(body.message).toBeUndefined();
});

it('says so when only the senators were found', async () => {
  const { names, body } = await ask('MI', '4');
  expect(names).toEqual(['MI senator']);
  expect(body.message).toContain('No House member found for MI-4');
});
