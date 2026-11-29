/**
 * Regression-only training fixtures (RFC-077 M0).
 *
 * These are deterministic fakes used to prove record, policy and release-gate
 * semantics. They are **not** a trainer, an evaluator or qualification evidence.
 * New code should import from `@totemsdk/intelligence/training/fixtures`; the
 * same symbols remain re-exported from `./training` for compatibility and are
 * marked `@deprecated` there.
 */

export * from './fakes.js';
