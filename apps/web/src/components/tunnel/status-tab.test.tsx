import { screen, within } from '@testing-library/react';
import type { TunnelDetail } from '@tm/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { json, mockApi, renderWithProviders } from '../../test/utils';
import { StatusTab } from './status-tab';

const ID = '851081dc-0491-4846-929f-f2d26fc29b84';
const tunnel: TunnelDetail = {
  id: ID, name: 'home', account: { id: 'a'.repeat(32), name: 'Home Lab' }, createdAt: '2026-09-01T12:00:00Z', remote: true, managedHere: true,
  edgeStatus: 'healthy', connections: [{ coloName: 'gru01', openedAt: '', originIp: '10.0.0.2', clientVersion: '2026.6.1' }],
  local: 'active', activeSince: null, watchdog: 'healthy', routeCount: 0,
  settings: { keepAlive: true, toleranceMinutes: 2, logLevel: 'info', protocol: 'auto', metricsPort: 20241, egressIps: [] }, routes: [], configVersion: 1, replicas: [], load: null,
};

beforeEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage('en');
});

describe('StatusTab', () => {
  it('lists the tunnel details as aligned label/value rows in one card', async () => {
    mockApi({ [`GET /api/tunnels/${ID}/metrics`]: () => json({ points: [], haConnections: null, links: [] }) });
    renderWithProviders(<StatusTab tunnel={tunnel} />);
    const rows = Object.fromEntries(
      [...document.querySelectorAll('[data-detail]')].map((r) => [r.getAttribute('data-detail'), r.textContent]),
    );
    expect(Object.keys(rows)).toEqual(['id', 'account', 'version', 'created']);
    expect(rows.id).toContain(ID);
    expect(rows.account).toContain('Home Lab');
    expect(rows.version).toContain('2026.6.1');
    expect(screen.getByText('Details')).toBeTruthy();
  });
  it('lists each replica with its egress IP, process state and edge readiness', async () => {
    mockApi({ [`GET /api/tunnels/${ID}/metrics`]: () => json({ points: [], haConnections: null, links: [] }) });
    renderWithProviders(<StatusTab tunnel={{
      ...tunnel,
      settings: { ...tunnel.settings!, egressIps: ['10.1.1.31', '10.1.1.15'] },
      replicas: [
        { bindAddress: '10.1.1.31', state: 'active', activeSince: '2026-11-29T12:00:00Z', connections: 4, requestsPerMin: null },
        { bindAddress: '10.1.1.15', state: 'failed', activeSince: null, connections: 0, requestsPerMin: null },
        { bindAddress: '10.1.1.40', state: 'active', activeSince: null, connections: 1, requestsPerMin: null },
      ],
    }} />);
    const card = screen.getByText('Replicas').closest('[data-replicas]') as HTMLElement;
    const rows = within(card).getAllByRole('row').slice(1).map((r) => r.textContent);
    expect(rows[0]).toContain('10.1.1.31');
    expect(rows[0]).toContain('Running');
    expect(rows[0]).toContain('Connected (4/4)');
    expect(rows[1]).toContain('10.1.1.15');
    expect(rows[1]).toContain('Failed');
    expect(rows[1]).toContain('Not connected');
    expect(rows[2]).toContain('Partial (1/4)');
  });
  it('hides the replicas card without egress IPs', async () => {
    mockApi({ [`GET /api/tunnels/${ID}/metrics`]: () => json({ points: [], haConnections: null, links: [] }) });
    renderWithProviders(<StatusTab tunnel={{ ...tunnel, replicas: [{ bindAddress: null, state: 'active', activeSince: null, connections: 4, requestsPerMin: null }] }} />);
    expect(screen.queryByText('Replicas')).toBeNull();
  });
});
