import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TrafficLegend, trafficSeries } from './traffic-series';

const labels = { requests: 'Requests', errors: 'Errors' };
const pts = (n: number) => [{ t: 1, requests: n, errors: 0 }, { t: 2, requests: n + 1, errors: 1 }];

describe('trafficSeries', () => {
  it('draws total requests and errors without egress IPs', () => {
    const s = trafficSeries({ points: pts(5), haConnections: 4, links: [] }, labels, false);
    expect(s.map((x) => x.name)).toEqual(['Requests', 'Errors']);
    expect(s[0]!.data).toEqual([[1, 5], [2, 6]]);
  });
  it('draws requests per link plus total errors with egress IPs', () => {
    const s = trafficSeries({
      points: pts(8), haConnections: 8,
      links: [{ egressIp: '10.1.1.31', points: pts(5) }, { egressIp: '10.1.1.15', points: pts(3) }],
    }, labels, false);
    expect(s.map((x) => x.name)).toEqual(['Requests · 10.1.1.31', 'Requests · 10.1.1.15', 'Errors']);
    expect(s[1]!.data).toEqual([[1, 3], [2, 4]]);
    expect(s[2]!.data).toEqual([[1, 0], [2, 1]]);
    expect(new Set(s.map((x) => x.color)).size).toBe(3);
  });
  it('names each line in a legend with its value for the last minute', () => {
    const series = trafficSeries({
      points: pts(8), haConnections: 8,
      links: [{ egressIp: '10.1.1.31', points: pts(5) }, { egressIp: '10.1.1.15', points: pts(1200) }],
    }, labels, false);
    render(<TrafficLegend series={series} />);
    expect(screen.getByText('Requests · 10.1.1.31')).toBeTruthy();
    expect(screen.getByText('6')).toBeTruthy();
    expect(screen.getByText('Requests · 10.1.1.15')).toBeTruthy();
    expect(screen.getByText((1201).toLocaleString())).toBeTruthy();
    expect(screen.getByText('Errors')).toBeTruthy();
  });
});
