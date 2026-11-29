/**
 * RFC-077 §7.3 — QVAC training port.
 *
 * The load-bearing property: the port owns the long-running FinetuneHandle
 * beyond the initial call. `start()` must return while training is still
 * running, `inspect()` must report that state, `cancel()` must target the
 * upstream requestId, and a terminal result without a digest-bearing adapter
 * must fail closed.
 */

import { createQvacTrainingPort, type QvacTrainingPortOptions } from '../training.js';
import type { TrainingArtifactRef, TrainingRequest } from '@totemsdk/intelligence/training';
import type { FinetuneRunParams } from '../vendor/qvac-sdk.js';

const REQUEST: TrainingRequest = {
  runId: 'run-1',
  baseModel: { namespace: 'models', algorithm: 'sha3-256', digest: 'a'.repeat(64) },
  collectionId: 'collection-1',
  trainingExampleIds: ['ex-1', 'ex-2'],
  hyperparameters: { epochs: 1, contextLength: 2048 },
  seeds: [7],
  outputPolicy: 'candidate-only',
};

const mapRequest = (request: TrainingRequest): FinetuneRunParams => ({
  modelId: request.baseModel.digest,
  options: {
    trainDatasetDir: '/var/lib/totem/train',
    validation: { type: 'split', fraction: 0.1 },
    outputParametersDir: '/var/lib/totem/adapters',
    numberOfEpochs: 1,
    contextLength: 2048,
  },
  operation: 'start',
});

const resolveAdapter =
  (digest: string) =>
  (): TrainingArtifactRef => ({
    namespace: 'training/adapters',
    algorithm: 'sha3-256',
    digest,
  });

function progress(overrides: Record<string, unknown> = {}) {
  return {
    is_train: true,
    loss: 0.9,
    loss_uncertainty: null,
    accuracy: null,
    accuracy_uncertainty: null,
    global_steps: 1,
    current_epoch: 0,
    current_batch: 1,
    total_batches: 5,
    elapsed_ms: 100,
    eta_ms: 4000,
    ...overrides,
  };
}

