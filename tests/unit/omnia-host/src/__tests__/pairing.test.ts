import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPairingHttpServer, createPairingService } from '../pairing.js';

function tmpStore(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'omnia-pairing-')), 'pairing.json');
}

const capabilities = {
  chain: { rpcUrl: 'http://127.0.0.1:9002', network: 'minima' },
  p2p: { hubUrl: 'ws://127.0.0.1:7788', scopes: ['p2p.pubsub'] as ['p2p.pubsub'] },
};

/** OMN-177: a device key that can prove possession of the key it registers. */
function deviceKey(): { publicKey: string; sign: (message: string) => string; other: () => string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    sign: (message: string) => crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex'),
    other: () => crypto.sign(null, Buffer.from('not-the-challenge', 'utf8'), privateKey).toString('hex'),
  };
}

function completeWithProof(
  service: ReturnType<typeof createPairingService>,
  invitation: { code: string },
  device: ReturnType<typeof deviceKey>,
  origin?: string,
  extra: Record<string, unknown> = {},
) {
  const info = service.info(invitation.code);
  return service.complete({
    code: invitation.code,
    devicePublicKey: device.publicKey,
    deviceSignature: device.sign(info.challenge),
    ...(origin !== undefined ? { origin } : {}),
    ...extra,
  });
}

