#!/usr/bin/env node
/**
 * TTI-009 — combined QVAC + Hyperswarm + Omnia reference app.
 *
 * One agent process:
 *
 *   1. QVAC drafts a payment intent (real @totemsdk/qvac provider; the runtime
 *      is scripted offline, native with `--live-qvac`).
 *   2. The wallet's AgentPolicy (the same object Omnia's executeIntent takes)
 *      reserves/commits the spend. Over-cap intents never leave the agent.
 *   3. The approved order is broadcast over a hardened p2p-hub (mandatory auth,
 *      topic allowlist, per-peer buffer cap).
 *   4. The demo proves the two isolation properties that matter:
 *        - a peer cannot publish to a topic it never joined;
 *        - a peer that floods without a frame boundary is dropped.
 *
 * Run:
 *   node src/app.mjs
 *   node src/app.mjs --live-qvac
 *   node src/app.mjs --live-hyperswarm
 */

import { pathToFileURL } from 'node:url';
import { createP2PHub } from '@totemsdk/p2p-hub';
import { bytesToBase64 } from '@totemsdk/pubsub-transport';
import { LoopbackClient, LoopbackNetwork } from './loopback.mjs';
import {
  buildPolicy,
  buildProposal,
  createLiveQvacRuntime,
  createProvider,
  createScriptedRuntime,
  draftIntent,
} from './agent.mjs';
import {
  commitSettlement,
  policyLine,
  releaseSettlement,
  reserveSettlement,
} from './settlement.mjs';

const TOPIC = 'totem.demo.orders.MINIMA_USDT';
const TOKEN = 'demo-only-token';
const PRINCIPAL = 'principal:demo-buyer';
const MAX_BUFFER_BYTES = 256 * 1024;

export async function runDemo({ liveHyperswarm = false, liveQvac = false, quiet = false } = {}) {
  const log = quiet ? () => {} : (...args) => console.log('[tti-009]', ...args);

  const network = liveHyperswarm ? await createLiveNetwork() : new LoopbackNetwork();
  const hub = createP2PHub({
    network,
    // Hardened hub defaults: no anonymous clients, no arbitrary topics, bounded
    // per-peer buffering.
    requireAuth: true,
    token: TOKEN,
    allowedTopicPrefixes: ['totem.demo'],
    maxPayloadBytes: 32 * 1024,
    maxBufferBytes: MAX_BUFFER_BYTES,
  });
  log(`hub ${hub.hubId} started over ${liveHyperswarm ? 'Hyperswarm' : 'loopback'}`);

  const buyer = new LoopbackClient('buyer');
  const indexer = new LoopbackClient('indexer');
  hub.attachClient(buyer);
  hub.attachClient(indexer);

  for (const client of [buyer, indexer]) {
    client.emit({ op: 'hello', token: TOKEN });
    client.emit({ op: 'sub', topic: TOPIC, id: `sub-${client.id}` });
  }
  await tick();

  const peer = liveHyperswarm ? undefined : network.connectPeer([TOPIC]);

  const runtime = liveQvac ? await createLiveQvacRuntime() : createScriptedRuntime();
  const provider = createProvider(runtime);
  const policy = buildPolicy({ perTx: '10000', perDay: '50000' });
  log(`agent runtime: ${liveQvac ? runtime.identity.name : 'scripted'} · policy: perTx=10000 perDay=50000`);

  // ── Scenario 1: an in-policy intent settles and is broadcast ─────────────
  const intent = await draftIntent(provider, {
    prompt: 'Draft a payment intent for two coffees at the market stall.',
    requestId: 'tti009-intent-ok',
  });
  const proposal = buildProposal({ principal: PRINCIPAL, intent });
  log(`intent: ${intent.amount} ${intent.tokenId ?? '0x00'} → ${intent.recipient}`);

  const decision = await reserveSettlement(policy, proposal);
  log(`policy: ${policyLine(decision)}`);
  if (decision.outcome !== 'approved') {
    throw new Error(`expected the in-policy intent to be approved, got ${decision.outcome}`);
  }

  const before = indexer.received(TOPIC).length;
  buyer.emit({
    op: 'pub',
    topic: TOPIC,
    payload: bytesToBase64(
      new TextEncoder().encode(
        JSON.stringify({
          orderId: proposal.id,
          amount: intent.amount,
          tokenId: intent.tokenId,
          recipient: intent.recipient,
          policyOutcome: decision.outcome,
        }),
      ),
    ),
    id: 'order-1',
  });
  await tick();
  const delivered = indexer.received(TOPIC).length - before;
  if (delivered !== 1) throw new Error(`expected the order to reach the indexer once, got ${delivered}`);
  if (peer && peer.sent.length !== 1) throw new Error(`expected the order to reach the DHT peer once, got ${peer.sent.length}`);
  await commitSettlement(policy, proposal);
  log('order broadcast + spend committed');

  // ── Scenario 2: an over-cap intent is rejected before any publish ────────
  const overCap = await draftIntent(provider, {
    prompt: 'OVER_CAP: draft a payment intent for a bulk order.',
    requestId: 'tti009-intent-over-cap',
  });
  const rejectedProposal = buildProposal({ principal: PRINCIPAL, intent: overCap });
  const rejected = await reserveSettlement(policy, rejectedProposal);
  log(`over-cap intent: ${policyLine(rejected)}`);
  if (rejected.outcome === 'approved') throw new Error('an over-cap intent was approved');
  await releaseSettlement(policy, rejectedProposal);

  // The app never publishes a rejected proposal; assert the wire is unchanged.
  if (indexer.received(TOPIC).length !== before + 1) {
    throw new Error('a rejected proposal reached the wire');
  }

  // ── Scenario 3: peer isolation + memory safety ────────────────────────────
  if (!liveHyperswarm) {
    const rogue = network.connectPeer([]);
    const baseline = indexer.received(TOPIC).length;
    network.injectPeer(rogue, {
      op: 'pub',
      topic: TOPIC,
      payload: bytesToBase64(new TextEncoder().encode('{"orderId":"rogue"}')),
    });
    await tick();
    if (indexer.received(TOPIC).length !== baseline) {
      throw new Error('a peer published to a topic it never joined');
    }
    log('peer isolation: unsubscribed peer publish dropped');

    rogue.connection.deliver(new Uint8Array(MAX_BUFFER_BYTES + 1));
    if (!rogue.closed) throw new Error('a flooding peer was not dropped');
    log('memory safety: flooding peer dropped at the buffer cap');
  }

  // ── Omnia handoff (documented seam) ───────────────────────────────────────
  log('Omnia handoff: pass the same policy to executeIntent(channel, intent, policy, leaseProvider)');
  log('✓ TTI-009 demo complete');

  await hub.close();
}

async function createLiveNetwork() {
  const { createHyperswarmHubNetwork } = await import('@totemsdk/p2p-hub');
  try {
    return await createHyperswarmHubNetwork({});
  } catch (error) {
    throw new Error(
      `--live-hyperswarm requires the optional \`hyperswarm\` dependency: ${error?.message ?? error}`,
    );
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const cli = new Set(process.argv.slice(2));
  runDemo({
    liveHyperswarm: cli.has('--live-hyperswarm'),
    liveQvac: cli.has('--live-qvac'),
  }).catch((error) => {
    console.error('[tti-009] FAILED:', error?.stack ?? error);
    process.exitCode = 1;
  });
}
