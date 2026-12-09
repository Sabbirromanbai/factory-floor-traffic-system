import { describe, expect, it } from 'vitest';
import { JunctionEngine, signalsForPhase } from '../../src/engine/engine';
import {
  EngineConfig,
  JunctionState,
  TelemetryInput,
} from '../../src/engine/types';
import { assertStateInvariants, totalQueued } from '../helpers/invariants';

const CONFIG: EngineConfig = {
  yellowMs: 5_000,
  allRedMs: 2_000,
  minGreenMs: 8_000,
  maxGreenMs: 30_000,
  ackTimeoutMs: 3_000,
  manualTimeoutMs: 60_000,
  emergencyTimeoutMs: 45_000,
  starvationThresholdS: 30,
};

const T0 = 1_000_000;

function fresh(engine = new JunctionEngine(CONFIG)): JunctionState {
  return engine.createInitialState('Test Junction', T0);
}

/** ACK whatever command is pending, as a healthy controller would. */
function ack(engine: JunctionEngine, state: JunctionState, now: number): void {
  if (state.pendingCommand) {
    engine.applyControllerResponse(state, 'ACK', now);
  }
}

function arrive(
  engine: JunctionEngine,
  state: JunctionState,
  vehicleId: string,
  vehicleType: TelemetryInput['vehicleType'],
  direction: TelemetryInput['direction'],
  sequenceNo: number,
  now: number,
) {
  return engine.applyTelemetry(
    state,
    { kind: 'VEHICLE_ARRIVED', vehicleId, vehicleType, direction, sequenceNo },
    now,
  );
}

function cleared(
  engine: JunctionEngine,
  state: JunctionState,
  vehicleId: string,
  direction: TelemetryInput['direction'],
  sequenceNo: number,
  now: number,
) {
  return engine.applyTelemetry(
    state,
    { kind: 'VEHICLE_CLEARED', vehicleId, vehicleType: 'TRUCK', direction, sequenceNo },
    now,
  );
}

/** Drive a full legal axis switch NS -> EW starting at `now` (traffic on EW). */
function switchToEW(engine: JunctionEngine, state: JunctionState, now: number): number {
  engine.tick(state, now); // scheduler decision -> NS_YELLOW + command
  expect(state.phase).toBe('NS_YELLOW');
  ack(engine, state, now);
  const yellowEnd = state.phaseEndsAt!;
  engine.tick(state, yellowEnd); // -> ALL_RED + command
  expect(state.phase).toBe('ALL_RED');
  ack(engine, state, yellowEnd);
  const redEnd = state.phaseEndsAt!;
  engine.tick(state, redEnd); // -> EW_GREEN + command
  expect(state.phase).toBe('EW_GREEN');
  ack(engine, state, redEnd);
  return redEnd;
}

describe('initial state', () => {
  it('starts NS green, in sync, AUTOMATIC, with empty queues', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.phase).toBe('NS_GREEN');
    expect(s.desired).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.actual).toEqual(s.desired);
    expect(s.pendingCommand).toBeNull();
    expect(totalQueued(s)).toBe(0);
    assertStateInvariants(s, 'initial');
  });
});

