/**
 * `@totemsdk/experience` — Phase 1 thin Experience Spine (RFC-047).
 *
 * Reuse Storage for ordering, ArtifactStore for bytes, ProofGraph for
 * relationships. Experience adds only typed activity, physical time alignment,
 * control origin, and the Episode commitment.
 */

export type {
  ControlOrigin,
  EnvironmentMode,
  ExperienceRef,
  ExperienceScopedId,
  ClockDomain,
  TimeAlignment,
  ActivityKind,
  ExperienceActivity,
  ExperienceSession,
  EpisodeInterval,
  EpisodeCompleteness,
  ExperienceEpisode,
} from './types.js';

export {
  EXPERIENCE_EPISODE_VERSION,
  computeActivityDigest,
  computeIntervalDigest,
  computeEpisodeId,
  sealEpisode,
  verifyEpisode,
  verifyEpisodeEntries,
} from './episode.js';
export type { SealEpisodeInput, EpisodeVerification } from './episode.js';
