import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const m = await import('../helpers/fakePrisma');
  return { prisma: m.fakePrisma.prisma };
});

import { fakePrisma } from '../helpers/fakePrisma';
import { JunctionRuntime } from '../../src/services/junctionRuntime';
import { JunctionState } from '../../src/engine/types';
import { assertStateInvariants } from '../helpers/invariants';

/**
 * Phase 4 of the safety audit: crash recovery. A "crash" is simulated by
 * stopping the old runtime (its timers die with the process, exactly as
 * in a real kill) and initialising a brand-new runtime from the same
 * persisted database. Only the simulated controller exists here — no
 * claim is made about physical PLC recovery.
 */

const T0 = 1_700_000_000_000;

let rtA: JunctionRuntime;
let junctionId: number;

function arrival(eventId: string, vehicleId: string, direction: 'NORTH' | 'EAST' | 'WEST', seq: number, type: 'TRUCK' | 'EMERGENCY' = 'TRUCK') {
  return {
    eventId,
    vehicleId,
    vehicleType: type,
    direction,
    kind: 'VEHICLE_ARRIVED' as const,
    sequenceNo: seq,
    eventTimestamp: new Date(),
  };
}

/** Simulate process death + restart; returns the new runtime. */
async function restart(atTime: number): Promise<JunctionRuntime> {
  rtA.stopLoop(); // process death: all timers die
  vi.setSystemTime(atTime);
  const rtB = new JunctionRuntime();
  await rtB.init();
  return rtB;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  fakePrisma.reset();
  rtA = new JunctionRuntime();
  const junction = await rtA.createJunction('Recovery Junction');
  junctionId = junction.id;
});

afterEach(() => {
  rtA.stopLoop();
  vi.useRealTimers();
});

describe('crash recovery', () => {
  it('crash during GREEN: queues and mode survive; a fresh command re-confirms state', async () => {
    await rtA.applyTelemetry(junctionId, arrival('r1', 'V1', 'NORTH', 1));
    await rtA.applyTelemetry(junctionId, arrival('r2', 'V2', 'EAST', 1));
    const rtB = await restart(T0 + 60_000);
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.phase).toBe('NS_GREEN');
    expect(s.queues.NORTH).toHaveLength(1);
    expect(s.queues.EAST).toHaveLength(1);
    expect(s.pendingCommand).not.toBeNull(); // re-issued for re-confirmation
    expect(fakePrisma.db.audits.some((a) => a.eventType === 'SYSTEM_RESTART')).toBe(true);
    assertStateInvariants(s, 'recovery green');
    rtB.stopLoop();
  });

  it('crash during YELLOW with an unACKed command: clearance restarts at ALL_RED, command discarded and re-issued', async () => {
    vi.setSystemTime(T0 + 8_000);
    await rtA.applyTelemetry(junctionId, arrival('r3', 'V3', 'EAST', 1));
    await rtA.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
    const before = await rtA.getState(junctionId);
    expect(before.phase).toBe('NS_YELLOW');
    const oldCommandId = before.pendingCommand!.id;

    const rtB = await restart(T0 + 9_000);
    const s = await rtB.getState(junctionId);
    expect(s.phase).toBe('ALL_RED'); // never resumes mid-yellow
    expect(s.phaseEndsAt).toBe(T0 + 9_000 + 3_000); // full clearance restarted
    expect(s.pendingCommand).not.toBeNull();
    expect(s.pendingCommand!.id).toBeGreaterThan(oldCommandId); // fresh command
    const types = fakePrisma.db.audits.map((a) => a.eventType);
    expect(types).toContain('RECOVERY_PHASE_RESET');
    expect(types).toContain('RECOVERY_COMMAND_DISCARDED');
    assertStateInvariants(s, 'recovery yellow');
    rtB.stopLoop();
  });

  it('crash during an emergency: the emergency hold survives recovery', async () => {
    await rtA.applyTelemetry(junctionId, arrival('r4', 'AMB-1', 'EAST', 1, 'EMERGENCY'));
    expect((await rtA.getState(junctionId)).mode).toBe('EMERGENCY');
    const rtB = await restart(T0 + 5_000);
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('EMERGENCY');
    expect(s.emergency?.vehicleId).toBe('AMB-1');
    assertStateInvariants(s, 'recovery emergency');
    rtB.stopLoop();
  });

  it('crash during a manual override: the hold survives recovery', async () => {
    vi.setSystemTime(T0 + 8_000);
    await rtA.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
    const rtB = await restart(T0 + 9_000);
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('MANUAL');
    expect(s.manual?.axis).toBe('EAST_WEST');
    rtB.stopLoop();
  });

  it('crash in FAIL_SAFE: the latch persists across recovery', async () => {
    vi.setSystemTime(T0 + 8_000);
    await rtA.applyTelemetry(junctionId, arrival('r5', 'V5', 'EAST', 1));
    await rtA.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
    await rtA.simulateController(junctionId, 'NACK');
    await rtA.simulateController(junctionId, 'NACK');
    expect((await rtA.getState(junctionId)).mode).toBe('FAIL_SAFE');
    const rtB = await restart(T0 + 9_000);
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('FAIL_SAFE');
    expect(s.desired).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    assertStateInvariants(s, 'recovery fail-safe');
    rtB.stopLoop();
  });

  it('corrupt persisted state (queues missing): recovery falls back to FAIL_SAFE and audits the decision', async () => {
    const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
    row.state = { name: 'Recovery Junction', mode: 'AUTOMATIC', phase: 'NS_GREEN' }; // incomplete snapshot
    const rtB = await restart(T0 + 1_000);
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('FAIL_SAFE');
    expect(s.desired).toEqual({ NORTH: 'RED', SOUTH: 'RED', EAST: 'RED', WEST: 'RED' });
    expect(fakePrisma.db.audits.some((a) => a.eventType === 'RECOVERY_STATE_INVALID')).toBe(true);
    assertStateInvariants(s, 'recovery invalid state');
    rtB.stopLoop();
  });

  it('unsafe persisted state (conflicting greens): recovery refuses to resume it', async () => {
    const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
    const corrupt = structuredClone(row.state) as JunctionState;
    corrupt.desired = { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'GREEN' };
    row.state = corrupt;
    const rtB = await restart(T0 + 1_000);
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('FAIL_SAFE');
    assertStateInvariants(s, 'recovery conflicting greens');
    rtB.stopLoop();
  });

  it('recovery is idempotent: a second restart reaches the same safe state', async () => {
    await rtA.applyTelemetry(junctionId, arrival('r6', 'V6', 'NORTH', 1));
    const rtB = await restart(T0 + 10_000);
    const first = structuredClone(await rtB.getState(junctionId));
    rtA = rtB; // hand over so restart() kills B's timers next
    const rtC = await restart(T0 + 20_000);
    const second = await rtC.getState(junctionId);
    expect(second.mode).toBe(first.mode);
    expect(second.phase).toBe(first.phase);
    expect(second.queues.NORTH).toHaveLength(1);
    assertStateInvariants(second, 'recovery idempotent');
    rtC.stopLoop();
  });
});