describe('signal safety & mandatory clearance', () => {
  it('moves green between axes only via YELLOW (5s) then ALL_RED (2s)', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs; // min green satisfied
    engine.tick(s, t);
    expect(s.phase).toBe('NS_YELLOW');
    expect(s.desired).toEqual(signalsForPhase('NS_YELLOW'));
    expect(s.phaseEndsAt).toBe(t + 5_000);
    ack(engine, s, t);
    // 1ms before the yellow deadline: no advance.
    engine.tick(s, t + 4_999);
    expect(s.phase).toBe('NS_YELLOW');
    // Exactly at the deadline: advance to ALL_RED for the full 2s.
    engine.tick(s, t + 5_000);
    expect(s.phase).toBe('ALL_RED');
    expect(s.phaseEndsAt).toBe(t + 5_000 + 2_000);
    ack(engine, s, t + 5_000);
    engine.tick(s, t + 5_000 + 1_999);
    expect(s.phase).toBe('ALL_RED');
    engine.tick(s, t + 5_000 + 2_000);
    expect(s.phase).toBe('EW_GREEN');
    expect(s.currentGreenAxis).toBe('EAST_WEST');
    assertStateInvariants(s, 'after switch');
  });

  it('a stalled tick loop can never skip a clearance phase', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t); // -> NS_YELLOW
    ack(engine, s, t);
    // Event loop stalls for 60s: both deadlines pass. One tick may only
    // advance ONE phase step, and ALL_RED restarts for its full duration.
    const late = t + 60_000;
    engine.tick(s, late);
    expect(s.phase).toBe('ALL_RED');
    expect(s.phaseEndsAt).toBe(late + 2_000);
    ack(engine, s, late);
    engine.tick(s, late + 1_999);
    expect(s.phase).toBe('ALL_RED');
    engine.tick(s, late + 2_000);
    expect(s.phase).toBe('EW_GREEN');
    assertStateInvariants(s, 'after stalled tick');
  });

  it('phases do not advance while a command is unACKed (ACK gating)', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t); // NS_YELLOW, command pending, never ACKed
    expect(s.pendingCommand).not.toBeNull();
    engine.tick(s, t + 2_999); // before ACK deadline: still yellow, no advance
    expect(s.phase).toBe('NS_YELLOW');
    assertStateInvariants(s, 'ack gating');
  });

  it('an unACKed command past its deadline degrades the junction instead of advancing', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t); // NS_YELLOW + pending command
    engine.tick(s, t + CONFIG.ackTimeoutMs + 1); // deadline passed, no ACK
    expect(s.mode).toBe('DEGRADED');
    expect(s.desiredOverrideAllRed).toBe(true);
    expect(s.desired).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    assertStateInvariants(s, 'degraded');
  });
});

describe('desired vs actual (controller responses)', () => {
  it('ACK applies exactly the pending command signals to actual', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t); // desired YELLOW, actual still NS GREEN
    expect(s.desired).toEqual(signalsForPhase('NS_YELLOW'));
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    const pendingSignals = { ...s.pendingCommand!.signals };
    engine.applyControllerResponse(s, 'ACK', t + 10);
    expect(s.actual).toEqual(pendingSignals);
    expect(s.pendingCommand).toBeNull();
    assertStateInvariants(s, 'after ack');
  });

  it('NACK never updates actual signals and degrades the junction', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    const actualBefore = { ...s.actual };
    engine.applyControllerResponse(s, 'NACK', t + 10);
    expect(s.actual).toEqual(actualBefore);
    expect(s.mode).toBe('DEGRADED');
    assertStateInvariants(s, 'after nack');
  });

  it('a second consecutive divergence escalates DEGRADED -> FAIL_SAFE', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    engine.applyControllerResponse(s, 'NACK', t + 10); // divergence #1 -> DEGRADED, ALL_RED command issued
    expect(s.mode).toBe('DEGRADED');
    expect(s.pendingCommand).not.toBeNull();
    engine.applyControllerResponse(s, 'NACK', t + 20); // divergence #2
    expect(s.mode).toBe('FAIL_SAFE');
    expect(s.pendingCommand).toBeNull(); // no further commands issued in FAIL_SAFE
    assertStateInvariants(s, 'fail safe');
  });

  it('ACK of the ALL_RED command recovers DEGRADED back to the previous mode', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    engine.applyControllerResponse(s, 'NACK', t + 10);
    expect(s.mode).toBe('DEGRADED');
    engine.applyControllerResponse(s, 'ACK', t + 20); // confirms ALL_RED
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.divergenceCount).toBe(0);
    expect(s.actual).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    assertStateInvariants(s, 'recovered');
  });

  it('OFFLINE/ONLINE only toggle controllerOnline in the engine', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    engine.applyControllerResponse(s, 'OFFLINE', T0 + 1);
    expect(s.controllerOnline).toBe(false);
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    engine.applyControllerResponse(s, 'ONLINE', T0 + 2);
    expect(s.controllerOnline).toBe(true);
    assertStateInvariants(s, 'offline/online');
  });
});

