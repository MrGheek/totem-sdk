/**
 * RFC-088/089 surface — the public `@totemsdk/eefi` entry point must expose
 * execution binding, ESC-1 escrow and the netting planner.
 */

import {
  createEefiEscrow,
  planNetting,
  validateEefiExecutionBinding,
} from '../index.js';

describe('@totemsdk/eefi public surface', () => {
  it('exports execution binding, escrow and netting', () => {
    expect(typeof validateEefiExecutionBinding).toBe('function');
    expect(typeof createEefiEscrow).toBe('function');
    expect(typeof planNetting).toBe('function');
  });
});
