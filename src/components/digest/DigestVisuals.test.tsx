import { render } from '@testing-library/react';
import { DelegationBreakdown } from './DigestVisuals';

const member = (name: string, position: string, votedFor?: string) => ({
  bioguideId: name,
  name,
  party: 'R',
  position,
  ...(votedFor ? { votedFor } : {}),
});

it('groups a Speaker election by the name each member said', () => {
  const { container } = render(
    <DelegationBreakdown
      members={[
        member('Ann Able', 'By name', 'Johnson (LA)'),
        member('Bo Baker', 'By name', 'Emmer'),
        member('Cy Cole', 'By name', 'Johnson (LA)'),
        member('Di Dunn', 'Not Voting'),
      ]}
    />
  );
  const groups = [...container.querySelectorAll('dt')].map(dt => dt.textContent);
  expect(groups).toEqual(['Johnson (LA) (2)', 'Emmer (1)', 'Not voting (1)']);
});

it('lists members who answered present apart from those not voting', () => {
  const { container } = render(
    <DelegationBreakdown
      members={[member('Ann Able', 'Present'), member('Bo Baker', 'Not Voting')]}
    />
  );
  const groups = [...container.querySelectorAll('dt')].map(dt => dt.textContent);
  expect(groups).toEqual(['Present (1)', 'Not voting (1)']);
});