describe('telemetry integrity', () => {
  it('applies arrivals and clearances consistently', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    expect(arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 1, T0 + 1).outcome).toBe('APPLIED');
    expect(arrive(engine, s, 'V2', 'FORKLIFT', 'NORTH', 2, T0 + 2).outcome).toBe('APPLIED');
    expect(s.queues.NORTH).toHaveLength(2);
    expect(cleared(engine, s, 'V1', 'NORTH', 3, T0 + 3).outcome).toBe('APPLIED');
    expect(s.queues.NORTH).toHaveLength(1);
    assertStateInvariants(s, 'telemetry basic');
  });

  it('rejects stale / out-of-order sequence numbers without mutating queues', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 5, T0 + 1);
    const stale = arrive(engine, s, 'V2', 'TRUCK', 'NORTH', 5, T0 + 2);
    expect(stale.outcome).toBe('STALE_SEQUENCE');
    expect(s.queues.NORTH).toHaveLength(1);
    const older = arrive(engine, s, 'V3', 'TRUCK', 'NORTH', 3, T0 + 3);
    expect(older.outcome).toBe('STALE_SEQUENCE');
    expect(s.queues.NORTH).toHaveLength(1);
    // Sequence tracking is per-direction: EAST is unaffected.
    expect(arrive(engine, s, 'V4', 'TRUCK', 'EAST', 1, T0 + 4).outcome).toBe('APPLIED');
    assertStateInvariants(s, 'stale sequence');
  });

  it('applies a late VEHICLE_CLEARED for a queued vehicle even when older than the direction last sequence', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 1, T0 + 1);
    arrive(engine, s, 'V2', 'TRUCK', 'NORTH', 5, T0 + 2);
    expect(s.lastSequence.NORTH).toBe(5);
    // Clear for V1 carries sequence 3: stale against the direction's last
    // applied sequence (5), but newer than V1's own arrival sequence (1),
    // so it is a genuine late clear and must apply — otherwise V1 would
    // stay queued forever as a phantom vehicle.
    expect(cleared(engine, s, 'V1', 'NORTH', 3, T0 + 3).outcome).toBe('APPLIED');
    expect(s.queues.NORTH).toHaveLength(1);
    expect(s.queues.NORTH[0].vehicleId).toBe('V2');
    // The late clear must not rewind the direction's ordering guarantee.
    expect(s.lastSequence.NORTH).toBe(5);
    assertStateInvariants(s, 'late clear applied');
  });

  it('rejects a VEHICLE_CLEARED whose sequence is not newer than the vehicle arrival sequence', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 4, T0 + 1);
    arrive(engine, s, 'V2', 'TRUCK', 'NORTH', 6, T0 + 2);
    // Sequence 3 is older than V1's arrival sequence (4): not a genuine
    // late clear, so the normal stale rule still rejects it.
    expect(cleared(engine, s, 'V1', 'NORTH', 3, T0 + 3).outcome).toBe('STALE_SEQUENCE');
    // A clear carrying exactly the arrival sequence is also not newer.
    expect(cleared(engine, s, 'V1', 'NORTH', 4, T0 + 4).outcome).toBe('STALE_SEQUENCE');
    expect(s.queues.NORTH).toHaveLength(2);
    assertStateInvariants(s, 'clear older than arrival rejected');
  });

  it('applies a duplicate VEHICLE_CLEARED only once', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 1, T0 + 1);
    expect(cleared(engine, s, 'V1', 'NORTH', 2, T0 + 2).outcome).toBe('APPLIED');
    expect(s.queues.NORTH).toHaveLength(0);
    // Exact redelivery of the same clear (same sequence): stale, no-op.
    expect(cleared(engine, s, 'V1', 'NORTH', 2, T0 + 3).outcome).toBe('STALE_SEQUENCE');
    // A second clear with a newer sequence: vehicle already gone, no-op.
    expect(cleared(engine, s, 'V1', 'NORTH', 3, T0 + 4).outcome).toBe('NOT_QUEUED');
    expect(s.queues.NORTH).toHaveLength(0);
    assertStateInvariants(s, 'duplicate clear applied once');
  });

  it('a vehicle cannot arrive twice or be cleared twice; queues never go negative', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 1, T0 + 1);
    expect(arrive(engine, s, 'V1', 'TRUCK', 'NORTH', 2, T0 + 2).outcome).toBe('ALREADY_QUEUED');
    expect(s.queues.NORTH).toHaveLength(1);
    expect(cleared(engine, s, 'V1', 'NORTH', 3, T0 + 3).outcome).toBe('APPLIED');
    expect(cleared(engine, s, 'V1', 'NORTH', 4, T0 + 4).outcome).toBe('NOT_QUEUED');
    expect(s.queues.NORTH).toHaveLength(0);
    expect(cleared(engine, s, 'GHOST', 'SOUTH', 1, T0 + 5).outcome).toBe('NOT_QUEUED');
    expect(s.queues.SOUTH).toHaveLength(0);
    assertStateInvariants(s, 'queue floor');
  });
});

