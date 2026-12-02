/**
 * RFC-062 — local node/extension pairing MVP.
 *
 * A loopback HTTP service issues one-time pairing codes, verifies the extension
 * origin, binds a device key and returns a scoped bearer token plus the node
 * identity/fingerprint and advertised capabilities (chain RPC, P2P hub, lease).
 *
 * OMN-177: a pairing code alone is not authority. The origin must be present
 * and allow-listed (default-deny), the origin is taken from the request header
 * only (never from the body), and the device must prove possession of the key
 * it registers by signing the server's challenge.
 *
 * OMN-210: the store is loaded fail-closed. A missing file bootstraps a new
 * identity; an unreadable or corrupt file aborts startup with the path instead
 * of silently rotating the node identity, and writes are atomic
 * (temp + fsync + rename) so an interrupted write cannot destroy it.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

export interface PairingCapabilities {
  chain?: { rpcUrl: string; network: string; genesisHash?: string };
  lease?: { modes: Array<'local' | 'hybrid'>; onchainWatermarkUrl?: string };
  omnia?: { relayUrl?: string; hostControlUrl?: string; transportPubkey?: string };
  p2p?: { hubUrl: string; token?: string; scopes: Array<'p2p.pubsub'>; topicPrefixes?: string[] };
}

interface StoredIdentity {
  publicKey: string;
  privateKey: string;
  createdAt: number;
}

export interface LinkedClient {
  clientId: string;
  origin: string;
  devicePublicKey: string;
  scopes: string[];
  tokenHash: string;
  createdAt: number;
  lastUsedAt: number;
  revokedAt?: number;
}

interface StoreFile {
  identity: StoredIdentity;
  clients: Record<string, LinkedClient>;
}

export interface PairingInvitation {
  endpoint: string;
  code: string;
  nodeId: string;
  fingerprint: string;
  network: string;
  scopes: string[];
  capabilities: PairingCapabilities;
  expiresAt: number;
}

export interface PairingServiceOptions {
  storePath: string;
  endpoint?: string;
  network?: string;
  ttlMs?: number;
  allowedOrigins?: string[];
  /**
   * R2-HOST-8: browser-extension ids this node pairs with (for example
   * `chrome-extension://<id>` or just `<id>`). An extension origin is only
   * trusted for one of these ids; the previous rule trusted *any*
   * `chrome-extension://` origin, which is every extension on the machine.
   * An empty list fails closed for extension origins unless `allowedOrigins`
   * names the exact extension origin.
   */
  allowedExtensionIds?: string[];
  scopes?: string[];
  capabilities?: PairingCapabilities;
  now?: () => number;
}

export interface PairingCompleteInput {
  code: string;
  devicePublicKey: string;
  origin: string;
  scopes?: string[];
  /**
   * OMN-177: signature over the pairing challenge (returned by `info`) made by
   * the device key. Proves possession of the key being registered.
   */
  deviceSignature?: string;
}

export interface PairingService {
  readonly nodeId: string;
  readonly fingerprint: string;
  readonly network: string;
  readonly scopes: string[];
  readonly capabilities: PairingCapabilities;
  createInvitation(): PairingInvitation;
  info(code: string): Omit<PairingInvitation, 'code' | 'endpoint'> & { challenge: string };
  complete(input: PairingCompleteInput): { token: string; clientId: string; node: { nodeId: string; fingerprint: string; network: string }; capabilities: PairingCapabilities };
  identity(): { nodeId: string; fingerprint: string; publicKey: string; network: string; capabilities: PairingCapabilities };
  listClients(): LinkedClient[];
  revoke(clientId: string): boolean;
  allowsOrigin(origin?: string): boolean;
}

interface Session {
  hash: string;
  expiresAt: number;
  attempts: number;
  /** OMN-177: single-use nonce the device key must sign to complete pairing. */
  challenge: string;
}

function sha256(value: string | Uint8Array): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * R2-HOST-8: parse a browser-extension origin into its id.
 *
 * `chrome-extension://<id>` / `moz-extension://<id>` — nothing else. The id is
 * the only part of the origin that identifies which extension is calling, so
 * the pair allow-list has to match on it rather than on the scheme.
 */
const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension):\/\/([a-z0-9][a-z0-9._-]*)$/i;

export function extensionIdOf(origin?: string): string | undefined {
  if (!origin) return undefined;
  const match = EXTENSION_ORIGIN.exec(origin.trim());
  return match ? match[2].toLowerCase() : undefined;
}

