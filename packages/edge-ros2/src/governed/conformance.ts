/**
 * RFC-026 §5.5 / §8 P6 — Nav2 conformance harness.
 *
 * Every Nav2 deployment (and every simulator) should pass these checks before
 * its destinations are offered to an agent. The harness exercises the action
 * contract end to end: acceptance, feedback, cancellation, attach after
 * reconnect and the zero-velocity safe state.
 *
 * It is deliberately transport-driven: pass the same `Ros2TransportPort` you
 * would give the governed profile, and it reports what the wire actually does.
 */

import type { PreparedDeviceOp } from '@totemsdk/act-core';

import { createJsonNav2Codec, type Nav2Codec } from './codec.js';
import { createNav2Definitions } from './adapter.js';
import {
  assertPlanBinding,
  nav2PlanDigest,
  validateDestination,
  validateWaypointPlan,
  type Nav2Destination,
  type Nav2Geofence,
  type WaypointPlan,
} from './nav2.js';
import { robotResourceId } from './profile.js';
import type { Nav2Robot } from './profile.js';
import type { Ros2ActionFeedback, Ros2TransportPort } from '../transport.js';

export interface Nav2ConformanceCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface Nav2ConformanceReport {
  robot: string;
  ok: boolean;
  checks: Nav2ConformanceCheck[];
}

export interface Nav2ConformanceOptions {
  site: string;
  robots: readonly Nav2Robot[];
  destinations: readonly Nav2Destination[];
  plans?: readonly WaypointPlan[];
  geofences?: readonly Nav2Geofence[];
  /** Robot and destination to exercise. */
  robot: string;
  destination: string;
  /** Plan + digest to exercise, when the deployment uses plans. */
  planId?: string;
  planDigest?: string;
  codec?: Nav2Codec;
  arrivalToleranceMetres?: number;
}

function asPrepared(operationId: string, resourceId?: string, command?: unknown): PreparedDeviceOp {
  return {
    kind: 'conformance',
    resourceId,
    command,
    definitionVersion: 1,
    schemaHash: 'conformance',
    preparedCommandHash: 'conformance',
    parameters: {},
    context: {},
    commitmentHash: 'conformance',
    operationId,
  };
}

function outcome(feedback: Ros2ActionFeedback | undefined): string {
  return feedback ? feedback.status : 'unobservable';
}