describe('scheduling', () => {
  it('scores an axis with the documented formula', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'T1', 'TRUCK', 'EAST', 1, T0); // arrived at T0
    // At T0+10s: 3*1 + 10 (TRUCK) + 10 (wait) + 0 starvation = 23
    expect(engine.scoreAxis(s, 'EAST_WEST', T0 + 10_000)).toBe(23);
    // At T0+40s: 3 + 10 + 40 + 3*(40-30) = 83
    expect(engine.scoreAxis(s, 'EAST_WEST', T0 + 40_000)).toBe(83);
    expect(engine.scoreAxis(s, 'NORTH_SOUTH', T0 + 40_000)).toBe(0);
  });

  it('does not switch on a tie (deterministic hysteresis)', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'N1', 'TRUCK', 'NORTH', 1, T0 + 100);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    expect(s.phase).toBe('NS_GREEN'); // equal scores: incumbent keeps green
  });

  it('switches when the incumbent queue is empty and the challenger waits', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'EMPLOYEE_VEHICLE', 'WEST', 1, T0 + 100);
    switchToEW(engine, s, T0 + CONFIG.minGreenMs);
    expect(s.currentGreenAxis).toBe('EAST_WEST');
    assertStateInvariants(s, 'empty incumbent switch');
  });

  it('starvation protection: a long-waiting low-priority axis eventually wins', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    // NS keeps a steady small queue; EW has one employee vehicle waiting.
    arrive(engine, s, 'N1', 'TRUCK', 'NORTH', 1, T0 + 100);
    arrive(engine, s, 'E1', 'EMPLOYEE_VEHICLE', 'EAST', 1, T0 + 100);
    // At min-green the EW score (3+3+~8=14) cannot beat NS (3+10+~8=21)+5.
    engine.tick(s, T0 + CONFIG.minGreenMs);
    expect(s.phase).toBe('NS_GREEN');
    // Much later the EW wait + starvation bonus dominates -> switch happens
    // (also forced by MAX_GREEN). Either way EW must get green.
    const end = switchToEW(engine, s, T0 + CONFIG.maxGreenMs + 1);
    expect(s.currentGreenAxis).toBe('EAST_WEST');
    expect(end).toBeGreaterThan(T0);
    assertStateInvariants(s, 'starvation');
  });

  it('MAX_GREEN forces a switch when the other axis is waiting', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'N1', 'TRUCK', 'NORTH', 1, T0 + 100);
    arrive(engine, s, 'N2', 'TRUCK', 'NORTH', 2, T0 + 100);
    arrive(engine, s, 'N3', 'TRUCK', 'NORTH', 3, T0 + 100);
    arrive(engine, s, 'E1', 'EMPLOYEE_VEHICLE', 'EAST', 1, T0 + 100);
    // NS score stays higher; only MAX_GREEN can force the switch.
    engine.tick(s, T0 + CONFIG.maxGreenMs + 1);
    expect(s.phase).toBe('NS_YELLOW');
    expect(s.targetAxis).toBe('EAST_WEST');
  });
});

