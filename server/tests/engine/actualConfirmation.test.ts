import { describe, expect, it } from 'vitest';
import { ALL_RED_SIGNALS, JunctionEngine, signalsForPhase } from '../../src/engine/engine';
import { EngineConfig, JunctionState } from '../../src/engine/types';
import { assertStateInvariants } from '../helpers/invariants';

/**
 * Truthful reporting of physical signal state: `actual` may only be
 * treated as the confirmed physical state while `actualConfirmed` is
 * true. An ACK confirms exactly the command it answers; timeouts,
 * NACKs, OFFLINE transitions and restarts preserve the last confirmed
 * values but mark them unconfirmed (stale).
 */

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
  return engine.createInitialState('Confirmation Junction', T0);
}

/** Drive a fresh state to NS_YELLOW with a pending command. */
function toYellowWithPending(engine: JunctionEngine, s: JunctionState): number {
  engine.applyTelemetry(
    s,
    { kind: 'VEHICLE_ARRIVED', vehicleId: 'E1', vehicleType: 'TRUCK', direction: 'EAST', sequenceNo: 1 },
    T0 + 100,
  );
  const t = T0 + CONFIG.minGreenMs;
  engine.tick(s, t);
  expect(s.phase).toBe('NS_YELLOW');
  expect(s.pendingCommand).not.toBeNull();
  return t;
}

/** Drive a fresh state into FAIL_SAFE via two NACKed commands. */
function toFailSafe(engine: JunctionEngine, s: JunctionState): void {
  const t = toYellowWithPending(engine, s);
  engine.applyControllerResponse(s, 'NACK', t + 10); // DEGRADED, ALL_RED command issued
  engine.applyControllerResponse(s, 'NACK', t + 20); // FAIL_SAFE, no command pending
  expect(s.mode).toBe('FAIL_SAFE');
  expect(s.pendingCommand).toBeNull();
}

describe('actual-state confirmation', () => {
  it('a newly created junction starts confirmed (controller assumed in sync at birth)', () => {
    const s = fresh();
    expect(s.actualConfirmed).toBe(true);
    expect(s.actual).toEqual(s.desired);
  });

  it('ACK confirms exactly the pending command signals', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = toYellowWithPending(engine, s);
    const pendingSignals = { ...s.pendingCommand!.signals };
    engine.applyControllerResponse(s, 'ACK', t + 10);
    expect(s.actual).toEqual(pendingSignals);
    expect(s.actualConfirmed).toBe(true);
    expect(s.pendingCommand).toBeNull();
    assertStateInvariants(s, 'ack confirms pending');
  });

  it('a duplicate ACK after confirmation changes nothing', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = toYellowWithPending(engine, s);
    engine.applyControllerResponse(s, 'ACK', t + 10);
    const confirmedActual = { ...s.actual };
    const audits = engine.applyControllerResponse(s, 'ACK', t + 20);
    expect(s.actual).toEqual(confirmedActual);
    expect(s.actualConfirmed).toBe(true);
    expect(audits.some((a) => /no command pending/.test(a.details))).toBe(true);
    assertStateInvariants(s, 'duplicate ack');
  });

  it('a bare ACK in FAIL_SAFE does NOT confirm ALL_RED and does NOT recover the junction', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    toFailSafe(engine, s);
    // desired is ALL_RED (fail-safe target) but the physical state was
    // never confirmed: actual still holds the last confirmed NS_GREEN.
    expect(s.desired).toEqual(ALL_RED_SIGNALS);
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.actualConfirmed).toBe(false);
    // The dangerous case: an ACK arrives with no command outstanding.
    // It must not copy desired into actual or trigger recovery.
    engine.applyControllerResponse(s, 'ACK', T0 + 60_000);
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.actual).not.toEqual(ALL_RED_SIGNALS);
    expect(s.actualConfirmed).toBe(false);
    expect(s.mode).toBe('FAIL_SAFE');
    assertStateInvariants(s, 'bare ack in fail-safe');
  });

  it('NACK preserves the last confirmed actual values and marks them unconfirmed', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = toYellowWithPending(engine, s);
    engine.applyControllerResponse(s, 'NACK', t + 10);
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN')); // values preserved
    expect(s.actualConfirmed).toBe(false); // ...but no longer confirmed
    expect(s.mode).toBe('DEGRADED');
    assertStateInvariants(s, 'nack unconfirms');
  });

  it('an ACK timeout preserves the last confirmed actual values and marks them unconfirmed', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = toYellowWithPending(engine, s);
    engine.tick(s, t + CONFIG.ackTimeoutMs + 1); // deadline passes, no ACK
    expect(s.mode).toBe('DEGRADED');
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.actualConfirmed).toBe(false);
    assertStateInvariants(s, 'timeout unconfirms');
  });

  it('OFFLINE marks actual unconfirmed; ONLINE alone does not re-confirm it', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    engine.applyControllerResponse(s, 'OFFLINE', T0 + 1);
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN')); // values preserved
    expect(s.actualConfirmed).toBe(false);
    engine.applyControllerResponse(s, 'ONLINE', T0 + 2);
    expect(s.controllerOnline).toBe(true);
    expect(s.actualConfirmed).toBe(false); // only an ACK re-confirms
    assertStateInvariants(s, 'offline unconfirms');
  });

  it('restart recovery marks actual unconfirmed until the re-issued command is ACKed', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    const t = toYellowWithPending(engine, s);
    engine.applyControllerResponse(s, 'ACK', t + 10); // NS_YELLOW confirmed
    expect(s.actualConfirmed).toBe(true);
    engine.recoverAfterRestart(s, t + 1_000);
    // Physical state during the outage is unknown: values are the last
    // confirmed ones, flagged unconfirmed, with a fresh command pending.
    expect(s.actualConfirmed).toBe(false);
    expect(s.pendingCommand).not.toBeNull();
    engine.applyControllerResponse(s, 'ACK', t + 1_100);
    expect(s.actualConfirmed).toBe(true);
    expect(s.actual).toEqual(ALL_RED_SIGNALS); // recovery re-issued ALL_RED (clearance restart)
    assertStateInvariants(s, 'recovery reconfirms');
  });

  it('FAIL_SAFE recovery still works through the commanded path: RETURN_TO_AUTOMATIC + ACK of the re-issued command', () => {
    const engine = new JunctionEngine(CONFIG);
    const s = fresh(engine);
    toFailSafe(engine, s);
    const { result } = engine.applyCommand(s, { type: 'RETURN_TO_AUTOMATIC' }, T0 + 70_000);
    expect(result.accepted).toBe(true);
    expect(s.pendingCommand).not.toBeNull(); // fail-safe command re-issued
    expect(s.actualConfirmed).toBe(false); // still unconfirmed until ACK
    engine.applyControllerResponse(s, 'ACK', T0 + 70_100);
    expect(s.actual).toEqual(ALL_RED_SIGNALS);
    expect(s.actualConfirmed).toBe(true);
    expect(s.mode).toBe('AUTOMATIC'); // recovered only now
    assertStateInvariants(s, 'fail-safe commanded recovery');
  });
});
