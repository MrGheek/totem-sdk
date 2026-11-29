/**
 * RFC-089 V2 — deterministic chunking (`totem:chunking:v1`).
 *
 * The upstream `ragChunk` helper was removed in QVAC 0.25, so chunk boundaries
 * are now a Totem-normative choice. This policy is deliberately simple and
 * byte-stable: normalize newlines, split by paragraph/sentence or fixed
 * windows, pack to a code-point budget and repeat a fixed overlap.
 */

import { canonicalJson } from '../training/canonical.js';
import type { ChunkingPolicy, RagDigest } from './types.js';

export const TOTEM_CHUNKING_V1: ChunkingPolicy = {
  id: 'totem:chunking:v1',
  chunkSize: 800,
  overlap: 100,
  splitStrategy: 'paragraph',
};

export function chunkText(content: string, policy: ChunkingPolicy = TOTEM_CHUNKING_V1): string[] {
  validateChunkingPolicy(policy);
  const text = normalize(content);
  if (!text) return [];

  const units = splitUnits(text, policy);
  const chunks: string[] = [];
  let current = '';

  for (const unit of units) {
    const candidate = current ? `${current} ${unit}` : unit;
    if (points(candidate).length <= policy.chunkSize) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = '';
    }
    const unitLength = points(unit).length;
    if (unitLength > policy.chunkSize) {
      const pieces = hardSplit(unit, policy.chunkSize);
      for (let i = 0; i < pieces.length - 1; i++) chunks.push(pieces[i]);
      current = pieces[pieces.length - 1] ?? '';
    } else {
      current = unit;
    }
  }
  if (current) chunks.push(current);

  return applyOverlap(chunks, policy.overlap)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length > 0);
}

/** Domain-separated digest of the chunking policy, for document ids. */
export function chunkingPolicyDigest(policy: ChunkingPolicy, digest: RagDigest): string {
  return digest('TOTEM_RAG_CHUNKING_V1', canonicalJson(policy));
}

export function validateChunkingPolicy(policy: ChunkingPolicy): void {
  if (policy.id !== 'totem:chunking:v1') {
    throw new Error(`rag: unsupported chunking policy '${String(policy.id)}'`);
  }
  if (!Number.isInteger(policy.chunkSize) || policy.chunkSize <= 0) {
    throw new Error('rag: chunkSize must be a positive integer');
  }
  if (!Number.isInteger(policy.overlap) || policy.overlap < 0) {
    throw new Error('rag: overlap must be a non-negative integer');
  }
  if (policy.overlap >= policy.chunkSize) {
    throw new Error('rag: overlap must be smaller than chunkSize');
  }
  if (!['paragraph', 'sentence', 'fixed'].includes(policy.splitStrategy)) {
    throw new Error(`rag: unknown splitStrategy '${String(policy.splitStrategy)}'`);
  }
}

function normalize(content: string): string {
  return content.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
}

function splitUnits(text: string, policy: ChunkingPolicy): string[] {
  if (policy.splitStrategy === 'fixed') return hardSplit(text, policy.chunkSize);
  if (policy.splitStrategy === 'sentence') return splitSentences(text);
  const paragraphs = text.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  return paragraphs.flatMap((paragraph) => splitSentences(paragraph));
}

// Avoid a regex lookbehind so Bare and older engines behave identically.
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== '.' && char !== '!' && char !== '?') continue;
    let next = i + 1;
    while (next < text.length && /\s/.test(text[next])) next++;
    if (next > i + 1 && next < text.length) {
      const sentence = text.slice(start, i + 1).trim();
      if (sentence) out.push(sentence);
      start = next;
      i = next - 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function hardSplit(text: string, size: number): string[] {
  const chars = points(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) {
    out.push(chars.slice(i, i + size).join(''));
  }
  return out;
}

function applyOverlap(chunks: string[], overlap: number): string[] {
  if (overlap <= 0 || chunks.length <= 1) return chunks;
  const out: string[] = [chunks[0]];
  for (let i = 1; i < chunks.length; i++) {
    const previous = points(chunks[i - 1]);
    const tail = previous.slice(Math.max(0, previous.length - overlap)).join('');
    out.push(tail ? `${tail} ${chunks[i]}` : chunks[i]);
  }
  return out;
}

function points(value: string): string[] {
  return Array.from(value);
}
