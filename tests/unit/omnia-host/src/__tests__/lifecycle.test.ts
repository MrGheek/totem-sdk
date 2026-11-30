import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createOmniaHost } from '../lifecycle.js';
import { createHostMethods } from '../api/methods.js';
import { InProcessRoutingProvider } from '../router/routing-provider.js';

const config = {
  port: 50052,
  host: '127.0.0.1',
  dbPath: '/tmp/omnia.sqlite',
  chainRpcUrl: 'http://127.0.0.1:9005',
  wsPath: '/rpc',
  readOnly: false,
  serviceType: 'omnia-router',
};

function mockSwarm() {
  return {
    advertise: jest.fn(),
    connectToPeer: jest.fn(),
    listenForChannels: jest.fn(() => jest.fn()),
    broadcast: jest.fn(),
    close: jest.fn(async () => undefined),
  };
}

describe('createOmniaHost', () => {
  it('supports idempotent start and close', async () => {
    const host = createOmniaHost(config, {
      channelStore: new Map(),
      operationStore: { close: jest.fn() },
      swarm: mockSwarm(),
      controlServer: { listen: jest.fn(async () => undefined), close: jest.fn(async () => undefined) },
    });

    expect(host.isStarted()).toBe(false);
    await host.start();
    await host.start();
    expect(host.isStarted()).toBe(true);

    await host.close();
    await host.close();
    expect(host.isStarted()).toBe(false);
  });

  it('binds and unbinds the injected swarm integration', async () => {
    const close = jest.fn(async () => undefined);
    const serverClose = jest.fn(async () => undefined);
    const serverListen = jest.fn(async () => undefined);
    const listenForChannels = jest.fn(() => jest.fn());
    const host = createOmniaHost(config, {
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(),
        listenForChannels,
        broadcast: jest.fn(),
        close,
      },
      channelStore: new Map(),
      operationStore: { close: jest.fn() },
      createSwarm: jest.fn(),
      controlServer: { listen: serverListen, close: serverClose },
    });

    await host.start();
    expect(listenForChannels).toHaveBeenCalledTimes(1);
    expect(serverListen).toHaveBeenCalledTimes(1);
    await host.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(serverClose).toHaveBeenCalledTimes(1);
  });
});