export function isExtensionOrigin(origin?: string): boolean {
  return extensionIdOf(origin) !== undefined;
}

/** Ed25519 SPKI DER prefix for a raw 32-byte public key. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * Parse a device public key in SPKI/PEM, or raw 32-byte hex/base64 form.
 * Returns null when it is not a usable ed25519 key.
 */
function parseDevicePublicKey(value: string): crypto.KeyObject | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const unprefixed = trimmed.replace(/^0x/i, '');
  const looksHex = /^[0-9a-f]+$/i.test(unprefixed) && unprefixed.length % 2 === 0;
  const raw = (): Buffer => Buffer.from(unprefixed, looksHex ? 'hex' : 'base64');
  const attempts: Array<() => crypto.KeyObject> = [];
  if (trimmed.includes('BEGIN PUBLIC KEY')) attempts.push(() => crypto.createPublicKey(trimmed));
  attempts.push(() => crypto.createPublicKey({ key: raw(), format: 'der', type: 'spki' }));
  attempts.push(() => crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw()]),
    format: 'der',
    type: 'spki',
  }));
  for (const attempt of attempts) {
    try {
      const key = attempt();
      if (key.asymmetricKeyType === 'ed25519') return key;
    } catch {
      // try the next encoding
    }
  }
  return null;
}

function verifyDeviceProof(key: crypto.KeyObject, message: Uint8Array, signature: string): boolean {
  const trimmed = signature.trim();
  if (!trimmed) return false;
  const candidates: Buffer[] = [];
  const hex = trimmed.replace(/^0x/i, '');
  if (/^[0-9a-f]+$/i.test(hex) && hex.length % 2 === 0) candidates.push(Buffer.from(hex, 'hex'));
  try {
    candidates.push(Buffer.from(trimmed, 'base64'));
  } catch {
    // ignore
  }
  for (const candidate of candidates) {
    try {
      if (crypto.verify(null, message, key, candidate)) return true;
    } catch {
      // try the next encoding
    }
  }
  return false;
}

/**
 * OMN-210: distinguish "absent" (bootstrap) from "unreadable/corrupt" (fail
 * closed). A corrupt store must never silently rotate the node identity.
 */
function loadStore(storePath: string): StoreFile {
  let raw: string;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      const identity = generateIdentity();
      const store: StoreFile = { identity, clients: {} };
      writeStore(storePath, store);
      return store;
    }
    throw new Error(
      `pairing store ${storePath} is unreadable (${code ?? String(error)}); refusing to regenerate the node identity`,
      { cause: error },
    );
  }
  let parsed: StoreFile;
  try {
    parsed = JSON.parse(raw) as StoreFile;
  } catch (error) {
    throw new Error(
      `pairing store ${storePath} is corrupt (invalid JSON); refusing to regenerate the node identity`,
      { cause: error },
    );
  }
  if (
    !parsed
    || typeof parsed !== 'object'
    || !parsed.identity
    || typeof parsed.identity.publicKey !== 'string'
    || parsed.identity.publicKey.length === 0
    || typeof parsed.identity.privateKey !== 'string'
    || parsed.identity.privateKey.length === 0
  ) {
    throw new Error(
      `pairing store ${storePath} is corrupt (missing node identity); refusing to regenerate the node identity`,
    );
  }
  const clients = parsed.clients ?? {};
  if (typeof clients !== 'object' || Array.isArray(clients)) {
    throw new Error(`pairing store ${storePath} is corrupt (clients is not an object)`);
  }
  return { identity: parsed.identity, clients };
}

function generateIdentity(): StoredIdentity {
  const pair = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    createdAt: Date.now(),
  };
}

/** OMN-210: temp file in the same directory, fsync, rename, fsync the directory. */
function writeStore(storePath: string, store: StoreFile): void {
  const directory = path.dirname(storePath);
  fs.mkdirSync(directory, { recursive: true });
  const temp = path.join(directory, `.${path.basename(storePath)}.${process.pid}.${Date.now()}.tmp`);
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(store, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, storePath);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // best effort
    }
    throw error;
  }
  try {
    const dirFd = fs.openSync(directory, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Directory fsync is best-effort (not supported on every platform).
  }
}