function makeSdk() {
  let resolveResult: (value: unknown) => void = () => {};
  let rejectResult: (error: unknown) => void = () => {};
  const result = new Promise<unknown>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const handle = {
    requestId: 'qvac-req-1',
    progressStream: (async function* () {
      yield progress({ current_batch: 2, global_steps: 2 });
      yield progress({ current_batch: 5, global_steps: 5, loss: 0.4 });
    })(),
    result,
  };
  const finetune = jest.fn(async () => handle);
  const cancel = jest.fn(async () => ({ ok: true }));
  return {
    sdk: { version: '0.24.2', finetune, cancel },
    handle,
    finetune,
    cancel,
    resolveResult: (value: unknown) => resolveResult(value),
    rejectResult: (error: unknown) => rejectResult(error),
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

function portWith(fake: ReturnType<typeof makeSdk>, extra: QvacTrainingPortOptions = {}) {
  return createQvacTrainingPort({ sdk: fake.sdk, mapRequest, ...extra });
}

describe('@totemsdk/qvac/training — QVAC TrainingPort', () => {
  it('reports only capabilities it can actually back', async () => {
    const port = createQvacTrainingPort({ sdk: makeSdk().sdk, mapRequest });
    const caps = await port.capabilities();
    expect(caps.providerId).toBe('qvac');
    expect(caps.adapters).toEqual(['lora']);
    expect(caps.outputFormats).toEqual(['gguf']);
    expect(caps.checkpointResume).toBe(false);
    expect(caps.checkpoint?.evidence).toBe('none');
    expect(caps.limitations?.join(' ')).toMatch(/checkpoint save\/resume not verified/);
    expect(caps.limitations?.join(' ')).toMatch(/no native-runtime qualification/);
  });

  it('prepares a stable, tamper-evident command digest', async () => {
    const port = createQvacTrainingPort({ sdk: makeSdk().sdk, mapRequest });
    const first = await port.prepare(REQUEST);
    const second = await port.prepare(REQUEST);
    const changed = await port.prepare({
      ...REQUEST,
      hyperparameters: { ...REQUEST.hyperparameters, epochs: 2 },
    });
    expect(first.preparedCommandDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(second.preparedCommandDigest).toBe(first.preparedCommandDigest);
    expect(changed.preparedCommandDigest).not.toBe(first.preparedCommandDigest);
  });

  it('rejects an invalid request before dispatch', async () => {
    const port = createQvacTrainingPort({ sdk: makeSdk().sdk, mapRequest });
    await expect(port.prepare({ ...REQUEST, trainingExampleIds: [] })).rejects.toThrow(/at least one training example/);
    await expect(port.prepare({ ...REQUEST, seeds: [] })).rejects.toThrow(/at least one seed/);
    await expect(port.prepare({ ...REQUEST, baseModel: { namespace: 'm', algorithm: 'sha3-256', digest: '' } }))
      .rejects.toThrow(/baseModel/);
  });

  it('returns from start() while the handle is still running and owns the long-lived handle', async () => {
    const fake = makeSdk();
    const port = portWith(fake, { resolveAdapter: resolveAdapter('b'.repeat(64)) });
    const prepared = await port.prepare(REQUEST);

    const started = await port.start(prepared, 'idem-1');
    expect(started.status).toBe('accepted');
    if (started.status !== 'accepted') return;
    expect(started.jobRef).toBe('qvac-job:qvac-req-1');
    expect(fake.finetune).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: REQUEST.baseModel.digest, operation: 'start' }),
    );

    // The upstream result has not settled: the job is running, not complete.
    expect(await port.inspect(started.jobRef)).toMatchObject({ status: 'running' });

    fake.resolveResult({ type: 'finetune', status: 'COMPLETED' });
    await flush();

    expect(await port.inspect(started.jobRef)).toEqual({
      status: 'confirmed',
      adapterRef: {
        namespace: 'training/adapters',
        algorithm: 'sha3-256',
        digest: 'b'.repeat(64),
      },
    });
  });

  it('never dispatches a duplicate run for a replayed idempotency key', async () => {
    const fake = makeSdk();
    const port = portWith(fake);
    const prepared = await port.prepare(REQUEST);

    const first = await port.start(prepared, 'idem-1');
    const replay = await port.start(prepared, 'idem-1');
    expect(first.status).toBe('accepted');
    expect(replay.status).toBe('accepted');
    if (first.status !== 'accepted' || replay.status !== 'accepted') return;
    expect(replay.jobRef).toBe(first.jobRef);
    expect(fake.finetune).toHaveBeenCalledTimes(1);
  });

  it('forwards cancellation to the upstream requestId after the initial return', async () => {
    const fake = makeSdk();
    const port = portWith(fake);
    const prepared = await port.prepare(REQUEST);
    const started = await port.start(prepared, 'idem-1');
    if (started.status !== 'accepted') throw new Error('start was rejected');

    const ack = await port.cancel(started.jobRef);
    expect(ack).toEqual({ acknowledged: true });
    expect(fake.cancel).toHaveBeenCalledWith({ requestId: 'qvac-req-1' });
    // A cancellation request is a phase, never a terminal claim.
    expect(await port.inspect(started.jobRef)).toMatchObject({ status: 'cancelling' });
  });

  it('maps FinetuneProgress events and reports the latest fraction on inspect', async () => {
    const fake = makeSdk();
    const port = portWith(fake);
    const started = await port.start(await port.prepare(REQUEST), 'idem-1');
    if (started.status !== 'accepted') throw new Error('start was rejected');

    const events: unknown[] = [];
    for await (const event of port.progress!(started.jobRef)) events.push(event);
    expect(events).toEqual([
      { status: 'running', fraction: 0.4, detail: 'epoch 0 · step 2 · loss 0.9 · eta 4s' },
      { status: 'running', fraction: 1, detail: 'epoch 0 · step 5 · loss 0.4 · eta 4s' },
    ]);
    expect(await port.inspect(started.jobRef)).toMatchObject({ status: 'running', progress: 1 });
  });

  it('rejects a start that cannot build real QVAC FinetuneRunParams', async () => {
    const fake = makeSdk();
    const port = createQvacTrainingPort({ sdk: fake.sdk });
    const prepared = await port.prepare(REQUEST);
    const started = await port.start(prepared, 'idem-1');
    expect(started).toEqual({
      status: 'rejected',
      reason: 'qvac/training requires mapRequest: the neutral TrainingRequest is not a QVAC FinetuneRunParams',
    });
    expect(fake.finetune).not.toHaveBeenCalled();
  });

  it('fails closed when the terminal result has no digest-bearing adapter', async () => {
    const fake = makeSdk();
    const port = portWith(fake);
    const started = await port.start(await port.prepare(REQUEST), 'idem-1');
    if (started.status !== 'accepted') throw new Error('start was rejected');

    fake.resolveResult({ type: 'finetune', status: 'COMPLETED', stats: { global_steps: 5 } });
    await flush();

    const observation = await port.inspect(started.jobRef);
    expect(observation.status).toBe('failed');
    expect(observation.error).toMatch(/no digest-bearing adapter/);
    expect(observation.adapterRef).toBeUndefined();
  });

  it('records an upstream rejection as failed, not confirmed', async () => {
    const fake = makeSdk();
    const port = portWith(fake);
    const started = await port.start(await port.prepare(REQUEST), 'idem-1');
    if (started.status !== 'accepted') throw new Error('start was rejected');

    fake.rejectResult(new Error('worker died mid-epoch'));
    await flush();

    expect(await port.inspect(started.jobRef)).toEqual({
      status: 'failed',
      error: 'worker died mid-epoch',
    });
  });

  it('returns unknown for an unregistered job and refuses cancel', async () => {
    const port = createQvacTrainingPort({ sdk: makeSdk().sdk, mapRequest });
    expect((await port.inspect('qvac-job:nope')).status).toBe('unknown');
    expect(await port.cancel('qvac-job:nope')).toEqual({ acknowledged: false });
  });

  it('fails closed when no SDK is injected', async () => {
    const port = createQvacTrainingPort({ mapRequest });
    const prepared = await port.prepare(REQUEST);
    await expect(port.start(prepared, 'idem-1')).rejects.toThrow(/no sdk or sdkLoader/);
  });
});