describe('omnia-host boot matrix', () => {
  it('registers only read-only methods when no signer is present', () => {
    const methods = createHostMethods({
      channels: new Map(),
      routing: new InProcessRoutingProvider(),
      readOnly: true,
    });
    expect(methods.has('totem_omniaGetChannels')).toBe(true);
    expect(methods.has('totem_omniaGetRoute')).toBe(true);
    expect(methods.has('totem_omniaGetSwapRate')).toBe(true);
    expect(methods.has('totem_omniaOpenChannel')).toBe(false);
    expect(methods.has('totem_omniaPay')).toBe(false);
    expect(methods.has('totem_omniaSettle')).toBe(false);
    expect(methods.has('totem_omniaPayMultiHop')).toBe(false);
  });

  it('registers the full method set when a signer and lease provider are present', () => {
    const methods = createHostMethods({
      channels: new Map(),
      routing: new InProcessRoutingProvider(),
      signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn() } as any,
      leaseProvider: { reserveKeyUse: jest.fn(), commitKeyUse: jest.fn(), burnReservation: jest.fn() } as any,
    });
    expect(methods.has('totem_omniaGetChannels')).toBe(true);
    expect(methods.has('totem_omniaOpenChannel')).toBe(true);
    expect(methods.has('totem_omniaPay')).toBe(true);
    expect(methods.has('totem_omniaSettle')).toBe(true);
    expect(methods.has('totem_omniaPayMultiHop')).toBe(true);
  });

  it('treats a missing lease provider as read-only even with a signer', () => {
    const methods = createHostMethods({
      channels: new Map(),
      routing: new InProcessRoutingProvider(),
      signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn() } as any,
    });
    expect(methods.has('totem_omniaGetChannels')).toBe(true);
    expect(methods.has('totem_omniaPay')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OMN-208 — config.readOnly is an operator interlock, not a proxy for missing keys
// OMN-209 — restart works and start() is single-flight
// ─────────────────────────────────────────────────────────────────────────────

function rpc(port: number, method: string, params: unknown = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/rpc',
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function signingStubs() {
  return {
    signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn(async () => new Uint8Array(1088)) } as any,
    leaseProvider: {
      reserveKeyUse: jest.fn(async () => ({
        reservationId: 'lease-1',
        indices: { addressIndex: 0, l1: 0, l2: 0 },
        expiresAt: Date.now() + 1000,
      })),
      commitKeyUse: jest.fn(async () => undefined),
      burnReservation: jest.fn(async () => undefined),
    } as any,
  };
}

describe('OMN-208 read-only interlock', () => {
  it('does not register mutation methods for readOnly: true even with signing material', () => {
    const { signer, leaseProvider } = signingStubs();
    const methods = createHostMethods({
      channels: new Map(),
      routing: new InProcessRoutingProvider(),
      signer,
      leaseProvider,
      readOnly: true,
    });
    expect(methods.has('totem_omniaGetChannels')).toBe(true);
    expect(methods.has('totem_omniaGetRoute')).toBe(true);
    expect(methods.has('totem_omniaPay')).toBe(false);
    expect(methods.has('totem_omniaOpenChannel')).toBe(false);
    expect(methods.has('totem_omniaSettle')).toBe(false);
    expect(methods.has('totem_omniaSpliceIn')).toBe(false);
    expect(methods.has('totem_omniaCloseFactory')).toBe(false);
  });

  it('serves a read-only control plane when config.readOnly is set', async () => {
    const { signer, leaseProvider } = signingStubs();
    const host = createOmniaHost({ ...config, port: 0, readOnly: true }, {
      channelStore: new Map(),
      operationStore: { close: jest.fn() } as any,
      swarm: mockSwarm(),
      signer,
      leaseProvider,
      chainProvider: { broadcastTxPoW: jest.fn() } as any,
    });
    await host.start();
    try {
      const port = host.controlServer!.address!.port;
      const read = await rpc(port, 'totem_omniaGetChannels', {});
      expect(read.result).toMatchObject({ channels: [] });
      const mutation = await rpc(port, 'totem_omniaPay', { operationId: 'ro-1', channelId: 'x', amount: '1' });
      expect(mutation.error).toMatchObject({ code: -32601 });
    } finally {
      await host.close();
    }
  });
});

describe('OMN-209 lifecycle handles', () => {
  it('resets every handle on close and serves reads from fresh stores after a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-lifecycle-'));
    const createSwarm = jest.fn(async () => mockSwarm());
    const host = createOmniaHost({
      ...config,
      port: 0,
      dbPath: path.join(dir, 'omnia.sqlite'),
      observeDbPath: undefined,
    }, { createSwarm });
    try {
      await host.start();
      const firstChannels = host.channels;
      const firstServer = host.controlServer;
      expect(firstServer).toBeDefined();
      const first = await rpc(firstServer!.address!.port, 'totem_omniaGetChannels', {});
      expect(first.result).toMatchObject({ channels: [] });

      await host.close();
      expect(host.isStarted()).toBe(false);
      // Every closed handle is cleared, not left dangling.
      expect(host.channels).toBeUndefined();
      expect(host.controlServer).toBeUndefined();
      expect(host.swarm).toBeUndefined();

      // A supervisor restart creates fresh stores and a fresh server.
      await host.start();
      expect(host.channels).toBeDefined();
      expect(host.channels).not.toBe(firstChannels);
      const secondServer = host.controlServer!;
      expect(secondServer).not.toBe(firstServer);
      const second = await rpc(secondServer.address!.port, 'totem_omniaGetChannels', {});
      expect(second.result).toMatchObject({ channels: [] });
      expect(createSwarm).toHaveBeenCalledTimes(2);
    } finally {
      await host.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes concurrent starts single-flight', async () => {
    const listen = jest.fn(async () => undefined);
    const close = jest.fn(async () => undefined);
    const createSwarm = jest.fn(async () => mockSwarm());
    const host = createOmniaHost(config, {
      channelStore: new Map(),
      operationStore: { close: jest.fn() } as any,
      createSwarm,
      controlServer: { listen, close },
    });

    await Promise.all([host.start(), host.start(), host.start()]);
    expect(host.isStarted()).toBe(true);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(createSwarm).toHaveBeenCalledTimes(1);

    // A late start after a completed one is a no-op.
    await host.start();
    expect(listen).toHaveBeenCalledTimes(1);
    await host.close();
  });

  it('shares one start attempt between concurrent callers when it fails', async () => {
    const listen = jest.fn(async () => { throw new Error('port in use'); });
    const host = createOmniaHost(config, {
      channelStore: new Map(),
      operationStore: { close: jest.fn() } as any,
      swarm: mockSwarm(),
      controlServer: { listen, close: jest.fn(async () => undefined) },
    });

    const results = await Promise.allSettled([host.start(), host.start()]);
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(host.isStarted()).toBe(false);
  });
});