describe('pairing service', () => {
  it('issues a one-time code, exposes fingerprint and binds a scoped client', () => {
    const service = createPairingService({
      storePath: tmpStore(),
      capabilities,
      allowedOrigins: ['chrome-extension://abc'],
    });
    const invitation = service.createInvitation();
    expect(invitation.code).toBeTruthy();
    const info = service.info(invitation.code);
    expect(info.fingerprint).toBe(service.fingerprint);
    expect(info.capabilities.p2p?.hubUrl).toBe('ws://127.0.0.1:7788');
    // OMN-177: the device must sign a server challenge, not the public code.
    expect(typeof info.challenge).toBe('string');
    expect(info.challenge).not.toBe(invitation.code);

    const device = deviceKey();
    const result = completeWithProof(service, invitation, device, 'chrome-extension://abc', {
      scopes: ['chain.read', 'p2p.pubsub'],
    });
    expect(result.token).toBeTruthy();
    expect(result.clientId).toMatch(/^pair-/);
    expect(service.listClients()).toHaveLength(1);
    expect(service.listClients()[0].scopes).toEqual(['chain.read', 'p2p.pubsub']);

    expect(() => completeWithProof(service, invitation, device, 'chrome-extension://abc'))
      .toThrow(/expired|Invalid/);

    expect(service.revoke(result.clientId)).toBe(true);
    expect(service.listClients()[0].revokedAt).toBeTruthy();
  });

  it('rejects disallowed origins and unoffered scopes', () => {
    const service = createPairingService({
      storePath: tmpStore(),
      allowedOrigins: ['chrome-extension://abc'],
    });
    const one = service.createInvitation();
    expect(() => completeWithProof(service, one, deviceKey(), 'https://evil.example'))
      .toThrow(/Origin not allowed/);

    const two = service.createInvitation();
    expect(() => completeWithProof(service, two, deviceKey(), 'chrome-extension://abc', {
      scopes: ['sign'],
    })).toThrow(/scope/);
  });

  it('expires pairing codes', () => {
    let clock = 1000;
    const service = createPairingService({
      storePath: tmpStore(),
      ttlMs: 100,
      now: () => clock,
    });
    const invitation = service.createInvitation();
    clock += 101;
    expect(() => service.info(invitation.code)).toThrow(/expired/);
  });

  // ── OMN-177 ────────────────────────────────────────────────────────────────
  it('OMN-177: default-denies a missing origin', () => {
    const service = createPairingService({
      storePath: tmpStore(),
      capabilities,
      allowedExtensionIds: ['abc'],
    });
    expect(service.allowsOrigin(undefined)).toBe(false);
    expect(service.allowsOrigin('')).toBe(false);
    expect(service.allowsOrigin('chrome-extension://abc')).toBe(true);

    const invitation = service.createInvitation();
    expect(() => completeWithProof(service, invitation, deviceKey()))
      .toThrow(/Origin not allowed/);
    expect(service.listClients()).toHaveLength(0);
  });

  it('OMN-177: refuses an unproven device key', () => {
    const service = createPairingService({
      storePath: tmpStore(),
      allowedOrigins: ['chrome-extension://abc'],
    });
    const device = deviceKey();
    const invitation = service.createInvitation();
    const info = service.info(invitation.code);

    // No signature at all.
    expect(() => service.complete({
      code: invitation.code,
      devicePublicKey: device.publicKey,
      origin: 'chrome-extension://abc',
    })).toThrow(/deviceSignature/);

    // Signature over something other than the server challenge.
    expect(() => service.complete({
      code: invitation.code,
      devicePublicKey: device.publicKey,
      deviceSignature: device.sign(invitation.code),
      origin: 'chrome-extension://abc',
    })).toThrow(/does not verify/);

    // Signature by a different key than the one being registered.
    const otherKey = deviceKey();
    expect(() => service.complete({
      code: invitation.code,
      devicePublicKey: otherKey.publicKey,
      deviceSignature: device.sign(info.challenge),
      origin: 'chrome-extension://abc',
    })).toThrow(/does not verify/);

    // A junk "public key" is refused outright.
    expect(() => service.complete({
      code: invitation.code,
      devicePublicKey: 'device-key-1',
      deviceSignature: device.sign(info.challenge),
      origin: 'chrome-extension://abc',
    })).toThrow(/ed25519/);

    expect(service.listClients()).toHaveLength(0);
  });

  // ── OMN-210 ────────────────────────────────────────────────────────────────
  it('OMN-210: a corrupt store fails closed with the path and is not rewritten', () => {
    const storePath = tmpStore();
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, '{"identity": {"publicKey": "trunc');

    expect(() => createPairingService({ storePath })).toThrow(storePath);
    expect(() => createPairingService({ storePath })).toThrow(/corrupt/);
    // The file is untouched: no silently rotated identity.
    expect(fs.readFileSync(storePath, 'utf8')).toBe('{"identity": {"publicKey": "trunc');
  });

  it('OMN-210: an unreadable store fails closed instead of rotating the identity', () => {
    const storePath = tmpStore();
    // A directory in place of the file is unreadable on every platform (EISDIR).
    fs.mkdirSync(storePath, { recursive: true });
    expect(() => createPairingService({ storePath })).toThrow(storePath);
    expect(fs.statSync(storePath).isDirectory()).toBe(true);
  });

  it('OMN-210: a missing file bootstraps and the identity survives a reopen', () => {
    const storePath = tmpStore();
    const first = createPairingService({ storePath, allowedExtensionIds: ['abc'] });
    const device = deviceKey();
    const invitation = first.createInvitation();
    const info = first.info(invitation.code);
    const result = completeWithProof(first, invitation, device, 'chrome-extension://abc');
    expect(result.token).toBeTruthy();

    // A leftover temp file from an interrupted write must not be mistaken for
    // the store, and must not change the identity.
    fs.writeFileSync(path.join(path.dirname(storePath), '.pairing.json.interrupted.tmp'), '{"partial":');
    const reopened = createPairingService({ storePath });
    expect(reopened.fingerprint).toBe(first.fingerprint);
    expect(reopened.nodeId).toBe(first.nodeId);
    expect(reopened.listClients()).toHaveLength(1);
  });
});

