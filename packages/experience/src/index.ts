/**
 * `@totemsdk/experience` — Phase 1 thin Experience Spine (RFC-047).
 *
 * Reuse Storage for ordering, ArtifactStore for bytes, ProofGraph for
 * relationships. Experience adds only typed activity, physical time alignment,
 * control origin, and the Episode commitment.
 */

import { createJournal, MemoryStore } from '@totemsdk/storage';
import type { Journal, JournalOptions } from '@totemsdk/storage';

import type { ExperienceActivity } from './types.js';

export type {
  ControlOrigin,
  EnvironmentMode,
  ActorDisclosure,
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
  deriveActorDisclosure,
  sealEpisode,
  verifyEpisode,
  verifyEpisodeEntries,
} from './episode.js';
export type { SealEpisodeInput, EpisodeVerification } from './episode.js';

export type { Journal, JournalEntry, JournalOptions } from '@totemsdk/storage';
export { JOURNAL_RECORD_VERSION } from '@totemsdk/storage';

/**
 * Convenience for tests/examples: an in-memory Journal over `MemoryStore`.
 * Production callers MUST supply their own durable adapter.
 */
export function createMemoryJournal(
  options: JournalOptions<ExperienceActivity> = {},
): Journal<ExperienceActivity> {
  return createJournal<ExperienceActivity>(new MemoryStore(), {
    requireAckMode: 'volatile',
    ...options,
  });
}