export function createPairingService(options: PairingServiceOptions): PairingService {
  const now = options.now ?? (() => Date.now());
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const endpoint = options.endpoint ?? 'http://127.0.0.1:7789';
  const network = options.network ?? 'minima';
  const scopes = options.scopes ?? ['chain.read', 'chain.submit', 'p2p.pubsub'];
  const capabilities = options.capabilities ?? {};
  const store = loadStore(options.storePath);
  const sessions = new Map<string, Session>();
  const publicKeyBytes = Buffer.from(store.identity.publicKey, 'base64');
  const fingerprint = sha256(publicKeyBytes);
  const nodeId = fingerprint.slice(0, 16);

  /**
   * R2-HOST-8: the ids this node will pair with. Explicit extension origins in
   * `allowedOrigins` count as configured ids too.
   */
  const allowedExtensionIds = new Set<string>();
  for (const value of options.allowedExtensionIds ?? []) {
    const id = extensionIdOf(value) ?? value.trim().toLowerCase();
    if (id) allowedExtensionIds.add(id);
  }
  for (const origin of options.allowedOrigins ?? []) {
    const id = extensionIdOf(origin);
    if (id) allowedExtensionIds.add(id);
  }

  const persist = (): void => {
    writeStore(options.storePath, store);
  };

  // OMN-177: default-deny. A missing Origin is not "native, therefore trusted":
  // any local process (or anything that reaches the loopback port and strips the
  // header) could otherwise obtain a code and complete pairing.
  //
  // R2-HOST-8: "is an extension origin" is not an identity. Only ids configured
  // here (or listed verbatim in allowedOrigins) pass; with none configured the
  // extension flow is closed rather than open to every installed extension.
  const allowsOrigin = (origin?: string): boolean => {
    if (!origin) return false;
    if (options.allowedOrigins && options.allowedOrigins.length > 0) {
      return options.allowedOrigins.includes(origin);
    }
    const extensionId = extensionIdOf(origin);
    return extensionId !== undefined && allowedExtensionIds.has(extensionId);
  };

  const baseInfo = () => ({
    nodeId,
    fingerprint,
    network,
    scopes,
    capabilities,
  });

  return {
    nodeId,
    fingerprint,
    network,
    scopes,
    capabilities,

    createInvitation() {
      const code = crypto.randomBytes(18).toString('base64url');
      const hash = sha256(code);
      const expiresAt = now() + ttlMs;
      sessions.set(hash, {
        hash,
        expiresAt,
        attempts: 0,
        // OMN-177: the device signs this, not the (public) code.
        challenge: crypto.randomBytes(32).toString('base64url'),
      });
      // Opportunistic cleanup; expired sessions cannot be completed.
      for (const [key, session] of sessions) {
        if (session.expiresAt <= now()) sessions.delete(key);
      }
      return { endpoint, code, ...baseInfo(), expiresAt };
    },

    info(code) {
      const session = sessions.get(sha256(code));
      if (!session || session.expiresAt <= now()) throw new Error('Invalid or expired pairing code');
      return { ...baseInfo(), expiresAt: session.expiresAt, challenge: session.challenge };
    },

    complete({ code, devicePublicKey, origin, scopes: requested, deviceSignature }) {
      const hash = sha256(code);
      const session = sessions.get(hash);
      if (!session || session.expiresAt <= now()) {
        sessions.delete(hash);
        throw new Error('Invalid or expired pairing code');
      }
      // OMN-177: the origin is the request header, and it must be allow-listed.
      if (!allowsOrigin(origin)) throw new Error('Origin not allowed for pairing');
      if (!devicePublicKey) throw new Error('devicePublicKey is required');
      // OMN-177: registering a key requires proving possession of it.
      if (!deviceSignature) {
        throw new Error('deviceSignature over the pairing challenge is required to prove the device key');
      }
      const deviceKey = parseDevicePublicKey(devicePublicKey);
      if (!deviceKey) throw new Error('devicePublicKey is not a usable ed25519 public key');
      if (!verifyDeviceProof(deviceKey, Buffer.from(session.challenge, 'utf8'), deviceSignature)) {
        session.attempts += 1;
        if (session.attempts >= 5) sessions.delete(hash);
        throw new Error('deviceSignature does not verify against devicePublicKey');
      }
      const granted = requested ?? scopes;
      if (granted.some((scope) => !scopes.includes(scope))) throw new Error('Requested scope is not offered');
      const token = crypto.randomBytes(32).toString('base64url');
      const clientId = `pair-${crypto.randomBytes(8).toString('hex')}`;
      const canonicalKey = deviceKey.export({ type: 'spki', format: 'der' }).toString('base64');
      store.clients[clientId] = {
        clientId,
        origin,
        devicePublicKey: canonicalKey,
        scopes: granted,
        tokenHash: sha256(token),
        createdAt: now(),
        lastUsedAt: now(),
      };
      persist();
      sessions.delete(hash);
      return {
        token,
        clientId,
        node: { nodeId, fingerprint, network },
        capabilities,
      };
    },

    identity() {
      return {
        nodeId,
        fingerprint,
        publicKey: store.identity.publicKey,
        network,
        capabilities,
      };
    },

    listClients() {
      return Object.values(store.clients);
    },

    revoke(clientId) {
      const client = store.clients[clientId];
      if (!client) return false;
      client.revokedAt = now();
      persist();
      return true;
    },

    allowsOrigin,
  };
}