describe('emergency preemption', () => {
  it('preempts via the mandatory clearance sequence, never directly', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    // NS green for only 1s (below MIN_GREEN): emergency ignores min-green
    // but must still go through YELLOW -> ALL_RED.
    arrive(engine, s, 'AMB-1', 'EMERGENCY', 'EAST', 1, T0 + 1_000);
    expect(s.mode).toBe('EMERGENCY');
    expect(s.phase).toBe('NS_YELLOW');
    ack(engine, s, T0 + 1_000);
    engine.tick(s, T0 + 1_000 + 5_000);
    expect(s.phase).toBe('ALL_RED');
    ack(engine, s, T0 + 6_000);
    engine.tick(s, T0 + 6_000 + 2_000);
    expect(s.phase).toBe('EW_GREEN');
    assertStateInvariants(s, 'emergency preemption');
  });

  it('emergency arriving during YELLOW retargets the running clearance', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t); // NS_YELLOW toward EW
    ack(engine, s, t);
    // Emergency on NORTH (the axis currently in yellow): the clearance must
    // complete and come back — it can never shortcut to green.
    arrive(engine, s, 'AMB-9', 'EMERGENCY', 'NORTH', 1, t + 100);
    expect(s.mode).toBe('EMERGENCY');
    engine.tick(s, t + 5_000);
    expect(s.phase).toBe('ALL_RED');
    ack(engine, s, t + 5_000);
    // ALL_RED completes: EW goes green first (the original target), and in
    // the same tick the emergency immediately starts the safe transition
    // back — so the observable phase is EW_YELLOW, with EW_GREEN audited.
    const audits = engine.tick(s, t + 7_000);
    expect(
      audits.some(
        (a) => a.eventType === 'PHASE_CHANGED' && a.metadata?.to === 'EW_GREEN',
      ),
    ).toBe(true);
    expect(s.phase).toBe('EW_YELLOW');
    ack(engine, s, t + 7_000);
    assertStateInvariants(s, 'emergency during yellow');
  });

  it('clearing the emergency vehicle restores the previous mode', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'AMB-1', 'EMERGENCY', 'EAST', 1, T0 + 100);
    expect(s.mode).toBe('EMERGENCY');
    cleared(engine, s, 'AMB-1', 'EAST', 2, T0 + 200);
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.emergency).toBeNull();
    assertStateInvariants(s, 'emergency cleared');
  });

  it('emergency times out if the vehicle never clears', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'AMB-1', 'EMERGENCY', 'EAST', 1, T0 + 100);
    expect(s.mode).toBe('EMERGENCY');
    // Drive the preemption to completion first.
    ack(engine, s, T0 + 100);
    engine.tick(s, T0 + 100 + 5_000);
    ack(engine, s, T0 + 5_100);
    engine.tick(s, T0 + 5_100 + 2_000);
    ack(engine, s, T0 + 7_100);
    expect(s.phase).toBe('EW_GREEN');
    engine.tick(s, T0 + 100 + CONFIG.emergencyTimeoutMs + 1);
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.emergency).toBeNull();
  });

  it('a second emergency replaces the hold; clearing the first does not end it', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'AMB-1', 'EMERGENCY', 'EAST', 1, T0 + 100);
    arrive(engine, s, 'AMB-2', 'EMERGENCY', 'WEST', 2, T0 + 200);
    expect(s.emergency?.vehicleId).toBe('AMB-2');
    cleared(engine, s, 'AMB-1', 'EAST', 3, T0 + 300);
    expect(s.mode).toBe('EMERGENCY');
    expect(s.emergency?.vehicleId).toBe('AMB-2');
    cleared(engine, s, 'AMB-2', 'WEST', 4, T0 + 400);
    expect(s.mode).toBe('AUTOMATIC');
    assertStateInvariants(s, 'two emergencies');
  });

  it('emergency preemption is blocked in FAIL_SAFE but the vehicle still queues', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    engine.applyControllerResponse(s, 'NACK', t + 10);
    engine.applyControllerResponse(s, 'NACK', t + 20);
    expect(s.mode).toBe('FAIL_SAFE');
    const audits = arrive(engine, s, 'AMB-1', 'EMERGENCY', 'WEST', 2, t + 30).audits;
    expect(audits.some((a) => a.eventType === 'EMERGENCY_BLOCKED')).toBe(true);
    expect(s.mode).toBe('FAIL_SAFE');
    expect(s.queues.WEST).toHaveLength(1);
    assertStateInvariants(s, 'emergency blocked');
  });
});

