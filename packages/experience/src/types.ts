/**
 * `@totemsdk/experience` — Phase 1 thin Experience Spine (RFC-047).
 *
 * Owns only the domain semantics the existing packages do not provide:
 * typed activity, physical time alignment, control origin, and an Episode
 * commitment over a bounded Storage Journal interval. It does not implement a
 * recorder, graph, artifact store, authority, or decision receipt.
 */

export type ControlOrigin =
  | 'human-demonstration'
  | 'human-teleoperation'
  | 'autonomous'
  | 'scripted'
  | 'simulation'
  | 'mixed'
  | 'unknown';

export type EnvironmentMode = 'real' | 'simulated' | 'hybrid' | 'unknown';

/**
 * How the actor is disclosed in an Episode. Builders may choose `none` to
 * compose activity without any entity linkage (absence != invalid, RFC-056).
 */
export type ActorDisclosure = 'disclosed' | 'pseudonymous' | 'none';

/** RFC-047 §7 — an identifier is not canonical just because it is called `id`. */
export interface ExperienceRef {
  owner: string;
  namespace: string;
  id: string;
  digest?: string;
}

export interface ExperienceScopedId {
  owner: string;
  id: string;
  scope: { ref?: ExperienceRef; digest?: string; parentId?: string };
}

/** RFC-047 §17 — physical time is distinct from recording time. */
export interface ClockDomain {
  id: string;
  kind: 'wall' | 'monotonic' | 'sensor' | 'unknown';
  uncertaintyMs?: number;
  calibrationRef?: ExperienceRef;
}

export interface TimeAlignment {
  clockDomainId: string;
  at: number;
  uncertaintyMs?: number;
}

/** RFC-047 §5 and §26.1 — typed activity. */
export type ActivityKind =
  | 'observation'
  | 'human-control-input'
  | 'inference-reference'
  | 'decision-reference'
  | 'authorization-reference'
  | 'action-state-transition'
  | 'verification-reference'
  | 'intervention'
  | 'recording-gap'
  | 'model-action'
  | 'action-chunk';

/** The record stored in the Storage Journal as the journal entry's `record`. */
export interface ExperienceActivity {
  kind: ActivityKind;
  clock: TimeAlignment;
  controlOrigin: ControlOrigin;
  environment: EnvironmentMode;
  /** Actor reference — an EntityRef-shaped value, not a raw address. */
  actorRef?: ExperienceRef;
  /** Referenced native receipts/artifacts, unchanged. */
  refs?: ExperienceRef[];
  data?: Record<string, unknown>;
}

/** RFC-047 §8 — a bounded recording session. */
export interface ExperienceSession {
  sessionId: string;
  journalId: string;
  startedAt: number;
  clockDomains: ClockDomain[];
  metadata?: Record<string, unknown>;
}

/** RFC-047 §9.2 / §10 — a bounded journal interval. */
export interface EpisodeInterval {
  fromSeq: number;
  toSeq: number;
  recordCount: number;
  firstAt: number;
  lastAt: number;
}

export interface EpisodeCompleteness {
  complete: boolean;
  gaps: Array<{ fromSeq: number; toSeq: number; reason?: string }>;
}

/** RFC-047 §9.2 — the independently verifiable Episode commitment. */
export interface ExperienceEpisode {
  schema: 'totem:experience:episode/v1';
  episodeId: string;
  sessionId: string;
  journalId: string;
  interval: EpisodeInterval;
  intervalDigest: string;
  controlOrigin: ControlOrigin;
  environment: EnvironmentMode;
  actorDisclosure: ActorDisclosure;
  completeness: EpisodeCompleteness;
  clockDomains: ClockDomain[];
  sealedAt: number;
  version: number;
}
