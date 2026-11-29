import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { probeInternet, readyConnections } from './probes';

let server: Server | null = null;
afterEach(() => server?.close());

const serve = (status: number, body: string) =>
  new Promise<number>((resolve) => {
    server = createServer((_req, res) => res.writeHead(status).end(body)).listen(0, '127.0.0.1', () =>
      resolve((server!.address() as AddressInfo).port));
  });

describe('readyConnections', () => {
  it('reads the edge connection count from /ready', async () => {
    expect(await readyConnections(await serve(200, '{"status":200,"readyConnections":3}'))).toBe(1 + 2);
  });
  it('is 0 when not ready or unreachable', async () => {
    expect(await readyConnections(await serve(503, '{"status":503,"readyConnections":0}'))).toBe(0);
    server!.close();
    server = null;
    expect(await readyConnections(1, 500)).toBe(0);
  });
});

describe('probeInternet', () => {
  it('connects from the given source address', async () => {
    const port = await serve(200, 'ok');
    expect(await probeInternet('127.0.0.1', '127.0.0.1', port)).toBe(true);
    expect(await probeInternet('192.0.2.123', '127.0.0.1', port, 500)).toBe(false);
  });
});
