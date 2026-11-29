/**
 * Offline transport for the reference app.
 *
 * Implements the same `HubNetwork` / `HubClient` seams `@totemsdk/p2p-hub`
 * uses for Hyperswarm and the loopback WebSocket bridge, so the demo exercises
 * the real hub (auth, topic isolation, size caps, refcounting) without a live
 * DHT. `--live-hyperswarm` swaps this for `createHyperswarmHubNetwork`.
 */

import { deriveTopicKey } from '@totemsdk/p2p-hub';

export class LoopbackNetwork {
  /** topic hex → refcount, mirroring the DHT join/leave surface. */
  joined = new Map();
  #handlers = [];

  async join(topic) {
    const key = hex(topic);
    this.joined.set(key, (this.joined.get(key) ?? 0) + 1);
  }

  async leave(topic) {
    const key = hex(topic);
    const next = (this.joined.get(key) ?? 0) - 1;
    if (next <= 0) this.joined.delete(key);
    else this.joined.set(key, next);
  }

  onConnection(handler) {
    this.#handlers.push(handler);
    return () => {
      this.#handlers = this.#handlers.filter((h) => h !== handler);
    };
  }

  /**
   * Simulate a remote peer that joined `topics` and dialed the hub. Returns a
   * handle exposing the frames it received, for assertions in the demo.
   */
  connectPeer(topics) {
    const peer = new LoopbackPeer();
    const keys = topics.map((topic) => hex(deriveTopicKey(topic)));
    for (const handler of this.#handlers) handler(peer.connection, keys);
    return peer;
  }

  /** Deliver a frame from a remote peer into the hub. */
  injectPeer(peer, frame) {
    peer.connection.deliver(new TextEncoder().encode(JSON.stringify(frame)));
  }
}

class LoopbackPeer {
  sent = [];
  connection;
  closed = false;

  constructor() {
    this.connection = {
      remoteId: `peer-${Math.random().toString(16).slice(2, 8)}`,
      onData: (handler) => {
        this.#data.push(handler);
        return () => {
          this.#data = this.#data.filter((h) => h !== handler);
        };
      },
      onClose: (handler) => {
        this.#close.push(handler);
        return () => {
          this.#close = this.#close.filter((h) => h !== handler);
        };
      },
      send: (data) => {
        this.sent.push(data);
      },
      close: () => {
        this.closed = true;
        for (const handler of this.#close) handler();
      },
      deliver: (data) => {
        for (const handler of this.#data) handler(data);
      },
    };
  }

  #data = [];
  #close = [];

  /** Parse the frames this peer received. */
  frames() {
    return this.sent.map((data) => JSON.parse(new TextDecoder().decode(data)));
  }
}

/** Minimal in-process `HubClient` for a local subscriber/publisher. */
export class LoopbackClient {
  id;
  sent = [];
  closed = false;
  #frames = [];
  #close = [];

  constructor(id) {
    this.id = id;
  }

  send(frame) {
    this.sent.push(frame);
  }

  onFrame(handler) {
    this.#frames.push(handler);
    return () => {
      this.#frames = this.#frames.filter((h) => h !== handler);
    };
  }

  onClose(handler) {
    this.#close.push(handler);
    return () => {
      this.#close = this.#close.filter((h) => h !== handler);
    };
  }

  close() {
    this.closed = true;
    for (const handler of this.#close) handler();
  }

  emit(frame) {
    for (const handler of this.#frames) handler(frame);
  }

  received(topic) {
    return this.sent.filter((frame) => frame.op === 'msg' && frame.topic === topic);
  }
}

function hex(bytes) {
  return Buffer.from(bytes).toString('hex').toLowerCase();
}
