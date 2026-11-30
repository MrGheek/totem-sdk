import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { init } from '../../../packages/core/dist/index.js';
import { runProfileConformance } from '../../../packages/act-core/dist/index.js';
import {
  createJsonNav2Codec,
  createNav2Definitions,
  createNav2Profile,
  createWaypointPlan,
  runNav2Conformance,
} from '../../../packages/edge-ros2/dist/governed/index.js';

// hashCanonical uses the async WASM kernel in the ESM build; initialize it
// before preparing digests (same pattern as the MAVLink qualification).
const coreGlue = new URL('../../../packages/core-wasm/pkg-web/totemsdk_core_wasm.js', import.meta.url);
await init({ module_or_path: readFileSync(new URL('./totemsdk_core_wasm_bg.wasm', coreGlue)) });

const codec = createJsonNav2Codec();

const robot = {
  robotId: 'R1',
  maxSpeedMetresPerSecond: '1.5',
  maxDurationSeconds: '600',
  baseFrameId: 'base_link',
};

const destinations = [
  { destinationId: 'dock', frameId: 'map', x: '1', y: '2', yaw: '0', maxSpeedMetresPerSecond: '1' },
  { destinationId: 'hall', frameId: 'map', x: '5', y: '6', yaw: '1.57', maxSpeedMetresPerSecond: '0.8' },
];

const plan = createWaypointPlan({ planId: 'p1', destinations: ['dock', 'hall'] });

function tfMessage(x, y) {
  return {
    data: new TextEncoder().encode(JSON.stringify({
      transforms: [{
        header: { frame_id: 'map' },
        child_frame_id: 'base_link',
        transform: { translation: { x, y }, rotation: { z: 0, w: 1 } },
      }],
    })),
    type: 'tf2_msgs/msg/TFMessage',
    receivedAt: Date.now(),
  };
}

function decodeGoal(message) {
  const body = JSON.parse(new TextDecoder().decode(message.data));
  const position = body.pose.pose.position;
  return { x: Number(position.x), y: Number(position.y) };
}

/**
 * Deterministic Nav2 stand-in. It implements the *transport* the governed layer
 * sees: a stateful action server, a TF broadcaster and a cmd_vel sink.
 */
class SimulatedNav2 {
  constructor() {
    this.goals = new Map();
    this.sentGoals = [];
    this.published = [];
    this.pose = { x: 0, y: 0 };
    this.dropped = false;
    this.forgotten = new Set();
  }

  async init() {}
  async shutdown() {}

  async createPublisher(topic, type) {
    const published = this.published;
    return {
      async publish(message) { published.push({ topic, type, message }); },
      async destroy() {},
    };
  }

  async createSubscription(topic, _type, handler) {
    const pose = this.pose;
    if (topic === '/tf') setTimeout(() => handler(tfMessage(pose.x, pose.y)), 0);
    return { async destroy() {} };
  }

  async createClient() { return { async call() { return tfMessage(0, 0); }, async destroy() {} }; }
  async createService() { return { async destroy() {} }; }
  onError() { return () => {}; }

  async createActionClient(action, actionType) {
    const server = this;
    return {
      async sendGoal(goal) {
        const target = decodeGoal(goal.goal);
        server.sentGoals.push({ id: goal.id, action, actionType, target });
        server.goals.set(goal.id, { status: 'executing', target, step: 0 });
        return { goalId: goal.id };
      },
      async getFeedback(goalId) {
        if (server.dropped) return undefined;
        const goal = server.goals.get(goalId);
        if (!goal || server.forgotten.has(goalId)) return undefined;
        return server.feedbackOf(goalId, goal);
      },
      async getResult(goalId) {
        if (server.dropped) return undefined;
        const goal = server.goals.get(goalId);
        if (!goal || server.forgotten.has(goalId)) return undefined;
        if (!['succeeded', 'aborted', 'canceled'].includes(goal.status)) return undefined;
        return { goalId, status: goal.status };
      },
      async cancel(goalId) {
        const goal = server.goals.get(goalId);
        if (!goal) throw new Error(`unknown goal ${goalId}`);
        if (goal.status === 'executing') goal.status = 'canceling';
      },
      async attach(goalId) {
        if (server.dropped || server.forgotten.has(goalId)) return undefined;
        const goal = server.goals.get(goalId);
        return goal ? server.feedbackOf(goalId, goal) : undefined;
      },
      async destroy() {},
    };
  }

  feedbackOf(goalId, goal) {
    return {
      goalId,
      status: goal.status,
      progress: { fraction: goal.step / 4, remainingMetres: '1.5' },
      at: Date.now(),
    };
  }

  /** Advance the simulated server: executing → succeeded, canceling → canceled. */
  advance() {
    for (const goal of this.goals.values()) {
      if (goal.status === 'executing') {
        goal.status = 'succeeded';
        this.pose = { ...goal.target };
      } else if (goal.status === 'canceling') {
        goal.status = 'canceled';
      }
    }
  }

  drop() { this.dropped = true; }
  reconnect() { this.dropped = false; }
  forget(goalId) { this.forgotten.add(goalId); }
}

function definitionsFor(server) {
  return createNav2Definitions({
    transport: server,
    site: 'site',
    robots: [robot],
    destinations,
    plans: [plan],
    poseTimeoutMs: 100,
    resultTimeoutMs: 0,
  });
}

function prepared(operationId, command) {
  return {
    kind: 'test',
    command,
    definitionVersion: 1,
    schemaHash: 's',
    preparedCommandHash: 'p',
    parameters: {},
    context: {},
    commitmentHash: 'c',
    operationId,
  };
}

