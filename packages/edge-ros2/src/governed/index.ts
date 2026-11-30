/**
 * RFC-026 — governed ROS 2 action / Nav2 profile.
 *
 * Lives beside the wire connector as `@totemsdk/edge-ros2/governed`: this entry
 * point authorizes a bounded navigation goal against registered destinations
 * and a digest-bound plan; the ROS 2 transport carries the action wire and Nav2
 * owns path planning, obstacle avoidance and the control loop.
 */

export { Nav2TransportError, createNav2Definitions } from './adapter.js';
export type { Nav2AdapterOptions, Nav2OperationProgress } from './adapter.js';

export {
  assertPlanBinding,
  assertValidWaypointPlan,
  createWaypointPlan,
  destinationPose,
  destinationWithinGeofence,
  nav2PlanDigest,
  normalizeYaw,
  planSpeedCeiling,
  poseDistanceMetres,
  validateDestination,
  validateWaypointPlan,
} from './nav2.js';
export type { DestinationMeta, Nav2Destination, Nav2Geofence, Nav2Pose, WaypointPlan } from './nav2.js';

export { createJsonNav2Codec } from './codec.js';
export type { Nav2Codec, Nav2Progress } from './codec.js';

export { deriveNav2Effects } from './effects.js';
export type { Nav2Limits } from './effects.js';

export {
  NAV2_FOLLOW_ACTION,
  NAV2_FOLLOW_ACTION_TYPE,
  NAV2_NAVIGATE_ACTION,
  NAV2_NAVIGATE_ACTION_TYPE,
  NAV2_STOP_TOPIC,
  NAV2_TWIST_TYPE,
  ROS2_PROTOCOL,
  createNav2Profile,
  navigationInterlocks,
  robotResource,
  robotResourceId,
  ros2ErrorTaxonomy,
} from './profile.js';
export type { Nav2ProfileOptions, Nav2Robot } from './profile.js';

export { runNav2Conformance } from './conformance.js';
export type { Nav2ConformanceCheck, Nav2ConformanceOptions, Nav2ConformanceReport } from './conformance.js';
