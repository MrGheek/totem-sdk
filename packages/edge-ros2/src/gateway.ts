/**
 * ROS 2 Edge Gateway — wires a Ros2TransportPort into an EdgeRuntime.
 *
 * Topics and services are wire-only; action goals (RFC-026) are also wire-only
 * here. Governed navigation lives under `@totemsdk/edge-ros2/governed`.
 */

import type { EdgeRuntime, EdgeOperationResult } from '@totemsdk/edge';
import type {
  Ros2TransportPort,
  Ros2Message,
  Ros2Publisher,
  Ros2Subscription,
  Ros2ActionClient,
  Ros2ActionFeedback,
  Ros2ActionResult,
} from './transport.js';

export interface Ros2GatewayConfig {
  runtime: EdgeRuntime;
  transport: Ros2TransportPort;
  nodeName: string;
  /** Topics to subscribe to on start. */
  subscriptions?: Ros2TopicBinding[];
}

export interface Ros2TopicBinding {
  topic: string;
  messageType: string;
  sensorId?: string;
}

export interface Ros2Gateway {
  start(): Promise<void>;
  stop(): Promise<void>;
  readonly status: 'stopped' | 'running' | 'error';
  /** Create a publisher on a typed topic. */
  createPublisher(topic: string, messageType: string): Promise<Ros2Publisher>;
  /** Create a subscription on a typed topic. */
  createSubscription(topic: string, messageType: string, handler: (msg: Ros2Message) => void): Promise<Ros2Subscription>;
  /** Call a service. */
  callService(service: string, serviceType: string, request: Ros2Message, timeoutMs?: number): Promise<EdgeOperationResult<{ response: Ros2Message }>>;
  /**
   * Send an action goal (RFC-026 §5.1). The goal id is the durable handle: pass
   * the operation id so a reconnect can `attachAction` instead of re-sending.
   */
  sendAction(
    action: string,
    actionType: string,
    goal: Ros2Message,
    options?: { goalId?: string },
  ): Promise<EdgeOperationResult<{ goalId: string }>>;
  /** Poll action feedback/status. */
  getFeedback(action: string, actionType: string, goalId: string): Promise<EdgeOperationResult<Ros2ActionFeedback>>;
  /** Retrieve the terminal result, if the goal has completed. */
  getResult(action: string, actionType: string, goalId: string, timeoutMs?: number): Promise<EdgeOperationResult<Ros2ActionResult>>;
  /** Best-effort cancel; the outcome is unknown until observed. */
  cancelAction(action: string, actionType: string, goalId: string): Promise<EdgeOperationResult<{ goalId: string }>>;
  /** Re-attach to an in-flight goal after reconnect/restart. */
  attachAction(action: string, actionType: string, goalId: string): Promise<EdgeOperationResult<Ros2ActionFeedback>>;
}

let goalSequence = 0;

function nextGoalId(): string {
  goalSequence += 1;
  return `ros2-goal-${Date.now().toString(36)}-${goalSequence.toString(36)}`;
}

export function createRos2Gateway(config: Ros2GatewayConfig): Ros2Gateway {
  let status: 'stopped' | 'running' | 'error' = 'stopped';
  const subs: Ros2Subscription[] = [];
  const actionClients = new Map<string, Ros2ActionClient>();
  let unsubError: (() => void) | undefined;

  function actionClientKey(action: string, actionType: string): string {
    return `${action}\u0000${actionType}`;
  }

  async function actionClient(action: string, actionType: string): Promise<Ros2ActionClient> {
    const create = config.transport.createActionClient;
    if (typeof create !== 'function') {
      throw new Error('ROS 2 transport does not implement createActionClient');
    }
    const key = actionClientKey(action, actionType);
    const existing = actionClients.get(key);
    if (existing) return existing;
    const client = await create.call(config.transport, action, actionType);
    actionClients.set(key, client);
    return client;
  }

  async function destroyActionClients(): Promise<void> {
    const clients = [...actionClients.values()];
    actionClients.clear();
    await Promise.all(clients.map((client) => client.destroy().catch(() => {})));
  }

  return {
    get status() { return status; },

    async start(): Promise<void> {
      if (status === 'running') return;
      await config.transport.init();
      unsubError = config.transport.onError(() => { status = 'error'; });

      for (const binding of config.subscriptions ?? []) {
        const sub = await config.transport.createSubscription(binding.topic, binding.messageType, (msg) => {
          if (config.runtime.ports.proof && binding.sensorId) {
            config.runtime.ports.proof.createProof({
              subject: `sensor:${binding.sensorId}`,
              claims: [{
                sensorId: binding.sensorId,
                topic: binding.topic,
                messageType: binding.messageType,
                data: Array.from(msg.data),
                sourceNode: msg.sourceNode,
                timestamp: msg.receivedAt,
              }],
            }).catch(() => {});
          }
        });
        subs.push(sub);
      }
      status = 'running';
    },

    async stop(): Promise<void> {
      unsubError?.();
      for (const sub of subs) await sub.destroy().catch(() => {});
      subs.length = 0;
      await destroyActionClients();
      await config.transport.shutdown();
      status = 'stopped';
    },

    async createPublisher(topic, messageType) {
      return config.transport.createPublisher(topic, messageType);
    },

    async createSubscription(topic, messageType, handler) {
      return config.transport.createSubscription(topic, messageType, handler);
    },

    async callService(service, serviceType, request, timeoutMs = 10_000) {
      let client: Awaited<ReturnType<Ros2TransportPort['createClient']>> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        client = await config.transport.createClient(service, serviceType);
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Service call timed out')), timeoutMs);
        });
        const response = await Promise.race([client.call(request), timeout]);
        return { ok: true, data: { response } };
      } catch (e) {
        return { ok: false, error: String(e) };
      } finally {
        if (timer) clearTimeout(timer);
        await client?.destroy().catch(() => {});
      }
    },

    async sendAction(action, actionType, goal, options) {
      const goalId = options?.goalId ?? nextGoalId();
      if (typeof goalId !== 'string' || goalId.trim() === '') {
        return { ok: false, error: 'goalId must be a non-empty string' };
      }
      try {
        const client = await actionClient(action, actionType);
        const sent = await client.sendGoal({ id: goalId, action, actionType, goal });
        return { ok: true, data: { goalId: sent.goalId } };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    async getFeedback(action, actionType, goalId) {
      try {
        const client = await actionClient(action, actionType);
        const feedback = await client.getFeedback(goalId);
        if (!feedback) return { ok: false, error: `no feedback for goal '${goalId}'` };
        return { ok: true, data: feedback };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    async getResult(action, actionType, goalId, timeoutMs) {
      try {
        const client = await actionClient(action, actionType);
        const result = await client.getResult(goalId, timeoutMs);
        if (!result) return { ok: false, error: `no result for goal '${goalId}'` };
        return { ok: true, data: result };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    async cancelAction(action, actionType, goalId) {
      try {
        const client = await actionClient(action, actionType);
        await client.cancel(goalId);
        return { ok: true, data: { goalId } };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },

    async attachAction(action, actionType, goalId) {
      try {
        const client = await actionClient(action, actionType);
        const feedback = await client.attach(goalId);
        if (!feedback) return { ok: false, error: `goal '${goalId}' is not known to the action server` };
        return { ok: true, data: feedback };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
  };
}
