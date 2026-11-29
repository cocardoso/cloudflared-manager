import { describe, expect, it } from 'vitest';
import { openDatabase } from '../db/database';
import { aggregateState, replicasOf } from './replicas';
import { TunnelRepo } from './tunnel-repo';

const ID = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
const row = { id: ID, metricsPort: 20241, egressIps: [] as string[] };

describe('replicasOf', () => {
  it('runs one unbound replica keyed by the tunnel id without egress IPs', () => {
    expect(replicasOf(row)).toEqual([{ key: ID, bindAddress: null, metricsPort: 20241 }]);
  });
  it('runs one replica per egress IP with its own key and metrics port', () => {
    expect(replicasOf({ ...row, egressIps: ['10.1.1.31', '10.1.1.15'] })).toEqual([
      { key: ID, bindAddress: '10.1.1.31', metricsPort: 20241 },
      { key: `${ID}-r1`, bindAddress: '10.1.1.15', metricsPort: 21241 },
    ]);
  });
});

describe('aggregateState', () => {
  it('reports the most significant replica state', () => {
    expect(aggregateState(['active', 'active'])).toBe('active');
    expect(aggregateState(['active', 'activating'])).toBe('activating');
    expect(aggregateState(['active', 'inactive'])).toBe('inactive');
    expect(aggregateState(['inactive', 'failed'])).toBe('failed');
    expect(aggregateState(['active', 'not-installed'])).toBe('not-installed');
  });
});

describe('TunnelRepo egress IPs', () => {
  it('stores the egress IP list', () => {
    const repo = new TunnelRepo(openDatabase(':memory:'));
    expect(repo.insert(ID, 20241, 'a'.repeat(32)).egressIps).toEqual([]);
    repo.update(ID, { egressIps: ['10.1.1.31'] });
    expect(repo.get(ID)!.egressIps).toEqual(['10.1.1.31']);
  });
});