describe('pairing HTTP server', () => {
  it('serves identity/info and completes pairing through the extension origin', async () => {
    const service = createPairingService({ storePath: tmpStore(), capabilities, allowedExtensionIds: ['abc'] });
    const server = createPairingHttpServer(service, { host: '127.0.0.1', port: 0 });
    const address = await server.listen();
    const extension = 'chrome-extension://abc';
    try {
      const base = `http://127.0.0.1:${address.port}`;
      const identity = await (await fetch(`${base}/node/v1/identity`)).json() as { fingerprint: string };
      expect(identity.fingerprint).toBe(service.fingerprint);

      const detected = await (await fetch(`${base}/pair/v1/detect`, {
        method: 'POST',
        headers: { origin: extension },
      })).json() as { code: string; nodeId: string; endpoint: string };
      expect(detected.code).toBeTruthy();
      expect(detected.nodeId).toBe(service.nodeId);
      expect(detected.endpoint).toContain('127.0.0.1');

      const blocked = await fetch(`${base}/pair/v1/detect`, {
        method: 'POST',
        headers: { origin: 'https://evil.example' },
      });
      expect(blocked.status).toBe(403);

      const info = await (await fetch(`${base}/pair/v1/info?code=${encodeURIComponent(detected.code)}`, {
        headers: { origin: extension },
      })).json() as { nodeId: string; challenge: string };
      expect(info.nodeId).toBe(service.nodeId);

      const device = deviceKey();
      const completed = await (await fetch(`${base}/pair/v1/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: extension },
        body: JSON.stringify({
          code: detected.code,
          devicePublicKey: device.publicKey,
          deviceSignature: device.sign(info.challenge),
          scopes: ['p2p.pubsub'],
        }),
      })).json() as { token: string };
      expect(completed.token).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  // ── OMN-177 (HTTP) ─────────────────────────────────────────────────────────
  it('OMN-177: refuses header-less requests and ignores a body-supplied origin', async () => {
    const service = createPairingService({ storePath: tmpStore(), capabilities, allowedExtensionIds: ['abc'] });
    const server = createPairingHttpServer(service, { host: '127.0.0.1', port: 0 });
    const address = await server.listen();
    const extension = 'chrome-extension://abc';
    try {
      const base = `http://127.0.0.1:${address.port}`;

      const detect = await fetch(`${base}/pair/v1/detect`, { method: 'POST' });
      expect(detect.status).toBe(403);

      const invitation = service.createInvitation();
      const info = await fetch(`${base}/pair/v1/info?code=${encodeURIComponent(invitation.code)}`);
      expect(info.status).toBe(403);

      const device = deviceKey();
      const detected = await (await fetch(`${base}/pair/v1/detect`, {
        method: 'POST',
        headers: { origin: extension },
      })).json() as { code: string };
      const challenge = await (await fetch(`${base}/pair/v1/info?code=${encodeURIComponent(detected.code)}`, {
        headers: { origin: extension },
      })).json() as { challenge: string };

      // Header-less completion is refused ...
      const noHeader = await fetch(`${base}/pair/v1/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: detected.code,
          devicePublicKey: device.publicKey,
          deviceSignature: device.sign(challenge.challenge),
        }),
      });
      expect(noHeader.status).toBe(403);

      // ... and a trusted-looking origin in the body does not stand in for the
      // header.
      const bodyOrigin = await fetch(`${base}/pair/v1/complete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: detected.code,
          devicePublicKey: device.publicKey,
          deviceSignature: device.sign(challenge.challenge),
          origin: extension,
        }),
      });
      expect(bodyOrigin.status).toBe(403);
      expect(service.listClients()).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  // ── R2-HOST-8 ──────────────────────────────────────────────────────────────
  it('R2-HOST-8: only configured extension ids pair, and /detect fails closed', async () => {
    const service = createPairingService({
      storePath: tmpStore(),
      capabilities,
      allowedExtensionIds: ['totem-extension-id'],
    });
    // The scheme alone is not an identity: another installed extension is not
    // this node's extension.
    expect(service.allowsOrigin('chrome-extension://totem-extension-id')).toBe(true);
    expect(service.allowsOrigin('chrome-extension://some-other-extension')).toBe(false);
    expect(service.allowsOrigin('moz-extension://some-other-extension')).toBe(false);
    // Nothing configured => the extension flow is closed (fail closed).
    const closed = createPairingService({ storePath: tmpStore(), capabilities });
    expect(closed.allowsOrigin('chrome-extension://totem-extension-id')).toBe(false);

    const server = createPairingHttpServer(service, { host: '127.0.0.1', port: 0 });
    const address = await server.listen();
    try {
      const base = `http://127.0.0.1:${address.port}`;
      const stranger = await fetch(`${base}/pair/v1/detect`, {
        method: 'POST',
        headers: { origin: 'chrome-extension://some-other-extension' },
      });
      expect(stranger.status).toBe(403);
      const strangerInfo = await fetch(`${base}/pair/v1/info?code=not-a-code`, {
        headers: { origin: 'chrome-extension://some-other-extension' },
      });
      expect(strangerInfo.status).toBe(403);

      const allowed = await fetch(`${base}/pair/v1/detect`, {
        method: 'POST',
        headers: { origin: 'chrome-extension://totem-extension-id' },
      });
      expect(allowed.status).toBe(200);
      expect(((await allowed.json()) as { code?: string }).code).toBeTruthy();
    } finally {
      await server.close();
    }
  });
});
