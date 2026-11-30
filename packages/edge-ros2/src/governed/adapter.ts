/**
 * RFC-026 §5.1–5.5 — governed Nav2 operations.
 *
 * Acceptance is never completion. `nav:navigateToPose` and
 * `nav:followWaypoints` send an action goal whose id is the durable operation
 * id; reconciliation observes feedback/result and, by default, requires a pose
 * readback inside the arrival tolerance before reporting `confirmed`.
 *
 * The adapter never re-sends a goal after a reconnect: it re-attaches to the
 * same goal id, and reports `unknown` when the action server no longer knows it.
 */

import {
  defaultUnitRegistry,
  resourceIdKey,
  type IndustrialActionDefinition,
  type ParameterSchema,
  type UnitRegistry,
} from '@totemsdk/act-core';
import type { EdgeOperationResult } from '@totemsdk/edge';
import type { StepEffects } from '@totemsdk/agent-policy';

import type {
  Ros2ActionClient,
  Ros2ActionFeedback,
  Ros2Message,
  Ros2TransportPort,
} from '../transport.js';
import { createJsonNav2Codec, type Nav2Codec } from './codec.js';
import { deriveNav2Effects } from './effects.js';
import {
  assertPlanBinding,
  assertValidWaypointPlan,
  destinationPose,
  nav2PlanDigest,
  planSpeedCeiling,
  poseDistanceMetres,
  type Nav2Destination,
  type Nav2Geofence,
  type Nav2Pose,
  type WaypointPlan,
} from './nav2.js';
import {
  NAV2_FOLLOW_ACTION,
  NAV2_FOLLOW_ACTION_TYPE,
  NAV2_NAVIGATE_ACTION,
  NAV2_NAVIGATE_ACTION_TYPE,
  NAV2_STOP_TOPIC,
  NAV2_TWIST_TYPE,
  ROS2_PROTOCOL,
  robotResourceId,
  ros2ErrorTaxonomy,
  type Nav2Robot,
} from './profile.js';

export class Nav2TransportError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'Nav2TransportError';
  }
}

export interface Nav2AdapterOptions {
  transport: Ros2TransportPort;
  site: string;
  robots: readonly Nav2Robot[];
  /** Registered destinations; a goal may only target one of these. */
  destinations: readonly Nav2Destination[];
  /** Registered waypoint plans (validated at construction). */
  plans?: readonly WaypointPlan[];
  geofences?: readonly Nav2Geofence[];
  /** Serialisation port. Defaults to the JSON reference codec. */
  codec?: Nav2Codec;
  /** Metres from the destination that count as observed arrival. Default 0.25. */
  arrivalToleranceMetres?: number;
  /**
   * Confirm on the action result alone when TF has not produced a pose. Default
   * `false`: arrival requires an observed pose (RFC-026 Q2).
   */
  confirmWithoutPoseReadback?: boolean;
  /** Topic for the zero-velocity safe state. Default `/cmd_vel`. */
  stopTopic?: string;
  /** TF readback timeout for reconciliation. Default 2000 ms. */
  poseTimeoutMs?: number;
  /** Result poll timeout. Default 0 (non-blocking). */
  resultTimeoutMs?: number;
  units?: UnitRegistry;
}

/**
 * Adapter-reported progress (RFC-022 §5.5 shape). Kept local so the governed
 * layer does not widen the `@totemsdk/act-core` public surface for one adapter.
 */
export interface Nav2OperationProgress<TResult = unknown> {
  status: 'accepted' | 'running' | 'confirmed' | 'failed' | 'unknown';
  handle?: unknown;
  progress?: { fraction?: number; detail?: string; at: number };
  result?: TResult;
  error?: string;
}

type NavCommandKind = 'navigateToPose' | 'followWaypoints' | 'cancelGoal';

interface NavCommand {
  kind: NavCommandKind;
  robot: string;
  action: string;
  actionType: string;
  /** Goal id for cancel operations. */
  goalId?: string;
  pose?: Nav2Pose;
  poses?: readonly Nav2Pose[];
  behaviorTree?: string;
  maxSpeedMetresPerSecond: string;
  maxDurationSeconds: string;
  envelopeId: string;
  envelopeDigest: string;
}

function decimal(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(9)));
}

