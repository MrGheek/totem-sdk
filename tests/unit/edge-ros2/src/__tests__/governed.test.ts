import { runProfileConformance } from '@totemsdk/act-core';
import type { PreparedDeviceOp } from '@totemsdk/act-core';
import {
  createNav2Definitions,
  createNav2Profile,
  createWaypointPlan,
  createJsonNav2Codec,
  deriveNav2Effects,
  nav2PlanDigest,
  navigationInterlocks,
  validateDestination,
  validateWaypointPlan,
  type Nav2Destination,
  type Nav2Robot,
} from '../../../../../packages/edge-ros2/src/governed/index.js';
import type {
  Ros2ActionClient,
  Ros2ActionFeedback,
  Ros2ActionGoal,
  Ros2ActionResult,
  Ros2Message,
  Ros2Publisher,
  Ros2Subscription,
  Ros2TransportPort,
} from '../../../../../packages/edge-ros2/src/transport.js';

const robot: Nav2Robot = {
  robotId: 'R1',
  maxSpeedMetresPerSecond: '1.5',
  maxDurationSeconds: '600',
  baseFrameId: 'base_link',
};

const destinations: Nav2Destination[] = [
  { destinationId: 'dock', frameId: 'map', x: '1', y: '2', yaw: '0', maxSpeedMetresPerSecond: '1' },
  { destinationId: 'hall', frameId: 'map', x: '5', y: '6', yaw: '1.57', maxSpeedMetresPerSecond: '0.8' },
];

const plan = createWaypointPlan({ planId: 'p1', destinations: ['dock', 'hall'] });

class FakeActionClient implements Ros2ActionClient {
  sent: Ros2ActionGoal[] = [];
  feedback: Ros2ActionFeedback | undefined;
  result: Ros2ActionResult | undefined;
  attachResult: Ros2ActionFeedback | undefined;
  canceled: string[] = [];
  async sendGoal(goal: Ros2ActionGoal) { this.sent.push(goal); return { goalId: goal.id }; }
  async getFeedback() { return this.feedback; }
  async getResult() { return this.result; }
  async cancel(goalId: string) { this.canceled.push(goalId); }
  async attach() { return this.attachResult; }
  async destroy() {}
}

class ScenarioTransport implements Ros2TransportPort {
  pose: { x: number; y: number } | undefined;
  clients = new Map<string, FakeActionClient>();
  published: Array<{ topic: string; type: string; message: Ros2Message }> = [];

  async init() {}
  async shutdown() {}
  async createPublisher(topic: string, type: string): Promise<Ros2Publisher> {
    return {
      publish: async (message: Ros2Message) => { this.published.push({ topic, type, message }); },
      destroy: async () => {},
    };
  }
  async createSubscription(topic: string, _type: string, handler: (msg: Ros2Message) => void): Promise<Ros2Subscription> {
    if (topic === '/tf' && this.pose) {
      const pose = this.pose;
      setTimeout(() => handler(tfMessage(pose.x, pose.y)), 0);
    }
    return { destroy: async () => {} };
  }
  async createClient() { return { call: async () => tfMessage(0, 0), destroy: async () => {} }; }
  async createService() { return { destroy: async () => {} }; }
  async createActionClient(action: string, actionType: string): Promise<Ros2ActionClient> {
    const key = `${action}|${actionType}`;
    let client = this.clients.get(key);
    if (!client) { client = new FakeActionClient(); this.clients.set(key, client); }
    return client;
  }
  onError() { return () => {}; }
}

