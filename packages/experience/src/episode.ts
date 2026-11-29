/**
 * Episode sealing and verification (RFC-047 §9.2, §10, §13).
 *
 * The Episode is a stable commitment to a bounded interval of a Storage
 * Journal. Verification recomputes the commitment from the as-stored entries
 * and does not require ProofGraph.
 *
 * NOTE (Phase-1 caveat): the Journal may forward-migrate an entry on read. An
 * Episode commitment is defined over the *as-stored* representation, so a
 * verifier must read through a journal configured to preserve that form (or a
 * future raw-entry read). This is recorded for the conformance track.
 */

import { hashCanonicalStrict } from '@totemsdk/core';
import type { Journal, JournalEntry } from '@totemsdk/storage';

import type {
  ActorDisclosure,
  ClockDomain,
  ControlOrigin,
  EnvironmentMode,
  EpisodeCompleteness,
  ExperienceActivity,
  ExperienceEpisode,
} from './types.js';

export const EXPERIENCE_EPISODE_VERSION = 1;

/** Content digest of one journal entry's as-stored record. */
export function computeActivityDigest(entry: JournalEntry<ExperienceActivity>): string {
  return hashCanonicalStrict('totem.experience.journal-record.v1', {
    seq: entry.seq,
    version: entry.version,
    createdAt: entry.createdAt,
    activity: entry.record,
  });
}

/** Commitment to a bounded interval, binding the journal identity. */
export function computeIntervalDigest(
  journalId: string,
  entries: readonly JournalEntry<ExperienceActivity>[],
): string {
  return hashCanonicalStrict('totem.experience.episode-interval.v1', {
    journalId,
    entries: entries.map((entry) => ({
      seq: entry.seq,
      digest: computeActivityDigest(entry),
    })),
  });
}

export function computeEpisodeId(
  sessionId: string,
  journalId: string,
  intervalDigest: string,
  controlOrigin: ControlOrigin,
  environment: EnvironmentMode,
  actorDisclosure: ActorDisclosure,
): string {
  return (
    'totem:episode:' +
    hashCanonicalStrict('totem.experience.episode.v1', {
      sessionId,
      journalId,
      intervalDigest,
      controlOrigin,
      environment,
      actorDisclosure,
    })
  );
}

/** Derive disclosure from the records: any actorRef means `disclosed`. */
export function deriveActorDisclosure(
  entries: readonly JournalEntry<ExperienceActivity>[],
): ActorDisclosure {
  return entries.some((entry) => entry.record.actorRef !== undefined) ? 'disclosed' : 'none';
}

export interface SealEpisodeInput {
  journalId: string;
  sessionId: string;
  fromSeq: number;
  toSeq: number;
  controlOrigin: ControlOrigin;
  environment: EnvironmentMode;
  clockDomains: ClockDomain[];
  completeness?: EpisodeCompleteness;
  /** Defaults from the records; pass `none` to assert no actor linkage. */
  actorDisclosure?: ActorDisclosure;
  sealedAt?: number;
}

export async function sealEpisode(
  journal: Journal<ExperienceActivity>,
  input: SealEpisodeInput,
): Promise<ExperienceEpisode> {
  if (!Number.isInteger(input.fromSeq) || input.fromSeq < 1) {
    throw new Error('fromSeq must be a positive integer');
  }
  if (!Number.isInteger(input.toSeq) || input.toSeq < input.fromSeq) {
    throw new Error('toSeq must be an integer >= fromSeq');
  }

  const entries = await journal.read(input.fromSeq, input.toSeq);
  if (entries.length === 0) {
    throw new Error('episode interval contains no journal entries');
  }

  const intervalDigest = computeIntervalDigest(input.journalId, entries);
  const actorDisclosure = input.actorDisclosure ?? deriveActorDisclosure(entries);
  const episodeId = computeEpisodeId(
    input.sessionId,
    input.journalId,
    intervalDigest,
    input.controlOrigin,
    input.environment,
    actorDisclosure,
  );

  return {
    schema: 'totem:experience:episode/v1',
    episodeId,
    sessionId: input.sessionId,
    journalId: input.journalId,
    interval: {
      fromSeq: input.fromSeq,
      toSeq: input.toSeq,
      recordCount: entries.length,
      firstAt: entries[0]!.createdAt,
      lastAt: entries[entries.length - 1]!.createdAt,
    },
    intervalDigest,
    controlOrigin: input.controlOrigin,
    environment: input.environment,
    actorDisclosure,
    completeness: input.completeness ?? { complete: true, gaps: [] },
    clockDomains: input.clockDomains,
    sealedAt: input.sealedAt ?? Date.now(),
    version: EXPERIENCE_EPISODE_VERSION,
  };
}

export interface EpisodeVerification {
  valid: boolean;
  reasons: string[];
}

/** Verify from as-stored entries (used by portable evidence bundles). */
export function verifyEpisodeEntries(
  journalId: string,
  entries: readonly JournalEntry<ExperienceActivity>[],
  episode: ExperienceEpisode,
): EpisodeVerification {
  const reasons: string[] = [];

  if (episode.journalId !== journalId) reasons.push('JOURNAL_MISMATCH');
  if (entries.length !== episode.interval.recordCount) reasons.push('RECORD_COUNT_MISMATCH');

  const intervalDigest = computeIntervalDigest(journalId, entries);
  if (intervalDigest !== episode.intervalDigest) reasons.push('INTERVAL_DIGEST_MISMATCH');

  const episodeId = computeEpisodeId(
    episode.sessionId,
    episode.journalId,
    intervalDigest,
    episode.controlOrigin,
    episode.environment,
    episode.actorDisclosure,
  );
  if (episodeId !== episode.episodeId) reasons.push('EPISODE_ID_MISMATCH');

  if (episode.completeness.complete && episode.completeness.gaps.length > 0) {
    reasons.push('COMPLETENESS_CONTRADICTION');
  }

  if (
    episode.actorDisclosure === 'none' &&
    entries.some((entry) => entry.record.actorRef !== undefined)
  ) {
    reasons.push('ACTOR_DISCLOSURE_CONTRADICTION');
  }

  return { valid: reasons.length === 0, reasons };
}

/** Verify an Episode against a live journal. */
export async function verifyEpisode(
  journal: Journal<ExperienceActivity>,
  journalId: string,
  episode: ExperienceEpisode,
): Promise<EpisodeVerification> {
  const entries = await journal.read(episode.interval.fromSeq, episode.interval.toSeq);
  return verifyEpisodeEntries(journalId, entries, episode);
}