function record(operationId) {
  return { operationId, status: 'accepted', attempts: 1, updatedAt: Date.now() };
}

test('Nav2 conformance harness passes a compliant action server', async () => {
  const server = new SimulatedNav2();
  const report = await runNav2Conformance(server, {
    site: 'site',
    robots: [robot],
    destinations,
    plans: [plan],
    robot: 'R1',
    destination: 'dock',
    planId: 'p1',
    planDigest: plan.planDigest,
  });
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
  for (const name of [
    'action-client-available',
    'destinations-valid',
    'destination-registered',
    'plan-valid',
    'plan-digest-binding',
    'navigate-prepare',
    'navigate-dispatch',
    'acceptance-is-not-completion',
    'attach-without-resend',
    'cancel-is-not-success',
    'safe-state-stop',
  ]) {
    const check = report.checks.find((candidate) => candidate.name === name);
    assert.ok(check, `missing check ${name}`);
    assert.equal(check.ok, true, `${name}: ${check.detail ?? ''}`);
  }
});

test('acceptance is not completion; arrival is observed through TF', async () => {
  const server = new SimulatedNav2();
  const navigate = definitionsFor(server).find((d) => d.kind === 'nav:navigateToPose');
  const preparedNav = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
  const op = prepared('nav-op', preparedNav.command);

  const dispatched = await navigate.actuate(op);
  assert.equal(dispatched.ok, true);
  assert.equal(server.sentGoals.length, 1);

  const accepted = await navigate.async.reconcile(op, record('nav-op'));
  assert.equal(accepted.status, 'running');

  server.advance();
  const confirmed = await navigate.async.reconcile(op, record('nav-op'));
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.result.pose.x, '1');
  assert.equal(confirmed.result.pose.y, '2');
});

test('cancel stays unresolved until the server observes it', async () => {
  const server = new SimulatedNav2();
  const navigate = definitionsFor(server).find((d) => d.kind === 'nav:navigateToPose');
  const preparedNav = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
  const op = prepared('cancel-op', preparedNav.command);
  await navigate.actuate(op);

  await navigate.async.cancel(op, record('cancel-op'));
  assert.equal(server.goals.get('cancel-op').status, 'canceling');
  assert.equal(server.published.at(-1).topic, '/cmd_vel');

  const pending = await navigate.async.reconcile(op, record('cancel-op'));
  assert.notEqual(pending.status, 'confirmed');
  assert.equal(pending.status, 'running');

  server.advance();
  const canceled = await navigate.async.reconcile(op, record('cancel-op'));
  assert.equal(canceled.status, 'failed');
  assert.match(canceled.error, /canceled/);
});

test('a DDS drop re-attaches to the same goal instead of re-sending', async () => {
  const server = new SimulatedNav2();
  const navigate = definitionsFor(server).find((d) => d.kind === 'nav:navigateToPose');
  const preparedNav = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
  const op = prepared('drop-op', preparedNav.command);
  await navigate.actuate(op);

  server.drop();
  const duringDrop = await navigate.async.reconcile(op, record('drop-op'));
  assert.equal(duringDrop.status, 'unknown');

  server.reconnect();
  const reattached = await navigate.async.reconcile(op, record('drop-op'));
  assert.equal(reattached.status, 'running');
  assert.equal(server.sentGoals.length, 1);
});

test('a forgotten goal is reported unknown, never re-sent', async () => {
  const server = new SimulatedNav2();
  const navigate = definitionsFor(server).find((d) => d.kind === 'nav:navigateToPose');
  const preparedNav = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
  const op = prepared('forgotten-op', preparedNav.command);
  await navigate.actuate(op);

  server.forget('forgotten-op');
  const progress = await navigate.async.reconcile(op, record('forgotten-op'));
  assert.equal(progress.status, 'unknown');
  assert.match(progress.progress.detail, /will not re-send/);
  assert.equal(server.sentGoals.length, 1);
});

test('caller-supplied result data is never trusted over the transport', async () => {
  const server = new SimulatedNav2();
  const navigate = definitionsFor(server).find((d) => d.kind === 'nav:navigateToPose');
  const preparedNav = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
  const op = prepared('spoof-op', preparedNav.command);
  await navigate.actuate(op);

  const spoofed = { ...record('spoof-op'), result: { status: 'succeeded' } };
  const progress = await navigate.async.reconcile(op, spoofed);
  assert.equal(progress.status, 'running');
});

test('adversarial goals are refused before dispatch', async () => {
  const server = new SimulatedNav2();
  const navigate = definitionsFor(server).find((d) => d.kind === 'nav:navigateToPose');

  await assert.rejects(
    navigate.prepare({ robot: 'R1', destination: 'dock', maxSpeedMetresPerSecond: { value: 5, unit: 'm/s' } }, {}),
    /exceeds the destination speed ceiling/,
  );
  await assert.rejects(
    navigate.prepare({ robot: 'R1', destination: 'dock', planId: 'p1', planDigest: 'forged' }, {}),
    /digest mismatch/,
  );
  await assert.rejects(
    navigate.prepare({ robot: 'R1', destination: 'unknown' }, {}),
    /not registered/,
  );
  await assert.rejects(
    navigate.prepare({ robot: 'R9', destination: 'dock' }, {}),
    /robot 'R9' is not registered/,
  );
  assert.equal(server.sentGoals.length, 0);
});

test('the navigation profile is conformant', () => {
  const profile = createNav2Profile({ site: 'site', robots: [robot], destinations });
  const report = runProfileConformance(profile);
  assert.equal(report.ok, true, JSON.stringify(report.issues));
});
