import { describe, expect, it } from 'vitest';
import { JunctionEngine } from '../../src/engine/engine';
import { loadEngineConfig } from '../../src/config';
import { isSafeRecoveredState } from '../../src/services/junctionRuntime';

const engine = new JunctionEngine(loadEngineConfig());
const validState = () => engine.createInitialState('Recovery test', 1_700_000_000_000);

describe('persisted junction snapshot validation', () => {
  it('accepts a complete initial engine state', () => {
    expect(isSafeRecoveredState(validState())).toBe(true);
  });

  it('rejects malformed queue items before recovery', () => {
    const state = validState() as any;
    state.queues.EAST.push({ vehicleId: 'V-1', vehicleType: 'UNKNOWN', arrivedAt: 1, sequenceNo: 1 });
    state.firstWaitingAt.EAST = 1;
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects an invalid pending command', () => {
    const state = validState() as any;
    state.pendingCommand = { id: 1, sentAt: 10, deadline: 5, signals: { NORTH: 'RED' } };
    state.commandSeq = 1;
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects inconsistent queue waiting timestamps', () => {
    const state = validState() as any;
    state.queues.WEST.push({ vehicleId: 'V-2', vehicleType: 'TRUCK', arrivedAt: 10, sequenceNo: 1 });
    // A non-empty queue must have the timestamp used by starvation scoring.
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects an all-red override with a non-red desired signal', () => {
    const state = validState() as any;
    state.desiredOverrideAllRed = true;
    expect(isSafeRecoveredState(state)).toBe(false);
  });
});
