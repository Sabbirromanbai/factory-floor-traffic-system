import { describe, expect, it } from 'vitest';
import { JunctionEngine } from '../../src/engine/engine';
import { JunctionState } from '../../src/engine/types';
import { loadEngineConfig } from '../../src/config';
import { isSafeRecoveredState } from '../../src/services/junctionRuntime';

const engine = new JunctionEngine(loadEngineConfig());
const validState = () => engine.createInitialState('Recovery test', 1_700_000_000_000);

const T0 = 1_700_000_000_000;

/** A genuine DEGRADED state, produced by driving the real engine. */
function degradedState(): JunctionState {
  const s = engine.createInitialState('Degraded test', T0);
  engine.applyTelemetry(
    s,
    { kind: 'VEHICLE_ARRIVED', vehicleId: 'E1', vehicleType: 'TRUCK', direction: 'EAST', sequenceNo: 1 },
    T0 + 100,
  );
  engine.tick(s, T0 + 8_000); // NS_YELLOW + pending command
  engine.applyControllerResponse(s, 'NACK', T0 + 8_010); // DEGRADED + ALL_RED command
  return s;
}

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

  it('accepts a genuine DEGRADED state produced by the engine', () => {
    const s = degradedState();
    expect(s.mode).toBe('DEGRADED');
    expect(isSafeRecoveredState(s)).toBe(true);
  });

  it('accepts a genuine FAIL_SAFE state produced by the engine', () => {
    const s = degradedState();
    engine.applyControllerResponse(s, 'NACK', T0 + 8_020);
    expect(s.mode).toBe('FAIL_SAFE');
    expect(isSafeRecoveredState(s)).toBe(true);
  });

  it('accepts a genuine post-restart recovery state produced by the engine', () => {
    const s = degradedState();
    engine.recoverAfterRestart(s, T0 + 9_000);
    expect(isSafeRecoveredState(s)).toBe(true);
  });

  it('accepts a genuine state with queued vehicles and a pending command', () => {
    const s = validState();
    engine.applyTelemetry(
      s,
      { kind: 'VEHICLE_ARRIVED', vehicleId: 'V-9', vehicleType: 'FORKLIFT', direction: 'WEST', sequenceNo: 3 },
      T0 + 500,
    );
    expect(s.queues.WEST).toHaveLength(1);
    expect(isSafeRecoveredState(s)).toBe(true);
  });

  it('rejects a snapshot without the actualConfirmed flag (pre-flag format)', () => {
    const state = validState() as any;
    delete state.actualConfirmed;
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects desired signals that do not match the phase', () => {
    const state = validState() as any;
    state.desired = { NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' }; // ALL_RED in NS_GREEN phase, no override
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects a pending command whose signals differ from desired', () => {
    const state = degradedState() as any;
    expect(state.pendingCommand).not.toBeNull();
    state.pendingCommand.signals = { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' };
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects duplicate vehicles within one direction queue', () => {
    const state = validState() as any;
    const item = { vehicleId: 'V-1', vehicleType: 'TRUCK', arrivedAt: 10, sequenceNo: 1 };
    state.queues.NORTH.push(item, { ...item, sequenceNo: 2 });
    state.firstWaitingAt.NORTH = 10;
    state.lastSequence.NORTH = 2;
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects queue sequences that are out of order or above lastSequence', () => {
    const outOfOrder = validState() as any;
    outOfOrder.queues.EAST.push(
      { vehicleId: 'V-1', vehicleType: 'TRUCK', arrivedAt: 10, sequenceNo: 2 },
      { vehicleId: 'V-2', vehicleType: 'TRUCK', arrivedAt: 20, sequenceNo: 1 },
    );
    outOfOrder.firstWaitingAt.EAST = 10;
    outOfOrder.lastSequence.EAST = 2;
    expect(isSafeRecoveredState(outOfOrder)).toBe(false);

    const aboveLast = validState() as any;
    aboveLast.queues.EAST.push({ vehicleId: 'V-1', vehicleType: 'TRUCK', arrivedAt: 10, sequenceNo: 5 });
    aboveLast.firstWaitingAt.EAST = 10;
    aboveLast.lastSequence.EAST = 2; // item claims sequence 5 > last applied 2
    expect(isSafeRecoveredState(aboveLast)).toBe(false);
  });

  it('rejects a firstWaitingAt later than the oldest queued vehicle', () => {
    const state = validState() as any;
    state.queues.SOUTH.push({ vehicleId: 'V-1', vehicleType: 'TRUCK', arrivedAt: 10, sequenceNo: 1 });
    state.firstWaitingAt.SOUTH = 999; // streak cannot start after the oldest arrival
    state.lastSequence.SOUTH = 1;
    expect(isSafeRecoveredState(state)).toBe(false);
  });

  it('rejects a GREEN phase carrying a transition target or deadline', () => {
    const withTarget = validState() as any;
    withTarget.targetAxis = 'EAST_WEST';
    expect(isSafeRecoveredState(withTarget)).toBe(false);

    const withDeadline = validState() as any;
    withDeadline.phaseEndsAt = 123;
    expect(isSafeRecoveredState(withDeadline)).toBe(false);
  });

  it('rejects manual/emergency holds whose axis does not match their direction', () => {
    const manual = validState() as any;
    manual.manual = { axis: 'EAST_WEST', direction: 'NORTH', requestedAt: 10, expiresAt: 20 };
    expect(isSafeRecoveredState(manual)).toBe(false);

    const emergency = validState() as any;
    emergency.emergency = {
      direction: 'EAST',
      axis: 'NORTH_SOUTH',
      vehicleId: 'AMB-1',
      since: 10,
      previousMode: 'AUTOMATIC',
    };
    expect(isSafeRecoveredState(emergency)).toBe(false);
  });

  it('rejects divergence bookkeeping that disagrees with the mode', () => {
    const degradedNoReason = degradedState() as any;
    degradedNoReason.degradedReason = null; // DEGRADED must record why
    expect(isSafeRecoveredState(degradedNoReason)).toBe(false);

    const reasonWithoutMode = validState() as any;
    reasonWithoutMode.degradedReason = 'stale reason in AUTOMATIC';
    expect(isSafeRecoveredState(reasonWithoutMode)).toBe(false);
  });
});