export interface PairingHttpServerOptions {
  host?: string;
  port: number;
  maxBodyBytes?: number;
}

export interface PairingHttpServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  readonly address?: AddressInfo;
}

export function createPairingHttpServer(
  service: PairingService,
  options: PairingHttpServerOptions,
): PairingHttpServer {
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
  const detectLastAt = new Map<string, number>();
  const server = http.createServer(async (req, res) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const cors = (): void => {
      if (origin && service.allowsOrigin(origin)) {
        res.setHeader('access-control-allow-origin', origin);
        res.setHeader('vary', 'Origin');
      }
      res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
    };
    cors();
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }
    const send = (status: number, body: unknown): void => {
      const payload = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    };
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method === 'POST' && url.pathname === '/pair/v1/detect') {
        // Auto-detection is deliberately extension-only. It returns a fresh
        // one-time code, but still requires the user to review and confirm.
        // OMN-177: a header-less request is refused (default-deny), not treated
        // as a trusted local caller.
        // R2-HOST-8: and the extension must be one this node is configured to
        // pair with — a bare `chrome-extension://` scheme matched every
        // extension installed on the machine and was handed a code.
        if (!origin || !isExtensionOrigin(origin) || !service.allowsOrigin(origin)) {
          return send(403, { error: 'Pairing detection is only available to the configured Totem extension' });
        }
        const now = Date.now();
        const last = detectLastAt.get(origin) ?? 0;
        if (now - last < 1000) return send(429, { error: 'Slow down' });
        detectLastAt.set(origin, now);
        res.setHeader('cache-control', 'no-store');
        return send(200, service.createInvitation());
      }
      if (req.method === 'GET' && url.pathname === '/healthz') return send(200, { ok: true });
      if (req.method === 'GET' && url.pathname === '/node/v1/identity') return send(200, service.identity());
      if (req.method === 'GET' && url.pathname === '/pair/v1/info') {
        const code = url.searchParams.get('code');
        if (!code) return send(400, { error: 'code is required' });
        // OMN-177: info returns the device challenge, so it is origin-gated too.
        if (!service.allowsOrigin(origin)) return send(403, { error: 'Origin not allowed' });
        return send(200, service.info(code));
      }
      if (req.method === 'POST' && url.pathname === '/pair/v1/complete') {
        const body = await readBody(req, maxBodyBytes);
        const parsed = JSON.parse(body) as {
          code?: string;
          devicePublicKey?: string;
          deviceSignature?: string;
          origin?: string;
          scopes?: string[];
        };
        if (!parsed.code || !parsed.devicePublicKey) return send(400, { error: 'code and devicePublicKey are required' });
        if (!parsed.deviceSignature) {
          return send(400, { error: 'deviceSignature over the pairing challenge is required' });
        }
        // OMN-177: the origin is only ever the request header. A body-supplied
        // origin is ignored (it was previously preferred over the header).
        if (!service.allowsOrigin(origin)) return send(403, { error: 'Origin not allowed for pairing' });
        return send(200, service.complete({
          code: parsed.code,
          devicePublicKey: parsed.devicePublicKey,
          deviceSignature: parsed.deviceSignature,
          origin: origin!,
          scopes: parsed.scopes,
        }));
      }
      send(404, { error: 'Not found' });
    } catch (error) {
      send(400, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  let address: AddressInfo | undefined;
  return {
    get address() { return address; },
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port, options.host ?? '127.0.0.1', () => {
        server.off('error', reject);
        address = server.address() as AddressInfo;
        resolve({ host: address.address, port: address.port });
      });
    }),
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > limit) throw new Error('Request body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}
