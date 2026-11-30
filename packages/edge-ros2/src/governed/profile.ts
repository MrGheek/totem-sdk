/**
 * RFC-026 §5.3 / §5.4 — Nav2 navigation profile.
 *
 * The robot base is the asset: safe state is *stop / zero velocity*, never a
 * planner action (a planner failure must not command motion). Interlocks
 * enforce the declared speed and duration ceilings before authorization; the
 * destination catalogue decides where a goal may go.
 */

import {
  createDeviceErrorTaxonomy,
  type DeviceErrorTaxonomy,
  type IndustrialProfile,
  type Interlock,
  type Resource,
  type ResourceId,
} from '@totemsdk/act-core';

import {
  destinationWithinGeofence,
  type Nav2Destination,
  type Nav2Geofence,
} from './nav2.js';

export const ROS2_PROTOCOL = 'ros2';

/** Nav2 action names and types (RFC-026 §5.3). */
export const NAV2_NAVIGATE_ACTION = '/navigate_to_pose';
export const NAV2_NAVIGATE_ACTION_TYPE = 'nav2_msgs/action/NavigateToPose';
export const NAV2_FOLLOW_ACTION = '/follow_waypoints';
export const NAV2_FOLLOW_ACTION_TYPE = 'nav2_msgs/action/FollowWaypoints';

/** Default command topic for the zero-velocity safe state. */
export const NAV2_STOP_TOPIC = '/cmd_vel';
export const NAV2_TWIST_TYPE = 'geometry_msgs/msg/Twist';

export interface Nav2Robot {
  robotId: string;
  /** Ground-speed ceiling, in m/s (decimal string). */
  maxSpeedMetresPerSecond: string;
  /** Goal wall-clock ceiling, in seconds (decimal string). */
  maxDurationSeconds: string;
  /** Base frame reported by TF, e.g. `base_link`. */
  baseFrameId?: string;
}

export function robotResourceId(site: string, robotId: string): ResourceId {
  return { site, area: 'navigation', asset: robotId, point: 'base' };
}

export function robotResource(site: string, robot: Nav2Robot): Resource {
  const id = robotResourceId(site, robot.robotId);
  return {
    id,
    kind: 'controller',
    addresses: [{ protocol: ROS2_PROTOCOL, endpoint: `robot/${robot.robotId}/base` }],
    // Safe state is stop: cancel the active goal and command zero velocity.
    safeState: { resourceId: id, command: { action: 'nav:stop' } },
    metadata: {
      robotId: robot.robotId,
      maxSpeedMetresPerSecond: robot.maxSpeedMetresPerSecond,
      maxDurationSeconds: robot.maxDurationSeconds,
      baseFrameId: robot.baseFrameId ?? 'base_link',
    },
  };
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  if (value && typeof value === 'object' && 'value' in value) {
    return numeric((value as { value: unknown }).value);
  }
  return undefined;
}

function ceilingInterlock(
  site: string,
  robot: Nav2Robot,
  id: string,
  parameter: string,
  ceiling: string,
  unit: string,
): Interlock {
  const resourceId = robotResourceId(site, robot.robotId);
  return {
    id,
    kind: 'precondition',
    resources: [resourceId],
    safeState: { resourceId, command: { action: 'nav:stop' } },
    evaluate({ parameters }) {
      const requested = numeric(parameters[parameter]);
      if (requested === undefined) return { satisfied: true };
      return requested <= Number(ceiling)
        ? { satisfied: true }
        : { satisfied: false, reason: `requested ${requested} ${unit} exceeds robot ceiling ${ceiling} ${unit}` };
    },
  };
}

/**
 * Interlocks enforcing the robot's declared ceilings and destination geofences.
 * A destination outside its declared geofence is refused before authorization.
 */
export function navigationInterlocks(
  site: string,
  robot: Nav2Robot,
  destinations: readonly Nav2Destination[],
  geofences: readonly Nav2Geofence[] = [],
): Interlock[] {
  const resourceId = robotResourceId(site, robot.robotId);
  const interlocks = [
    ceilingInterlock(site, robot, `ros2:speed-ceiling:${robot.robotId}`, 'maxSpeedMetresPerSecond', robot.maxSpeedMetresPerSecond, 'm/s'),
    ceilingInterlock(site, robot, `ros2:duration-ceiling:${robot.robotId}`, 'maxDurationSeconds', robot.maxDurationSeconds, 's'),
  ];

  const byId = new Map(destinations.map((destination) => [destination.destinationId, destination]));
  const fences = new Map(geofences.map((geofence) => [geofence.geofenceId, geofence]));

  interlocks.push({
    id: `ros2:geofence:${robot.robotId}`,
    kind: 'precondition',
    resources: [resourceId],
    safeState: { resourceId, command: { action: 'nav:stop' } },
    evaluate({ parameters }) {
      const key = parameters.destination;
      if (typeof key !== 'string') return { satisfied: true };
      const destination = byId.get(key);
      if (!destination) {
        return { satisfied: false, reason: `destination '${key}' is not registered` };
      }
      if (!destination.geofenceId) return { satisfied: true };
      const geofence = fences.get(destination.geofenceId);
      if (!geofence) {
        return { satisfied: false, reason: `destination '${key}' references unknown geofence '${destination.geofenceId}'` };
      }
      return destinationWithinGeofence(destination, geofence)
        ? { satisfied: true }
        : { satisfied: false, reason: `destination '${key}' lies outside geofence '${geofence.geofenceId}'` };
    },
  });

  return interlocks;
}

/** Nav2 result/status codes → device error classification (RFC-011 §4.7). */
export function ros2ErrorTaxonomy(): DeviceErrorTaxonomy {
  const taxonomy = createDeviceErrorTaxonomy();
  const classes: Record<string, 'transient' | 'permanent' | 'safety' | 'auth'> = {
    // Rejection is about this goal, not the link: retrying it cannot succeed.
    GOAL_REJECTED: 'permanent',
    GOAL_ABORTED: 'permanent',
    PLAN_MISMATCH: 'auth',
    DESTINATION_NOT_REGISTERED: 'auth',
    // Safety: stop, do not retry.
    GEOFENCE_VIOLATION: 'safety',
    SAFE_STATE_TRIGGERED: 'safety',
    // Link/discovery — the same goal id may be re-attached, never re-sent.
    ACTION_SERVER_UNAVAILABLE: 'transient',
    DDS_DISCOVERY_TIMEOUT: 'transient',
    TIMEOUT: 'transient',
    AUTHORIZATION_DENIED: 'auth',
    CANCEL_REJECTED: 'permanent',
  };
  for (const [code, classification] of Object.entries(classes)) {
    taxonomy.register(ROS2_PROTOCOL, code, classification);
  }
  return taxonomy;
}

export interface Nav2ProfileOptions {
  site: string;
  robots: readonly Nav2Robot[];
  destinations: readonly Nav2Destination[];
  geofences?: readonly Nav2Geofence[];
}

/** Data-only navigation profile (definitions are supplied by the adapter). */
export function createNav2Profile(options: Nav2ProfileOptions): IndustrialProfile {
  return {
    id: 'ros2-nav2',
    version: 1,
    resources: options.robots.map((robot) => robotResource(options.site, robot)),
    interlocks: options.robots.flatMap((robot) =>
      navigationInterlocks(options.site, robot, options.destinations, options.geofences ?? []),
    ),
    errorTaxonomy: ros2ErrorTaxonomy(),
    capabilities: ['industrial:action', 'industrial:read', 'transport:ros2'],
    recipes: [],
    definitions: [],
  };
}
