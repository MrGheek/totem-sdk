/**
 * RFC-026 §5.3 — Nav2 wire codec.
 *
 * `@totemsdk/edge-ros2` never owns the DDS layer: the caller injects the
 * transport, and serialisation is part of that transport's job. The governed
 * profile therefore takes a `Nav2Codec` for goal/feedback/TF payloads.
 *
 * `createJsonNav2Codec` is the reference implementation. It is suitable for
 * simulation, contract tests and transports that negotiate JSON payloads; a
 * production rclnodejs/Cyclone integration supplies a CDR codec for the same
 * port without changing the governed layer.
 */

import { TextDecoder, TextEncoder } from 'node:util';
import type { Ros2Message } from '../transport.js';
import { normalizeYaw, type Nav2Pose } from './nav2.js';

export interface Nav2Progress {
  fraction?: number;
  remainingMetres?: string;
  detail?: string;
}

export interface Nav2Codec {
  /** Serialise a `NavigateToPose` goal payload. */
  encodeNavigateToPose(pose: Nav2Pose, behaviorTree?: string): Ros2Message;
  /** Serialise a `FollowWaypoints` goal payload. */
  encodeFollowWaypoints(poses: readonly Nav2Pose[], behaviorTree?: string): Ros2Message;
  /** Read a pose out of a TF message (or a direct pose payload). */
  decodePose(message: Ros2Message, targetFrameId: string, sourceFrameId?: string): Nav2Pose | undefined;
  /** Read Nav2 feedback (distance remaining, waypoint index, recoveries). */
  decodeFeedback(message: Ros2Message): Nav2Progress;
  /** Serialise a zero `geometry_msgs/Twist` for the declared safe state. */
  encodeZeroVelocity(): Ros2Message;
}

function encode(payload: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(payload));
}

function decode(message: Ros2Message): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(message.data));
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined;
}

function numeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function quaternionOf(yaw: number): { x: number; y: number; z: number; w: number } {
  return { x: 0, y: 0, z: Math.sin(yaw / 2), w: Math.cos(yaw / 2) };
}

function yawOf(quaternion: Record<string, unknown>): number {
  const z = numeric(quaternion.z) ?? 0;
  const w = numeric(quaternion.w) ?? 1;
  return normalizeYaw(2 * Math.atan2(z, w));
}

function posePayload(pose: Nav2Pose): Record<string, unknown> {
  return {
    header: { frame_id: pose.frameId, stamp: { sec: 0, nanosec: 0 } },
    pose: {
      position: { x: Number(pose.x), y: Number(pose.y), z: 0 },
      orientation: quaternionOf(Number(pose.yaw)),
    },
  };
}

export function createJsonNav2Codec(): Nav2Codec {
  return {
    encodeNavigateToPose(pose, behaviorTree = '') {
      return {
        data: encode({ pose: posePayload(pose), behavior_tree: behaviorTree }),
        type: 'nav2_msgs/action/NavigateToPose_Goal',
        receivedAt: Date.now(),
      };
    },

    encodeFollowWaypoints(poses, behaviorTree = '') {
      return {
        data: encode({ poses: poses.map(posePayload), behavior_tree: behaviorTree }),
        type: 'nav2_msgs/action/FollowWaypoints_Goal',
        receivedAt: Date.now(),
      };
    },

    decodePose(message, targetFrameId, sourceFrameId) {
      const body = decode(message);
      if (!body) return undefined;

      // Direct reference payload: { frameId | frame_id, x, y, yaw }.
      const directFrame = text(body.frameId) ?? text(body.frame_id);
      if (directFrame !== undefined) {
        const x = numeric(body.x);
        const y = numeric(body.y);
        if (x !== undefined && y !== undefined) {
          return { frameId: directFrame, x: String(x), y: String(y), yaw: String(numeric(body.yaw) ?? 0) };
        }
      }

      const transforms = body.transforms;
      if (!Array.isArray(transforms)) return undefined;
      for (const entry of transforms) {
        const transform = record(entry);
        if (!transform) continue;
        const header = record(transform.header);
        const child = text(transform.child_frame_id);
        const from = text(header?.frame_id);
        if (from !== targetFrameId) continue;
        if (sourceFrameId !== undefined && child !== undefined && child !== sourceFrameId) continue;
        const bodyOf = record(transform.transform);
        const translation = record(bodyOf?.translation);
        const rotation = record(bodyOf?.rotation);
        if (!translation || !rotation) continue;
        const x = numeric(translation.x);
        const y = numeric(translation.y);
        if (x === undefined || y === undefined) continue;
        return {
          frameId: targetFrameId,
          x: String(x),
          y: String(y),
          yaw: String(yawOf(rotation)),
        };
      }
      return undefined;
    },

    decodeFeedback(message) {
      const body = decode(message);
      if (!body) return {};
      const progress: Nav2Progress = {};
      const fraction = numeric(body.fraction);
      const remaining = numeric(body.distance_remaining ?? body.remainingMetres ?? body.remaining_metres);
      if (fraction !== undefined) progress.fraction = Math.min(1, Math.max(0, fraction));
      if (remaining !== undefined) progress.remainingMetres = String(remaining);
      const waypoint = numeric(body.current_waypoint);
      const recoveries = numeric(body.number_of_recoveries);
      const detail = text(body.detail);
      if (detail !== undefined) {
        progress.detail = detail;
      } else if (waypoint !== undefined) {
        progress.detail = `waypoint ${String(waypoint)}${recoveries !== undefined ? ` (${String(recoveries)} recoveries)` : ''}`;
      }
      return progress;
    },

    encodeZeroVelocity() {
      return {
        data: encode({
          linear: { x: 0, y: 0, z: 0 },
          angular: { x: 0, y: 0, z: 0 },
        }),
        type: 'geometry_msgs/msg/Twist',
        receivedAt: Date.now(),
      };
    },
  };
}
