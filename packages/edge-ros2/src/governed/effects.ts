/**
 * RFC-026 §5.4 — physical effects derived from the PREPARED navigation goal.
 *
 * Speed and duration are ceilings. The envelope reference binds the receipt to
 * the exact destination/plan that was authorized.
 */

import type { StepEffects } from '@totemsdk/agent-policy';

export interface Nav2Limits {
  /** Robot ResourceId key. */
  resource: string;
  /** Effective speed ceiling (min of goal speed and destination ceiling). */
  maxSpeedMetresPerSecond: string;
  /** Goal wall-clock ceiling, in seconds. */
  maxDurationSeconds: string;
  /** Plan id, or the single destination key. */
  envelopeId: string;
  /** Plan digest, or the destination digest. */
  envelopeDigest: string;
}

export function deriveNav2Effects(limits: Nav2Limits): StepEffects {
  return {
    spends: [],
    physical: {
      speed: [{ resource: limits.resource, metresPerSecond: limits.maxSpeedMetresPerSecond }],
      duration: [{ resource: limits.resource, seconds: limits.maxDurationSeconds }],
      envelopes: [{ envelopeId: limits.envelopeId, envelopeDigest: limits.envelopeDigest }],
    },
  };
}
