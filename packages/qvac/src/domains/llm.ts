/**
 * @totemsdk/qvac/llm — LLM domain adapter (completion / batchCompletion / finetune).
 *
 * Params and results are the genuine `@qvac/sdk@0.24.2` shapes (see
 * `src/vendor/qvac-sdk.d.ts`): completion returns a live `CompletionRun`
 * (requestId + `events` + `final`), not a flattened `{ text }`.
 */

import type { IntelligenceProvider } from '@totemsdk/intelligence';
import { bindDomain } from './adapter.js';
import type { QvacOp } from './adapter.js';

import type {
  BatchCompletionRun,
  CompletionParams,
  CompletionRun,
  FinetuneHandle,
  FinetuneRunParams,
} from '../vendor/qvac-sdk.js';

export const llmDomain = 'llm' as const;

export type {
  BatchCompletionRun,
  CompletionParams,
  CompletionRun,
  FinetuneHandle,
  FinetuneRunParams,
  FinetuneRunOptions,
  FinetuneValidation,
  FinetuneProgress,
  FinetuneResult,
  FinetuneStatus,
  CompletionEvent,
  CompletionFinal,
  CompletionStats,
  StopReason,
} from '../vendor/qvac-sdk.js';

export interface QvacLlmOps {
  completion: QvacOp<CompletionParams, CompletionRun>;
  batchCompletion: QvacOp<Record<string, unknown>, BatchCompletionRun>;
  finetune: QvacOp<FinetuneRunParams, FinetuneHandle>;
}

export function llmAdapter(provider: IntelligenceProvider): QvacLlmOps {
  return {
    completion: bindDomain(provider, llmDomain, 'completion'),
    batchCompletion: bindDomain(provider, llmDomain, 'batchCompletion'),
    finetune: bindDomain(provider, llmDomain, 'finetune'),
  };
}