function tfMessage(x: number, y: number): Ros2Message {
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

function asPrepared(operationId: string, command: unknown): PreparedDeviceOp {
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

function definitionSet(transport: ScenarioTransport) {
  return createNav2Definitions({
    transport,
    site: 'site',
    robots: [robot],
    destinations,
    plans: [plan],
    poseTimeoutMs: 75,
    resultTimeoutMs: 0,
  });
}

function findDefinition(transport: ScenarioTransport, kind: string) {
  const definition = definitionSet(transport).find((candidate) => candidate.kind === kind);
  if (!definition) throw new Error(`missing ${kind}`);
  return definition;
}

describe('nav2 plans and destinations', () => {
  it('computes a stable plan digest over ordered destination keys', () => {
    const same = createWaypointPlan({ planId: 'p1', destinations: ['dock', 'hall'] });
    expect(same.planDigest).toBe(plan.planDigest);
    const reordered = createWaypointPlan({ planId: 'p1', destinations: ['hall', 'dock'] });
    expect(reordered.planDigest).not.toBe(plan.planDigest);
    expect(plan.planDigest).toBe(nav2PlanDigest({ planId: 'p1', destinations: ['dock', 'hall'] }));
  });

  it('rejects unregistered destinations and a digest that does not match', () => {
    const unregistered = validateWaypointPlan({ ...plan, destinations: ['dock', 'missing'] }, destinations);
    expect(unregistered).toContainEqual(expect.stringContaining("'missing' is not registered"));
    const tampered = validateWaypointPlan({ ...plan, planDigest: 'deadbeef' }, destinations);
    expect(tampered).toContainEqual(expect.stringContaining('planDigest does not match'));
  });

  it('validates destination metadata', () => {
    expect(validateDestination(destinations[0])).toEqual([]);
    expect(validateDestination({ ...destinations[0], maxSpeedMetresPerSecond: '0' })).toEqual([
      expect.stringContaining('maxSpeedMetresPerSecond'),
    ]);
  });

  it('derives speed/duration/envelope effects', () => {
    const effects = deriveNav2Effects({
      resource: 'site/navigation/R1/base',
      maxSpeedMetresPerSecond: '0.8',
      maxDurationSeconds: '600',
      envelopeId: 'p1',
      envelopeDigest: plan.planDigest,
    });
    expect(effects.physical?.speed).toEqual([{ resource: 'site/navigation/R1/base', metresPerSecond: '0.8' }]);
    expect(effects.physical?.duration).toEqual([{ resource: 'site/navigation/R1/base', seconds: '600' }]);
    expect(effects.physical?.envelopes).toEqual([{ envelopeId: 'p1', envelopeDigest: plan.planDigest }]);
  });

  it('passes profile conformance and refuses an out-of-geofence destination', async () => {
    const profile = createNav2Profile({ site: 'site', robots: [robot], destinations });
    expect(runProfileConformance(profile).ok).toBe(true);

    const fenced: Nav2Destination = { ...destinations[0], geofenceId: 'yard' };
    const interlocks = navigationInterlocks('site', robot, [fenced], [
      { geofenceId: 'yard', frameId: 'map', x: '0', y: '0', radiusMetres: '1' },
    ]);
    const geofence = interlocks.find((interlock) => interlock.id.startsWith('ros2:geofence'));
    const verdict = await geofence?.evaluate({ parameters: { destination: 'dock' }, context: {}, now: Date.now() });
    expect(verdict).toMatchObject({ satisfied: false });
    expect(verdict?.reason).toContain('outside geofence');
  });
});

describe('nav2 governed adapter (RFC-026 P2–P4)', () => {
  it('prepares a destination-bounded goal and caps speed', async () => {
    const transport = new ScenarioTransport();
    const navigate = findDefinition(transport, 'nav:navigateToPose');
    const prepared = await navigate.prepare({
      robot: 'R1',
      destination: 'dock',
      maxSpeedMetresPerSecond: { value: 0.5, unit: 'm/s' },
    }, {});
    const command = prepared.command as { maxSpeedMetresPerSecond: string; envelopeId: string; pose: { x: string } };
    expect(command.maxSpeedMetresPerSecond).toBe('0.5');
    expect(command.envelopeId).toBe('nav:dock');
    expect(command.pose.x).toBe('1');
    expect(navigate.deriveEffects(asPrepared('op-1', command)).physical?.speed).toEqual([
      { resource: 'site/navigation/R1/base', metresPerSecond: '0.5' },
    ]);
  });

  it('refuses a speed above the destination ceiling', async () => {
    const transport = new ScenarioTransport();
    const navigate = findDefinition(transport, 'nav:navigateToPose');
    await expect(navigate.prepare({
      robot: 'R1',
      destination: 'dock',
      maxSpeedMetresPerSecond: { value: 2, unit: 'm/s' },
    }, {})).rejects.toThrow(/exceeds the destination speed ceiling/);
  });

  it('refuses an unregistered destination', async () => {
    const transport = new ScenarioTransport();
    const navigate = findDefinition(transport, 'nav:navigateToPose');
    await expect(navigate.prepare({ robot: 'R1', destination: 'moon' }, {}))
      .rejects.toThrow(/not registered/);
  });

  it('binds a navigate goal to the authorized plan digest', async () => {
    const transport = new ScenarioTransport();
    const navigate = findDefinition(transport, 'nav:navigateToPose');
    await expect(navigate.prepare({
      robot: 'R1', destination: 'dock', planId: 'p1', planDigest: 'wrong',
    }, {})).rejects.toThrow(/digest mismatch/);

    const prepared = await navigate.prepare({
      robot: 'R1', destination: 'dock', planId: 'p1', planDigest: plan.planDigest,
    }, {});
    expect((prepared.command as { envelopeDigest: string }).envelopeDigest).toBe(plan.planDigest);
  });

  it('prepares a follow-waypoints goal from the registered plan', async () => {
    const transport = new ScenarioTransport();
    const follow = findDefinition(transport, 'nav:followWaypoints');
    const prepared = await follow.prepare({
      robot: 'R1', planId: 'p1', planDigest: plan.planDigest,
    }, {});
    const command = prepared.command as { poses: unknown[]; maxSpeedMetresPerSecond: string; envelopeId: string };
    expect(command.poses).toHaveLength(2);
    expect(command.maxSpeedMetresPerSecond).toBe('0.8');
    expect(command.envelopeId).toBe('p1');
    expect(command.poses[0]).toMatchObject({ frameId: 'map', x: '1' });
  });

  it('sends the goal with the durable operation id', async () => {
    const transport = new ScenarioTransport();
    const navigate = findDefinition(transport, 'nav:navigateToPose');
    const prepared = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
    const op = asPrepared('operation-42', prepared.command);
    const result = await navigate.actuate(op);
    expect(result.ok).toBe(true);
    expect(result.data).toMatchObject({ goalId: 'operation-42' });
    const client = transport.clients.get('/navigate_to_pose|nav2_msgs/action/NavigateToPose');
    expect(client?.sent[0]).toMatchObject({ id: 'operation-42', action: '/navigate_to_pose' });
  });
});

describe('nav2 async lifecycle (RFC-026 P2/P5)', () => {
  async function preparedNavigate(transport: ScenarioTransport) {
    const navigate = findDefinition(transport, 'nav:navigateToPose');
    const prepared = await navigate.prepare({ robot: 'R1', destination: 'dock' }, {});
    return { navigate, op: asPrepared('op-9', prepared.command) };
  }

  async function clientOf(transport: ScenarioTransport): Promise<FakeActionClient> {
  return await transport.createActionClient('/navigate_to_pose', 'nav2_msgs/action/NavigateToPose') as FakeActionClient;
}

function record(operationId = 'op-9') {
    return { operationId, status: 'accepted' as const, attempts: 1, updatedAt: Date.now() };
  }

  it('maps accepted/executing feedback to running progress', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    client.feedback = { goalId: 'op-9', status: 'executing', progress: { fraction: 0.4 }, at: 1 };
    const progress = await navigate.async?.reconcile?.(op, record());
    expect(progress).toMatchObject({ status: 'running', progress: { fraction: 0.4 } });
  });

  it('confirms only after success and an observed pose at the destination', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    client.feedback = { goalId: 'op-9', status: 'succeeded', at: 2 };
    transport.pose = { x: 1.05, y: 2.05 };
    const progress = await navigate.async?.reconcile?.(op, record());
    expect(progress?.status).toBe('confirmed');
  });

  it('does not confirm when the pose is outside the arrival tolerance', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    client.feedback = { goalId: 'op-9', status: 'succeeded', at: 2 };
    transport.pose = { x: 9, y: 9 };
    const progress = await navigate.async?.reconcile?.(op, record());
    expect(progress?.status).toBe('running');
    expect(progress?.progress?.detail).toContain('from the destination');
  });

  it('waits for pose readback rather than trusting the result alone', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    client.feedback = { goalId: 'op-9', status: 'succeeded', at: 2 };
    const progress = await navigate.async?.reconcile?.(op, record());
    expect(progress?.status).toBe('running');
    expect(progress?.progress?.detail).toContain('awaiting pose readback');
  });

  it('maps aborted and canceled to failed', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    client.feedback = { goalId: 'op-9', status: 'aborted', at: 3 };
    await expect(navigate.async?.reconcile?.(op, record())).resolves.toMatchObject({ status: 'failed' });
    client.feedback = { goalId: 'op-9', status: 'canceled', at: 4 };
    await expect(navigate.async?.reconcile?.(op, record())).resolves.toMatchObject({ status: 'failed' });
  });

  it('re-attaches after a reconnect instead of sending a second goal', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    await navigate.actuate(op);
    client.feedback = undefined;
    client.result = undefined;
    client.attachResult = { goalId: 'op-9', status: 'executing', progress: { fraction: 0.6 }, at: 5 };
    const progress = await navigate.async?.reconcile?.(op, record());
    expect(progress).toMatchObject({ status: 'running' });
    expect(client.sent).toHaveLength(1);
  });

  it('reports unknown when the action server forgot the goal', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    client.attachResult = undefined;
    const progress = await navigate.async?.reconcile?.(op, record());
    expect(progress?.status).toBe('unknown');
    expect(progress?.progress?.detail).toContain('will not re-send');
    expect(client.sent).toHaveLength(0);
  });

  it('cancels through the action client and commands zero velocity', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const client = await clientOf(transport);
    await navigate.async?.cancel?.(op, record());
    expect(client.canceled).toEqual(['op-9']);
    expect(transport.published).toEqual([
      expect.objectContaining({ topic: '/cmd_vel', type: 'geometry_msgs/msg/Twist' }),
    ]);
  });

  it('declares a zero-velocity safe state', async () => {
    const transport = new ScenarioTransport();
    const { navigate, op } = await preparedNavigate(transport);
    const safe = await navigate.safeState?.(op);
    expect(safe?.ok).toBe(true);
    expect(transport.published).toHaveLength(1);
    const message = transport.published[0].message;
    const payload = JSON.parse(new TextDecoder().decode(message.data));
    expect(payload).toEqual({ linear: { x: 0, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } });
  });

  it('reads the robot pose from TF and fails silently on timeout', async () => {
    const transport = new ScenarioTransport();
    const readPose = findDefinition(transport, 'nav:readPose');
    transport.pose = { x: 3, y: 4 };
    const ok = await readPose.actuate(asPrepared('pose-1', { robot: 'R1', timeoutMs: 100 }));
    expect(ok.ok).toBe(true);
    expect(ok.data).toMatchObject({ pose: { frameId: 'map', x: '3', y: '4', yaw: '0' } });

    transport.pose = undefined;
    const timedOut = await readPose.actuate(asPrepared('pose-2', { robot: 'R1', timeoutMs: 25 }));
    expect(timedOut.ok).toBe(false);
    expect(timedOut.error).toContain('timed out');
  });
});

describe('nav2 codec', () => {
  it('round-trips a TF pose and decodes Nav2 feedback', () => {
    const codec = createJsonNav2Codec();
    const pose = codec.decodePose(tfMessage(2, 3), 'map', 'base_link');
    expect(pose).toEqual({ frameId: 'map', x: '2', y: '3', yaw: '0' });
    const feedback = codec.decodeFeedback({
      data: new TextEncoder().encode(JSON.stringify({ distance_remaining: 4.5, current_waypoint: 1 })),
      type: 'nav2_msgs/action/FollowWaypoints_Feedback',
      receivedAt: 1,
    });
    expect(feedback).toMatchObject({ remainingMetres: '4.5', detail: 'waypoint 1' });
  });
});
