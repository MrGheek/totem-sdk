/**
 * RFC-026 §5.3 — Nav2 destinations and waypoint plans.
 *
 * A destination is a registered resource: its pose, frame and speed ceiling are
 * data the runtime authorizes against, not values supplied by the caller at
 * dispatch time. A plan binds an ordered set of registered destinations under a
 * canonical digest, so a navigate goal cannot drift from the plan that was
 * approved.
 */

import { hashCanonical } from '@totemsdk/act-core';

/** A pose in a fixed frame (`map` unless the destination says otherwise). */
export interface Nav2Pose {
  frameId: string;
  /** Metres, decimal string. */
  x: string;
  /** Metres, decimal string. */
  y: string;
  /** Radians, decimal string. */
  yaw: string;
}

/** Registered destination metadata (RFC-026 §5.3). */
export interface DestinationMeta {
  /** Fixed frame the pose is expressed in, e.g. `map`. */
  readonly frameId: string;
  readonly x: string;
  readonly y: string;
  readonly yaw: string;
  /** Destination speed ceiling, in m/s (decimal string). */
  readonly maxSpeedMetresPerSecond: string;
  /** Optional geofence the destination must remain inside. */
  readonly geofenceId?: string;
}

/** A destination as a registered resource keyed by `destinationId`. */
export interface Nav2Destination extends DestinationMeta {
  readonly destinationId: string;
}

/** A registered geofence (base-frame circle). */
export interface Nav2Geofence {
  readonly geofenceId: string;
  readonly frameId: string;
  readonly x: string;
  readonly y: string;
  readonly radiusMetres: string;
}

/** An ordered, digest-bound set of registered destinations. */
export interface WaypointPlan {
  readonly planId: string;
  readonly destinations: readonly string[];
  /**
   * Canonical digest over `planId` + ordered destination keys. Computed by
   * {@link createWaypointPlan}; a supplied value that disagrees fails closed.
   */
  readonly planDigest: string;
}

const MAX_WAYPOINTS = 100;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positiveDecimal(value: string): boolean {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}

function decimal(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(9)));
}

export function destinationPose(destination: Nav2Destination): Nav2Pose {
  return {
    frameId: destination.frameId,
    x: destination.x,
    y: destination.y,
    yaw: destination.yaw,
  };
}

/** Euclidean distance between two same-frame poses, in metres. */
export function poseDistanceMetres(a: Nav2Pose, b: Nav2Pose): number {
  return Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y));
}

/** Normalise a yaw angle to `[-π, π]`. */
export function normalizeYaw(radians: number): number {
  if (!Number.isFinite(radians)) return 0;
  const twoPi = Math.PI * 2;
  let wrapped = (radians + Math.PI) % twoPi;
  if (wrapped < 0) wrapped += twoPi;
  return wrapped - Math.PI;
}

/** Structural validation for a registered destination. */
export function validateDestination(destination: Nav2Destination): string[] {
  const issues: string[] = [];
  if (destination.destinationId.trim() === '') issues.push('destinationId is required');
  if (destination.frameId.trim() === '') issues.push(`${destination.destinationId}: frameId is required`);
  if (!finite(Number(destination.x))) issues.push(`${destination.destinationId}: x must be finite`);
  if (!finite(Number(destination.y))) issues.push(`${destination.destinationId}: y must be finite`);
  if (!finite(Number(destination.yaw))) issues.push(`${destination.destinationId}: yaw must be finite`);
  if (!positiveDecimal(destination.maxSpeedMetresPerSecond)) {
    issues.push(`${destination.destinationId}: maxSpeedMetresPerSecond must be positive`);
  }
  return issues;
}

function canonicalPlan(plan: Pick<WaypointPlan, 'planId' | 'destinations'>): Record<string, unknown> {
  return {
    planId: plan.planId,
    destinations: [...plan.destinations],
  };
}

/** Canonical digest over the plan id and the ordered destination keys. */
export function nav2PlanDigest(plan: Pick<WaypointPlan, 'planId' | 'destinations'>): string {
  return hashCanonical('TOTEM_ACT_ROS2_NAV2_WAYPOINT_PLAN_V1', canonicalPlan(plan));
}

/** Build a plan with its canonical digest. */
export function createWaypointPlan(plan: Pick<WaypointPlan, 'planId' | 'destinations'>): WaypointPlan {
  return {
    planId: plan.planId,
    destinations: [...plan.destinations],
    planDigest: nav2PlanDigest(plan),
  };
}

/**
 * Validate a plan against the registered destination catalogue. Returns
 * human-readable issues; empty means valid.
 */
export function validateWaypointPlan(
  plan: WaypointPlan,
  destinations: readonly Nav2Destination[],
): string[] {
  const issues: string[] = [];
  if (plan.planId.trim() === '') issues.push('planId is required');
  if (plan.destinations.length === 0) issues.push(`${plan.planId}: at least one destination is required`);
  if (plan.destinations.length > MAX_WAYPOINTS) {
    issues.push(`${plan.planId}: plan exceeds the ${MAX_WAYPOINTS}-waypoint limit`);
  }
  const byId = new Map(destinations.map((destination) => [destination.destinationId, destination]));
  for (const [index, key] of plan.destinations.entries()) {
    if (!byId.has(key)) issues.push(`${plan.planId}: destination ${index} '${key}' is not registered`);
  }
  if (plan.planDigest !== nav2PlanDigest(plan)) {
    issues.push(`${plan.planId}: planDigest does not match the plan`);
  }
  return issues;
}

export function assertValidWaypointPlan(
  plan: WaypointPlan,
  destinations: readonly Nav2Destination[],
): void {
  const issues = validateWaypointPlan(plan, destinations);
  if (issues.length > 0) {
    throw new Error(`invalid waypoint plan '${plan.planId}': ${issues.join('; ')}`);
  }
}

/**
 * A navigate goal must carry the digest of the plan it was authorized against.
 * A mismatch fails closed before dispatch (RFC-026 §7).
 */
export function assertPlanBinding(plan: WaypointPlan, suppliedDigest: string): void {
  if (suppliedDigest !== plan.planDigest) {
    throw new Error(
      `plan '${plan.planId}' digest mismatch: authorized ${suppliedDigest}, prepared ${plan.planDigest}`,
    );
  }
}

/** Is a destination inside a registered geofence? */
export function destinationWithinGeofence(
  destination: Nav2Destination,
  geofence: Nav2Geofence,
): boolean {
  const distance = Math.hypot(
    Number(destination.x) - Number(geofence.x),
    Number(destination.y) - Number(geofence.y),
  );
  return distance <= Number(geofence.radiusMetres);
}

/** Plan speed ceiling: the slowest destination in the plan. */
export function planSpeedCeiling(
  plan: WaypointPlan,
  destinations: readonly Nav2Destination[],
): string {
  const byId = new Map(destinations.map((destination) => [destination.destinationId, destination]));
  let ceiling = Infinity;
  for (const key of plan.destinations) {
    const destination = byId.get(key);
    if (!destination) continue;
    ceiling = Math.min(ceiling, Number(destination.maxSpeedMetresPerSecond));
  }
  return decimal(Number.isFinite(ceiling) ? ceiling : 0);
}