function quantityValue(value: unknown, unit: string, units: UnitRegistry): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'object' && 'value' in value && 'unit' in value) {
    return units.convert(value as { value: number; unit: string }, unit).value;
  }
  return undefined;
}

function stringParameter(value: unknown, field: string): string {
  if (typeof value === 'string' && value.length > 0) return value;
  throw new Nav2TransportError('Invalid', `${field} must be a non-empty string`);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberParameter(value: unknown, field: string): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new Nav2TransportError('Invalid', `${field} must be a number`);
}

export function createNav2Definitions(options: Nav2AdapterOptions): IndustrialActionDefinition[] {
  const units = options.units ?? defaultUnitRegistry();
  const taxonomy = ros2ErrorTaxonomy();
  const codec = options.codec ?? createJsonNav2Codec();
  const transport = options.transport;
  const arrivalTolerance = options.arrivalToleranceMetres ?? 0.25;
  const confirmWithoutPoseReadback = options.confirmWithoutPoseReadback ?? false;
  const stopTopic = options.stopTopic ?? NAV2_STOP_TOPIC;
  const poseTimeoutMs = options.poseTimeoutMs ?? 2_000;
  const resultTimeoutMs = options.resultTimeoutMs ?? 0;

  const destinationsById = new Map(options.destinations.map((destination) => [destination.destinationId, destination]));
  const plansById = new Map<string, WaypointPlan>();
  for (const plan of options.plans ?? []) {
    assertValidWaypointPlan(plan, options.destinations);
    plansById.set(plan.planId, plan);
  }

  const actionClients = new Map<string, Ros2ActionClient>();

  function robotOf(robotId: string): Nav2Robot {
    const robot = options.robots.find((candidate) => candidate.robotId === robotId);
    if (!robot) throw new Nav2TransportError('Invalid', `robot '${robotId}' is not registered`);
    return robot;
  }

  function resourceFor(robotId: string): string {
    return resourceIdKey(robotResourceId(options.site, robotId));
  }

  function destinationOf(key: string): Nav2Destination {
    const destination = destinationsById.get(key);
    if (!destination) {
      throw new Nav2TransportError('DESTINATION_NOT_REGISTERED', `destination '${key}' is not registered`);
    }
    return destination;
  }

  function planOf(planId: string): WaypointPlan {
    const plan = plansById.get(planId);
    if (!plan) throw new Nav2TransportError('Invalid', `plan '${planId}' is not registered`);
    return plan;
  }

  async function actionClient(action: string, actionType: string): Promise<Ros2ActionClient> {
    const create = transport.createActionClient;
    if (typeof create !== 'function') {
      throw new Nav2TransportError(
        'ACTION_SERVER_UNAVAILABLE',
        'ROS 2 transport does not implement createActionClient',
      );
    }
    const key = `${action}\u0000${actionType}`;
    const existing = actionClients.get(key);
    if (existing) return existing;
    const client = await create.call(transport, action, actionType);
    actionClients.set(key, client);
    return client;
  }

  /** Declared safe state: cancel is best-effort, zero velocity is the stop. */
  async function stopRobot(): Promise<EdgeOperationResult> {
    let publisher: Awaited<ReturnType<Ros2TransportPort['createPublisher']>> | undefined;
    try {
      publisher = await transport.createPublisher(stopTopic, NAV2_TWIST_TYPE);
      await publisher.publish(codec.encodeZeroVelocity());
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    } finally {
      await publisher?.destroy().catch(() => {});
    }
  }

  /** One-shot TF readback; `undefined` means the pose was not observed. */
  async function readPose(robot: Nav2Robot, timeoutMs: number = poseTimeoutMs): Promise<Nav2Pose | undefined> {
    const baseFrame = robot.baseFrameId ?? 'base_link';
    return new Promise<Nav2Pose | undefined>((resolve) => {
      let settled = false;
      let subscription: Awaited<ReturnType<Ros2TransportPort['createSubscription']>> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (pose: Nav2Pose | undefined): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        subscription?.destroy().catch(() => {});
        resolve(pose);
      };

      timer = setTimeout(() => finish(undefined), timeoutMs);
      transport.createSubscription('/tf', 'tf2_msgs/msg/TFMessage', (message: Ros2Message) => {
        const pose = codec.decodePose(message, 'map', baseFrame);
        if (pose) finish(pose);
      }).then((sub) => {
        subscription = sub;
        // The timeout may have fired before discovery completed.
        if (settled) sub.destroy().catch(() => {});
      }).catch(() => finish(undefined));
    });
  }

  function speedCeiling(requested: number | undefined, available: number, label: string): number {
    if (requested !== undefined && requested > available) {
      throw new Nav2TransportError(
        'Invalid',
        `requested ${requested} m/s exceeds the ${label} speed ceiling ${available} m/s`,
      );
    }
    return Math.min(requested ?? available, available);
  }

  function durationCeiling(requested: number | undefined, robot: Nav2Robot): number {
    const available = Number(robot.maxDurationSeconds);
    if (requested !== undefined && requested > available) {
      throw new Nav2TransportError(
        'Invalid',
        `requested ${requested} s exceeds the robot duration ceiling ${available} s`,
      );
    }
    return Math.min(requested ?? available, available);
  }

  function navigateCommand(params: Record<string, unknown>): NavCommand {
    const robot = robotOf(stringParameter(params.robot, 'robot'));
    const destination = destinationOf(stringParameter(params.destination, 'destination'));
    const planId = optionalString(params.planId);
    let envelopeId = `nav:${destination.destinationId}`;
    let envelopeDigest = nav2PlanDigest({
      planId: envelopeId,
      destinations: [destination.destinationId],
    });
    let planCeiling = Number(destination.maxSpeedMetresPerSecond);

    if (planId !== undefined) {
      const plan = planOf(planId);
      if (!plan.destinations.includes(destination.destinationId)) {
        throw new Nav2TransportError(
          'Invalid',
          `destination '${destination.destinationId}' is not part of plan '${planId}'`,
        );
      }
      const supplied = stringParameter(params.planDigest, 'planDigest');
      assertPlanBinding(plan, supplied);
      envelopeId = plan.planId;
      envelopeDigest = plan.planDigest;
      planCeiling = Number(planSpeedCeiling(plan, options.destinations));
    }

    const requestedSpeed = quantityValue(params.maxSpeedMetresPerSecond, 'm/s', units);
    const speed = speedCeiling(requestedSpeed, planCeiling, 'destination');
    const duration = durationCeiling(quantityValue(params.maxDurationSeconds, 's', units), robot);

    return {
      kind: 'navigateToPose',
      robot: robot.robotId,
      action: NAV2_NAVIGATE_ACTION,
      actionType: NAV2_NAVIGATE_ACTION_TYPE,
      pose: destinationPose(destination),
      ...(optionalString(params.behaviorTree) !== undefined
        ? { behaviorTree: optionalString(params.behaviorTree) }
        : {}),
      maxSpeedMetresPerSecond: decimal(speed),
      maxDurationSeconds: decimal(duration),
      envelopeId,
      envelopeDigest,
    };
  }

  function followCommand(params: Record<string, unknown>): NavCommand {
    const robot = robotOf(stringParameter(params.robot, 'robot'));
    const plan = planOf(stringParameter(params.planId, 'planId'));
    assertPlanBinding(plan, stringParameter(params.planDigest, 'planDigest'));
    const poses = plan.destinations.map((key) => destinationPose(destinationOf(key)));
    const requestedSpeed = quantityValue(params.maxSpeedMetresPerSecond, 'm/s', units);
    const speed = speedCeiling(
      requestedSpeed,
      Number(planSpeedCeiling(plan, options.destinations)),
      'plan',
    );
    const duration = durationCeiling(quantityValue(params.maxDurationSeconds, 's', units), robot);

    return {
      kind: 'followWaypoints',
      robot: robot.robotId,
      action: NAV2_FOLLOW_ACTION,
      actionType: NAV2_FOLLOW_ACTION_TYPE,
      poses,
      ...(optionalString(params.behaviorTree) !== undefined
        ? { behaviorTree: optionalString(params.behaviorTree) }
        : {}),
      maxSpeedMetresPerSecond: decimal(speed),
      maxDurationSeconds: decimal(duration),
      envelopeId: plan.planId,
      envelopeDigest: plan.planDigest,
    };
  }

  function effectsFor(command: NavCommand): StepEffects {
    return deriveNav2Effects({
      resource: resourceFor(command.robot),
      maxSpeedMetresPerSecond: command.maxSpeedMetresPerSecond,
      maxDurationSeconds: command.maxDurationSeconds,
      envelopeId: command.envelopeId,
      envelopeDigest: command.envelopeDigest,
    });
  }

  function progressOf(command: NavCommand, feedback: Ros2ActionFeedback): Promise<Nav2OperationProgress> {
    const progress: { fraction?: number; detail?: string; at: number } = {
      at: feedback.at,
      ...(feedback.progress?.fraction !== undefined ? { fraction: feedback.progress.fraction } : {}),
      ...(feedback.progress?.detail !== undefined
        ? { detail: feedback.progress.detail }
        : feedback.progress?.remainingMetres !== undefined
          ? { detail: `${feedback.progress.remainingMetres} m remaining` }
          : {}),
    };
    return terminalOrRunning(command, feedback.status, progress, undefined);
  }

  async function terminalOrRunning(
    command: NavCommand,
    status: Ros2ActionFeedback['status'],
    progress: Nav2OperationProgress['progress'] | undefined,
    resultPayload: unknown,
  ): Promise<Nav2OperationProgress> {
    const handle = { goalId: command.goalId ?? undefined };

    if (status === 'aborted') {
      return { status: 'failed', handle, error: 'goal aborted by the action server' };
    }
    if (status === 'canceled') {
      return { status: 'failed', handle, error: 'goal canceled' };
    }
    if (status !== 'succeeded') {
      if (status === 'unknown') {
        return {
          status: 'unknown',
          handle,
          progress: { ...progress, detail: progress?.detail ?? 'goal is not known to the action server', at: Date.now() },
        };
      }
      return { status: 'running', handle, ...(progress ? { progress } : {}) };
    }

    // `succeeded` is the action server's claim; arrival is observed (Q2).
    if (confirmWithoutPoseReadback) {
      return {
        status: 'confirmed',
        handle,
        progress: { fraction: 1, detail: 'action succeeded', at: Date.now() },
        result: { status, payload: resultPayload },
      };
    }

    const robot = robotOf(command.robot);
    const pose = await readPose(robot);
    if (!pose) {
      return {
        status: 'running',
        handle,
        progress: { detail: 'action succeeded; awaiting pose readback', at: Date.now() },
      };
    }
    const target = command.pose ?? command.poses?.at(-1);
    if (!target) {
      return {
        status: 'confirmed',
        handle,
        progress: { fraction: 1, detail: 'action succeeded (no pose target)', at: Date.now() },
        result: { status, pose, payload: resultPayload },
      };
    }
    const distance = poseDistanceMetres(pose, target);
    if (distance <= arrivalTolerance) {
      return {
        status: 'confirmed',
        handle,
        progress: {
          fraction: 1,
          detail: `arrived within ${distance.toFixed(3)} m of the destination`,
          at: Date.now(),
        },
        result: { status, pose, distanceMetres: decimal(distance), payload: resultPayload },
      };
    }
    return {
      status: 'running',
      handle,
      progress: {
        detail: `action succeeded but pose is ${distance.toFixed(3)} m from the destination (tolerance ${arrivalTolerance} m)`,
        at: Date.now(),
      },
    };
  }

  async function observe(command: NavCommand, operationId: string): Promise<Nav2OperationProgress> {
    const client = await actionClient(command.action, command.actionType);
    const goalId = command.goalId ?? operationId;
    const handle = { goalId };

    let feedback = await client.getFeedback(goalId);
    if (!feedback) {
      const result = await client.getResult(goalId, resultTimeoutMs);
      if (result) {
        const payload = result.result ? codec.decodeFeedback(result.result) : undefined;
        return terminalOrRunning(
          { ...command, goalId },
          result.status,
          payload && (payload.fraction !== undefined || payload.detail !== undefined)
            ? { fraction: payload.fraction, detail: payload.detail, at: Date.now() }
            : undefined,
          result.result,
        );
      }
      // Reconnect/restart: re-attach to the same goal id; never re-send.
      feedback = await client.attach(goalId);
      if (!feedback) {
        return {
          status: 'unknown',
          handle,
          progress: {
            detail: 'goal is not known to the action server; the adapter will not re-send it',
            at: Date.now(),
          },
        };
      }
    }

    const observed = await progressOf({ ...command, goalId }, feedback);
    return { ...observed, handle };
  }

  async function sendGoal(command: NavCommand, operationId: string): Promise<EdgeOperationResult<{ goalId: string; envelopeDigest: string }>> {
    try {
      const client = await actionClient(command.action, command.actionType);
      const goal = command.kind === 'followWaypoints' && command.poses
        ? codec.encodeFollowWaypoints(command.poses, command.behaviorTree)
        : codec.encodeNavigateToPose(command.pose as Nav2Pose, command.behaviorTree);
      const sent = await client.sendGoal({
        id: operationId,
        action: command.action,
        actionType: command.actionType,
        goal,
      });
      return { ok: true, data: { goalId: sent.goalId, envelopeDigest: command.envelopeDigest } };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }

  async function cancelGoal(command: NavCommand): Promise<void> {
    const client = await actionClient(command.action, command.actionType);
    await client.cancel(command.goalId as string);
    await stopRobot();
  }

  function navigateParameters(): ParameterSchema[] {
    return [
      { name: 'robot', type: 'string', required: true, description: 'Registered robot id.' },
      {
        name: 'destination', type: 'string', required: true,
        description: 'Registered destination resource key.',
        validation: (value) => destinationsById.has(String(value))
          ? null
          : `destination '${String(value)}' is not registered`,
      },
      { name: 'planId', type: 'string', required: false, description: 'Optional waypoint plan the destination belongs to.' },
      { name: 'planDigest', type: 'string', required: false, description: 'Authorized plan digest (required with planId).' },
      { name: 'behaviorTree', type: 'string', required: false },
      {
        name: 'maxSpeedMetresPerSecond', type: 'quantity', required: false,
        dimension: 'linearSpeed', unit: 'm/s', description: 'Requested speed; capped by the destination/plan ceiling.',
      },
      {
        name: 'maxDurationSeconds', type: 'quantity', required: false,
        dimension: 'time', unit: 's', description: 'Requested duration; capped by the robot ceiling.',
      },
    ];
  }

  function followParameters(): ParameterSchema[] {
    return [
      { name: 'robot', type: 'string', required: true, description: 'Registered robot id.' },
      {
        name: 'planId', type: 'string', required: true,
        description: 'Registered waypoint plan id.',
        validation: (value) => plansById.has(String(value)) ? null : `plan '${String(value)}' is not registered`,
      },
      { name: 'planDigest', type: 'string', required: true, description: 'Authorized plan digest.' },
      { name: 'behaviorTree', type: 'string', required: false },
      {
        name: 'maxSpeedMetresPerSecond', type: 'quantity', required: false,
        dimension: 'linearSpeed', unit: 'm/s', description: 'Requested speed; capped by the plan ceiling.',
      },
      {
        name: 'maxDurationSeconds', type: 'quantity', required: false,
        dimension: 'time', unit: 's', description: 'Requested duration; capped by the robot ceiling.',
      },
    ];
  }

  const definitions: IndustrialActionDefinition[] = [
    {
      kind: 'nav:navigateToPose',
      description: 'Navigate to a registered destination through Nav2 NavigateToPose.',
      version: 1,
      capability: 'industrial:action',
      effect: 'write',
      protocol: ROS2_PROTOCOL,
      errorTaxonomy: taxonomy,
      schema: { parameters: navigateParameters(), context: [] },
      policy: { failureMode: 'fail-safe', timeoutMs: 30_000 },
      safeState: async () => stopRobot(),
      async prepare(params) {
        const command = navigateCommand(params);
        return { resourceId: resourceFor(command.robot), command };
      },
      deriveEffects(op): StepEffects {
        return effectsFor(op.command as NavCommand);
      },
      async actuate(op) {
        return sendGoal(op.command as NavCommand, op.operationId);
      },
      async: {
        confirmation: 'accepted',
        async reconcile(op, record) {
          return observe(op.command as NavCommand, record.operationId);
        },
        async cancel(op, record) {
          const command = op.command as NavCommand;
          const client = await actionClient(command.action, command.actionType);
          await client.cancel(record.operationId);
          await stopRobot();
        },
      },
    },
    {
      kind: 'nav:followWaypoints',
      description: 'Follow a digest-bound waypoint plan through Nav2 FollowWaypoints.',
      version: 1,
      capability: 'industrial:action',
      effect: 'write',
      protocol: ROS2_PROTOCOL,
      errorTaxonomy: taxonomy,
      schema: { parameters: followParameters(), context: [] },
      policy: { failureMode: 'fail-safe', timeoutMs: 30_000 },
      safeState: async () => stopRobot(),
      async prepare(params) {
        const command = followCommand(params);
        return { resourceId: resourceFor(command.robot), command };
      },
      deriveEffects(op): StepEffects {
        return effectsFor(op.command as NavCommand);
      },
      async actuate(op) {
        return sendGoal(op.command as NavCommand, op.operationId);
      },
      async: {
        confirmation: 'accepted',
        async reconcile(op, record) {
          return observe(op.command as NavCommand, record.operationId);
        },
        async cancel(op, record) {
          const command = op.command as NavCommand;
          const client = await actionClient(command.action, command.actionType);
          await client.cancel(record.operationId);
          await stopRobot();
        },
      },
    },
    {
      kind: 'nav:cancelGoal',
      description: 'Cancel an in-flight Nav2 goal; the outcome stays unknown until observed.',
      version: 1,
      capability: 'industrial:action',
      effect: 'write',
      protocol: ROS2_PROTOCOL,
      errorTaxonomy: taxonomy,
      schema: {
        parameters: [
          { name: 'robot', type: 'string', required: true, description: 'Registered robot id.' },
          { name: 'goalId', type: 'string', required: true, description: 'Goal id (durable operation id).' },
          { name: 'action', type: 'string', required: true, description: 'Action name the goal was sent to.' },
          { name: 'actionType', type: 'string', required: true, description: 'Action type the goal was sent to.' },
        ],
        context: [],
      },
      policy: { failureMode: 'fail-safe', timeoutMs: 15_000 },
      safeState: async () => stopRobot(),
      async prepare(params) {
        const robot = robotOf(stringParameter(params.robot, 'robot'));
        const command: NavCommand = {
          kind: 'cancelGoal',
          robot: robot.robotId,
          action: stringParameter(params.action, 'action'),
          actionType: stringParameter(params.actionType, 'actionType'),
          goalId: stringParameter(params.goalId, 'goalId'),
          maxSpeedMetresPerSecond: '0',
          maxDurationSeconds: robot.maxDurationSeconds,
          envelopeId: `cancel:${String(params.goalId)}`,
          envelopeDigest: nav2PlanDigest({ planId: `cancel:${String(params.goalId)}`, destinations: [] }),
        };
        return { resourceId: resourceFor(command.robot), command };
      },
      deriveEffects(): StepEffects {
        return { spends: [], physical: { speed: [], duration: [] } };
      },
      async actuate(op) {
        try {
          await cancelGoal(op.command as NavCommand);
          return { ok: true, data: { goalId: (op.command as NavCommand).goalId } };
        } catch (e) {
          return { ok: false, error: String(e) };
        }
      },
      async: {
        confirmation: 'accepted',
        async reconcile(op) {
          const command = op.command as NavCommand;
          return observe({ ...command, maxSpeedMetresPerSecond: '0' }, command.goalId as string);
        },
      },
    },
    {
      kind: 'nav:readPose',
      description: 'Read the robot pose from TF (read-only; fail-silent).',
      version: 1,
      capability: 'industrial:read',
      effect: 'read',
      protocol: ROS2_PROTOCOL,
      errorTaxonomy: taxonomy,
      schema: {
        parameters: [
          { name: 'robot', type: 'string', required: true, description: 'Registered robot id.' },
          { name: 'timeoutMs', type: 'number', required: false, description: 'TF readback timeout.' },
        ],
        context: [],
      },
      async prepare(params) {
        const robot = robotOf(stringParameter(params.robot, 'robot'));
        return {
          resourceId: resourceFor(robot.robotId),
          command: {
            kind: 'readPose',
            robot: robot.robotId,
            timeoutMs: params.timeoutMs === undefined ? poseTimeoutMs : numberParameter(params.timeoutMs, 'timeoutMs'),
          },
        };
      },
      deriveEffects(): StepEffects {
        return { spends: [] };
      },
      async actuate(op): Promise<EdgeOperationResult> {
        const command = op.command as { robot: string; timeoutMs: number };
        const robot = robotOf(command.robot);
        const pose = await readPose(robot, command.timeoutMs);
        return pose
          ? { ok: true, data: { pose } }
          : { ok: false, error: `pose readback timed out after ${command.timeoutMs} ms` };
      },
    },
  ];

  return definitions;
}

export type { Nav2Destination, Nav2Geofence, Nav2Pose, WaypointPlan };
