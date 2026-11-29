import { Button, ChartPalette, Link, Table, Text, Toast } from '@cloudflare/kumo';
import type { ReplicaStatus, TunnelSummary } from '@tm/shared';
import { useTranslation } from 'react-i18next';
import { useErrorMessage, useTunnelAction } from '../api/hooks';
import { coloCodes, formatDuration } from '../lib/format';
import { useIsDark } from '../lib/use-is-dark';
import { Sparkline } from './sparkline';
import { StatusBadge } from './status-badge';

function AdoptButton({ id }: { id: string }) {
  const { t } = useTranslation();
  const adopt = useTunnelAction(id);
  const toasts = Toast.useToastManager();
  const msg = useErrorMessage();
  return (
    <Button
      size="sm"
      loading={adopt.isPending}
      onClick={() =>
        adopt.mutate('adopt', {
          onSuccess: () => toasts.add({ title: t('dashboard.adopted') }),
          onError: (e) => toasts.add({ title: msg(e), type: 'error' }),
        })
      }
    >
      {t('dashboard.adopt')}
    </Button>
  );
}

/** cloudflared keeps this many edge connections per replica. */
const HA_CONNECTIONS = 4;
const HEALTH_DOT = { full: 'bg-kumo-success', partial: 'bg-kumo-warning', down: 'bg-kumo-danger' } as const;
const healthOf = (r: ReplicaStatus) => (r.connections >= HA_CONNECTIONS ? 'full' : r.connections > 0 ? 'partial' : 'down');

/** One line per egress link: health dot, IP, edge connections and requests in the last minute. */
function ReplicaLinks({ tunnel }: { tunnel: TunnelSummary }) {
  const { t } = useTranslation();
  if (!tunnel.settings?.egressIps.length) return <Text variant="secondary">—</Text>;
  return (
    <div className="flex flex-col gap-0.5">
      {tunnel.replicas.map((r) => (
        <div key={r.bindAddress} className="flex items-center gap-1.5 whitespace-nowrap text-xs">
          <span data-link-health={healthOf(r)} className={`size-2 shrink-0 rounded-full ${HEALTH_DOT[healthOf(r)]}`} />
          <Text variant="mono">{r.bindAddress}</Text>
          <Text variant="secondary" size="sm">{r.connections}/{HA_CONNECTIONS}</Text>
          {r.requestsPerMin !== null && <Text variant="secondary" size="sm">· {t('dashboard.perMin', { count: r.requestsPerMin })}</Text>}
        </div>
      ))}
    </div>
  );
}

function Load({ tunnel }: { tunnel: TunnelSummary }) {
  const { t } = useTranslation();
  const dark = useIsDark();
  const load = tunnel.load;
  if (!load || load.requestsPerMin === null) return <Text variant="secondary">—</Text>;
  return (
    <div className="flex items-center gap-2 whitespace-nowrap">
      {load.recent.length > 1 && <Sparkline values={load.recent} color={ChartPalette.categorical(0, dark)} />}
      <Text size="sm">{t('dashboard.perMin', { count: load.requestsPerMin })}</Text>
    </div>
  );
}

export function TunnelTable({ tunnels, showAccount = false }: { tunnels: TunnelSummary[]; showAccount?: boolean }) {
  const { t } = useTranslation();
  return (
    <Table>
      <Table.Header>
        <Table.Row>
          <Table.Head>{t('dashboard.name')}</Table.Head>
          {showAccount && <Table.Head>{t('dashboard.account')}</Table.Head>}
          <Table.Head>{t('dashboard.status')}</Table.Head>
          <Table.Head>{t('dashboard.connections')}</Table.Head>
          <Table.Head>{t('dashboard.replicas')}</Table.Head>
          <Table.Head>{t('dashboard.load')}</Table.Head>
          <Table.Head>{t('dashboard.routes')}</Table.Head>
          <Table.Head>{t('dashboard.uptime')}</Table.Head>
          <Table.Head>{t('dashboard.keepAlive')}</Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {tunnels.map((tn) => {
          const colos = coloCodes(tn.connections.map((c) => c.coloName));
          return (
            <Table.Row key={tn.id} className={tn.managedHere ? undefined : 'opacity-70'}>
              <Table.Cell>
                <div className="flex flex-col">
                  <Link href={`/tunnels/${tn.id}`}>{tn.name}</Link>
                  <Text variant="mono-secondary">{tn.id.slice(0, 8)}</Text>
                </div>
              </Table.Cell>
              {showAccount && <Table.Cell>{tn.account.name}</Table.Cell>}
              <Table.Cell>
                <div className="flex flex-wrap gap-1.5">
                  <StatusBadge kind="edge" value={tn.edgeStatus} />
                  {tn.managedHere && tn.local !== 'active' && <StatusBadge kind="local" value={tn.local} />}
                </div>
              </Table.Cell>
              <Table.Cell>{colos.length ? <Text variant="mono">{colos.join(' · ')}</Text> : <Text variant="secondary">—</Text>}</Table.Cell>
              <Table.Cell><ReplicaLinks tunnel={tn} /></Table.Cell>
              <Table.Cell><Load tunnel={tn} /></Table.Cell>
              <Table.Cell>{tn.managedHere ? tn.routeCount : '—'}</Table.Cell>
              <Table.Cell>{formatDuration(tn.activeSince) ?? '—'}</Table.Cell>
              <Table.Cell>
                {tn.managedHere ? (
                  <StatusBadge kind="watchdog" value={tn.watchdog} />
                ) : tn.remote ? (
                  <AdoptButton id={tn.id} />
                ) : (
                  <StatusBadge kind="local" value="not-installed" />
                )}
              </Table.Cell>
            </Table.Row>
          );
        })}
      </Table.Body>
    </Table>
  );
}
