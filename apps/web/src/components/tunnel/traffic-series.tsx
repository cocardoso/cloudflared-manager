import { ChartLegend, ChartPalette } from '@cloudflare/kumo';
import type { MetricsSnapshot } from '@tm/shared';

/** Requests per egress IP when the tunnel has them (one line per link), else in total; errors always in total. */
export function trafficSeries(m: MetricsSnapshot, labels: { requests: string; errors: string }, dark: boolean) {
  const requests = m.links.length
    ? m.links.map((l, i) => ({
      name: `${labels.requests} · ${l.egressIp}`,
      color: ChartPalette.categorical(i, dark),
      data: l.points.map((p): [number, number] => [p.t, p.requests]),
    }))
    : [{ name: labels.requests, color: ChartPalette.categorical(0, dark), data: m.points.map((p): [number, number] => [p.t, p.requests]) }];
  return [
    ...requests,
    { name: labels.errors, color: ChartPalette.semantic('Attention', dark), data: m.points.map((p): [number, number] => [p.t, p.errors]) },
  ];
}

/** Names each line, with its value for the last minute (the series are per-minute rates). */
export function TrafficLegend({ series }: { series: ReturnType<typeof trafficSeries> }) {
  return (
    <div className="mt-3 flex flex-wrap gap-x-6 gap-y-2">
      {series.map((s) => (
        <ChartLegend.SmallItem key={s.name} name={s.name} color={s.color} value={(s.data.at(-1)?.[1] ?? 0).toLocaleString()} />
      ))}
    </div>
  );
}