describe('manual override', () => {
  it('manual request holds the requested axis and expires back to AUTOMATIC', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = T0 + CONFIG.minGreenMs;
    const { result } = engine.applyCommand(s, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' }, t);
    expect(result.accepted).toBe(true);
    expect(s.mode).toBe('MANUAL');
    expect(s.manual?.axis).toBe('EAST_WEST');
    // Drive the switch.
    expect(s.phase).toBe('NS_YELLOW');
    ack(engine, s, t);
    engine.tick(s, t + 5_000);
    ack(engine, s, t + 5_000);
    engine.tick(s, t + 7_000);
    ack(engine, s, t + 7_000);
    expect(s.phase).toBe('EW_GREEN');
    // Expiry.
    engine.tick(s, t + CONFIG.manualTimeoutMs + 1);
    expect(s.manual).toBeNull();
    expect(s.mode).toBe('AUTOMATIC');
    assertStateInvariants(s, 'manual expiry');
  });

  it('manual request before MIN_GREEN is deferred, not forced', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const { result } = engine.applyCommand(
      s,
      { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' },
      T0 + 1_000, // green is only 1s old
    );
    expect(result.accepted).toBe(true);
    expect(s.phase).toBe('NS_GREEN'); // no immediate transition
    engine.tick(s, T0 + CONFIG.minGreenMs);
    expect(s.phase).toBe('NS_YELLOW'); // transition starts once min-green elapsed
  });

  it('latest manual request wins (arbitration)', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = T0 + CONFIG.minGreenMs;
    engine.applyCommand(s, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' }, t);
    engine.applyCommand(s, { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' }, t + 100);
    expect(s.manual?.axis).toBe('NORTH_SOUTH');
    expect(s.manual?.requestedAt).toBe(t + 100);
  });

  it('RETURN_TO_AUTOMATIC clears manual and emergency holds', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = T0 + CONFIG.minGreenMs;
    engine.applyCommand(s, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' }, t);
    const { result } = engine.applyCommand(s, { type: 'RETURN_TO_AUTOMATIC' }, t + 100);
    expect(result.accepted).toBe(true);
    expect(s.manual).toBeNull();
    expect(s.mode).toBe('AUTOMATIC');
  });

  it('manual commands are rejected in FAIL_SAFE', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    engine.applyControllerResponse(s, 'NACK', t + 10);
    engine.applyControllerResponse(s, 'NACK', t + 20);
    expect(s.mode).toBe('FAIL_SAFE');
    const { result } = engine.applyCommand(
      s,
      { type: 'MANUAL_GREEN_REQUEST', direction: 'NORTH' },
      t + 30,
    );
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('FAIL_SAFE');
  });

  it('emergency preempts MANUAL and MANUAL resumes afterwards', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = T0 + CONFIG.minGreenMs;
    engine.applyCommand(s, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' }, t);
    expect(s.mode).toBe('MANUAL');
    arrive(engine, s, 'AMB-1', 'EMERGENCY', 'NORTH', 1, t + 100);
    expect(s.mode).toBe('EMERGENCY');
    cleared(engine, s, 'AMB-1', 'NORTH', 2, t + 200);
    expect(s.mode).toBe('MANUAL'); // manual hold still unexpired
    assertStateInvariants(s, 'emergency over manual');
  });
});

describe('restart recovery (engine level)', () => {
  it('mid-YELLOW recovery restarts clearance at ALL_RED and re-issues a command', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t); // NS_YELLOW with pending command
    expect(s.phase).toBe('NS_YELLOW');
    const audits = engine.recoverAfterRestart(s, t + 1_000);
    expect(s.phase).toBe('ALL_RED');
    expect(s.phaseEndsAt).toBe(t + 1_000 + CONFIG.allRedMs);
    expect(s.pendingCommand).not.toBeNull();
    expect(audits.some((a) => a.eventType === 'SYSTEM_RESTART')).toBe(true);
    expect(audits.some((a) => a.eventType === 'RECOVERY_PHASE_RESET')).toBe(true);
    expect(audits.some((a) => a.eventType === 'RECOVERY_COMMAND_DISCARDED')).toBe(true);
    // Queues survive.
    expect(s.queues.EAST).toHaveLength(1);
    assertStateInvariants(s, 'recovery mid-yellow');
  });

  it('FAIL_SAFE persists across recovery', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    arrive(engine, s, 'E1', 'TRUCK', 'EAST', 1, T0 + 100);
    const t = T0 + CONFIG.minGreenMs;
    engine.tick(s, t);
    engine.applyControllerResponse(s, 'NACK', t + 10);
    engine.applyControllerResponse(s, 'NACK', t + 20);
    expect(s.mode).toBe('FAIL_SAFE');
    engine.recoverAfterRestart(s, t + 1_000);
    expect(s.mode).toBe('FAIL_SAFE');
    expect(s.desired).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    assertStateInvariants(s, 'recovery fail-safe');
  });
});