export async function runNav2Conformance(
  transport: Ros2TransportPort,
  options: Nav2ConformanceOptions,
): Promise<Nav2ConformanceReport> {
  const checks: Nav2ConformanceCheck[] = [];
  const push = (name: string, ok: boolean, detail?: string) => {
    checks.push({ name, ok, ...(detail !== undefined ? { detail } : {}) });
  };

  const create = transport.createActionClient;
  push(
    'action-client-available',
    typeof create === 'function',
    typeof create === 'function' ? undefined : 'transport does not implement createActionClient',
  );

  const destinationIssues = options.destinations.flatMap((destination) => validateDestination(destination));
  push('destinations-valid', destinationIssues.length === 0, destinationIssues.join('; ') || undefined);

  const destination = options.destinations.find((candidate) => candidate.destinationId === options.destination);
  push(
    'destination-registered',
    destination !== undefined,
    destination ? `${destination.frameId} (${destination.x}, ${destination.y})` : `'${options.destination}' is not registered`,
  );

  const plan = options.planId ? options.plans?.find((candidate) => candidate.planId === options.planId) : undefined;
  if (options.planId) {
    const issues = plan ? validateWaypointPlan(plan, options.destinations) : [`plan '${options.planId}' is not registered`];
    push('plan-valid', issues.length === 0, issues.join('; ') || undefined);
    if (plan && options.planDigest) {
      let bindingOk = true;
      let detail: string | undefined;
      try {
        assertPlanBinding(plan, options.planDigest);
      } catch (e) {
        bindingOk = false;
        detail = String(e);
      }
      push('plan-digest-binding', bindingOk, detail ?? plan.planDigest);
    }
  }

  if (typeof create !== 'function' || !destination) {
    return { robot: options.robot, ok: checks.every((check) => check.ok), checks };
  }

  const definitions = createNav2Definitions({
    transport,
    site: options.site,
    robots: options.robots,
    destinations: options.destinations,
    ...(options.plans ? { plans: options.plans } : {}),
    ...(options.geofences ? { geofences: options.geofences } : {}),
    ...(options.codec ? { codec: options.codec } : {}),
    ...(options.arrivalToleranceMetres !== undefined
      ? { arrivalToleranceMetres: options.arrivalToleranceMetres }
      : {}),
  });

  const navigate = definitions.find((definition) => definition.kind === 'nav:navigateToPose');
  const readPose = definitions.find((definition) => definition.kind === 'nav:readPose');
  const cancel = definitions.find((definition) => definition.kind === 'nav:cancelGoal');
  if (!navigate || !readPose || !cancel) {
    push('definitions-present', false, 'navigate/readPose/cancel definitions missing');
    return { robot: options.robot, ok: false, checks };
  }

  const resourceId = [
    options.site,
    robotResourceId(options.site, options.robot).area,
    options.robot,
    'base',
  ].join('/');

  const navigateParams: Record<string, unknown> = {
    robot: options.robot,
    destination: options.destination,
    ...(options.planId ? { planId: options.planId } : {}),
    ...(options.planDigest ? { planDigest: options.planDigest } : {}),
  };

  let preparedNavigate: Awaited<ReturnType<typeof navigate.prepare>> | undefined;
  try {
    preparedNavigate = await navigate.prepare(navigateParams, {});
    push('navigate-prepare', true, resourceId);
  } catch (e) {
    push('navigate-prepare', false, String(e));
  }

  const goalId = 'conformance-goal';
  const prepared = preparedNavigate
    ? asPrepared(goalId, preparedNavigate.resourceId, preparedNavigate.command)
    : undefined;

  let sent: Awaited<ReturnType<typeof navigate.actuate>> | undefined;
  if (prepared) {
    sent = await navigate.actuate(prepared);
    push('navigate-dispatch', sent.ok, sent.ok ? goalId : sent.error);
  }

  if (prepared && sent?.ok) {
    const navigation = preparedNavigate?.command as { action: string; actionType: string } | undefined;
    const action = navigation?.action ?? '';
    const actionType = navigation?.actionType ?? '';

    // Acceptance is not completion: reconcile immediately after the goal was
    // accepted must not report `confirmed` unless the robot is already there.
    let reconcileStatus = 'unavailable';
    if (navigate.async?.reconcile) {
      const progress = await navigate.async.reconcile(prepared, {
        operationId: goalId,
        status: 'accepted',
        attempts: 1,
        updatedAt: Date.now(),
        result: sent.data,
      });
      reconcileStatus = progress.status;
      const pose = await readPose.actuate(asPrepared('conformance-pose', resourceId, { robot: options.robot, timeoutMs: 200 }));
      const arrived = pose.ok && destination
        ? Math.hypot(
            Number((pose.data as { pose: { x: string } }).pose.x) - Number(destination.x),
            Number((pose.data as { pose: { y: string } }).pose.y) - Number(destination.y),
          ) <= (options.arrivalToleranceMetres ?? 0.25)
        : false;
      push(
        'acceptance-is-not-completion',
        arrived ? reconcileStatus === 'confirmed' : reconcileStatus !== 'confirmed',
        `pose arrived=${arrived}, reconcile=${reconcileStatus}`,
      );
    } else {
      push('acceptance-is-not-completion', false, 'no reconcile implementation');
    }

    // Reconnect: the same goal id must be attachable without re-sending.
    try {
      const client = await create.call(transport, action, actionType);
      const attached = await client.attach(goalId);
      await client.destroy().catch(() => {});
      push('attach-without-resend', attached !== undefined, `attach=${outcome(attached)}`);
    } catch (e) {
      push('attach-without-resend', false, String(e));
    }

    // Cancellation must not be reported as success before it is observed.
    try {
      await cancel.actuate(asPrepared('conformance-cancel', resourceId, {
        robot: options.robot,
        goalId,
        action,
        actionType,
      }));
      const client = await create.call(transport, action, actionType);
      const feedback = await client.getFeedback(goalId);
      await client.destroy().catch(() => {});
      push(
        'cancel-is-not-success',
        feedback?.status !== 'succeeded',
        `status=${outcome(feedback)}`,
      );
    } catch (e) {
      push('cancel-is-not-success', false, String(e));
    }
  }

  if (navigate.safeState) {
    try {
      const safe = await navigate.safeState(asPrepared(goalId, resourceId, preparedNavigate?.command));
      push('safe-state-stop', safe.ok, safe.ok ? 'zero velocity published' : safe.error);
    } catch (e) {
      push('safe-state-stop', false, String(e));
    }
  } else {
    push('safe-state-stop', false, 'navigate definition declares no safeState');
  }

  const planDigest = plan ? plan.planDigest : nav2PlanDigest({ planId: `nav:${options.destination}`, destinations: [options.destination] });
  push('envelope-digest-present', planDigest.length > 0, planDigest);

  return { robot: options.robot, ok: checks.every((check) => check.ok), checks };
}

export type { Nav2Codec };
export { createJsonNav2Codec };
