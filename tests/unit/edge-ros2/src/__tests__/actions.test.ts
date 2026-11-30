import { createRos2Gateway } from '../../../../../packages/edge-ros2/src/gateway.js';
import type {
  Ros2TransportPort,
  Ros2Message,
  Ros2ActionClient,
  Ros2ActionFeedback,
  Ros2ActionResult,
  Ros2ActionGoal,
  Ros2Publisher,
  Ros2Subscription,
} from '../../../../../packages/edge-ros2/src/transport.js';
import type { EdgeRuntime } from '@totemsdk/edge';

function makeMsg(overrides: Partial<Ros2Message> = {}): Ros2Message {
  return { data: new Uint8Array([1]), type: 'std_msgs/msg/Empty', receivedAt: Date.now(), ...overrides };
}

class MockActionClient implements Ros2ActionClient {
  sent: Ros2ActionGoal[] = [];
  feedback: Ros2ActionFeedback | undefined;
  result: Ros2ActionResult | undefined;
  attachResult: Ros2ActionFeedback | undefined;
  canceled: string[] = [];
  destroyed = false;
  failSend = false;

  async sendGoal(goal: Ros2ActionGoal) {
    if (this.failSend) throw new Error('send failed');
    this.sent.push(goal);
    return { goalId: goal.id };
  }
  async getFeedback() { return this.feedback; }
  async getResult() { return this.result; }
  async cancel(goalId: string) { this.canceled.push(goalId); }
  async attach() { return this.attachResult; }
  async destroy() { this.destroyed = true; }
}

class MockActionTransport implements Ros2TransportPort {
  clients = new Map<string, MockActionClient>();
  createCalls: Array<{ action: string; actionType: string }> = [];
  withActions = true;

  async init() {}
  async shutdown() {}
  async createPublisher(): Promise<Ros2Publisher> {
    return { publish: async () => {}, destroy: async () => {} };
  }
  async createSubscription(): Promise<Ros2Subscription> {
    return { destroy: async () => {} };
  }
  async createClient() {
    return { call: async () => makeMsg(), destroy: async () => {} };
  }
  async createService() { return { destroy: async () => {} }; }
  onError() { return () => {}; }

  async createActionClient?(action: string, actionType: string): Promise<Ros2ActionClient> {
    this.createCalls.push({ action, actionType });
    const key = `${action}|${actionType}`;
    let client = this.clients.get(key);
    if (!client) {
      client = new MockActionClient();
      this.clients.set(key, client);
    }
    return client;
  }
}

function makeRuntime(): EdgeRuntime {
  return { deviceId: 'd1', capabilities: {}, ports: {} } as unknown as EdgeRuntime;
}

describe('edge-ros2 action gateway (RFC-026 P1)', () => {
  it('sends a goal with a caller-supplied durable goal id', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    const result = await gw.sendAction('/navigate_to_pose', 'nav2_msgs/action/NavigateToPose', makeMsg(), {
      goalId: 'operation-1',
    });
    expect(result).toEqual({ ok: true, data: { goalId: 'operation-1' } });
    expect(transport.clients.get('/navigate_to_pose|nav2_msgs/action/NavigateToPose')?.sent[0]).toMatchObject({
      id: 'operation-1',
      action: '/navigate_to_pose',
      actionType: 'nav2_msgs/action/NavigateToPose',
    });
  });

  it('generates a goal id when none is supplied', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    const result = await gw.sendAction('/a', 't', makeMsg());
    expect(result.ok).toBe(true);
    expect(result.data?.goalId).toMatch(/^ros2-goal-/);
  });

  it('rejects an empty goal id', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    const result = await gw.sendAction('/a', 't', makeMsg(), { goalId: '  ' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('goalId');
  });

  it('shares one client per action/type', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    await gw.sendAction('/a', 't', makeMsg());
    await gw.sendAction('/a', 't', makeMsg());
    await gw.sendAction('/b', 't', makeMsg());
    expect(transport.createCalls).toEqual([
      { action: '/a', actionType: 't' },
      { action: '/b', actionType: 't' },
    ]);
  });

  it('surfaces feedback, result, cancel and attach', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    const client = transport.clients.get('/a|t') ?? new MockActionClient();
    transport.clients.set('/a|t', client);
    client.feedback = { goalId: 'g1', status: 'executing', progress: { fraction: 0.5 }, at: 1 };
    client.result = { goalId: 'g1', status: 'succeeded' };
    client.attachResult = { goalId: 'g1', status: 'executing', at: 2 };

    await expect(gw.getFeedback('/a', 't', 'g1')).resolves.toEqual({ ok: true, data: client.feedback });
    await expect(gw.getResult('/a', 't', 'g1', 1500)).resolves.toEqual({ ok: true, data: client.result });
    await expect(gw.cancelAction('/a', 't', 'g1')).resolves.toEqual({ ok: true, data: { goalId: 'g1' } });
    await expect(gw.attachAction('/a', 't', 'g1')).resolves.toEqual({ ok: true, data: client.attachResult });
    expect(client.canceled).toEqual(['g1']);
  });

  it('reports a missing goal instead of inventing feedback', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    await expect(gw.getFeedback('/a', 't', 'gone')).resolves.toMatchObject({ ok: false });
    await expect(gw.attachAction('/a', 't', 'gone')).resolves.toMatchObject({ ok: false });
  });

  it('fails closed when the transport has no action client', async () => {
    const transport = new MockActionTransport();
    Object.defineProperty(transport, 'createActionClient', { value: undefined });
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    const result = await gw.sendAction('/a', 't', makeMsg());
    expect(result.ok).toBe(false);
    expect(result.error).toContain('createActionClient');
  });

  it('destroys action clients on stop', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    await gw.start();
    await gw.sendAction('/a', 't', makeMsg());
    const client = transport.clients.get('/a|t') as MockActionClient;
    await gw.stop();
    expect(client.destroyed).toBe(true);
  });

  it('reports a dispatch failure without a client', async () => {
    const transport = new MockActionTransport();
    const gw = createRos2Gateway({ runtime: makeRuntime(), transport, nodeName: 'n' });
    const client = new MockActionClient();
    client.failSend = true;
    transport.clients.set('/a|t', client);
    const result = await gw.sendAction('/a', 't', makeMsg());
    expect(result.ok).toBe(false);
    expect(result.error).toContain('send failed');
  });
});
