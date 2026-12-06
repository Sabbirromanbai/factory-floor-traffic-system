import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const m = await import('../helpers/fakePrisma');
  return { prisma: m.fakePrisma.prisma };
});

import { fakePrisma } from '../helpers/fakePrisma';
import { JunctionRuntime } from '../../src/services/junctionRuntime';
import { JunctionState } from '../../src/engine/types';
import { signalsForPhase } from '../../src/engine/engine';
import { assertStateInvariants } from '../helpers/invariants';

/**
 * Phase 3 of the safety audit: a failed database transaction must never
 * leave the in-memory runtime state ahead of the committed database
 * state. Failures are injected into the fake Prisma transaction at exact
 * operation indexes; after each failure the runtime state must equal the
 * last committed state, and a retry must not duplicate effects.
 */

const T0 = 1_700_000_000_000;

let rt: JunctionRuntime;
let junctionId: number;

async function state(): Promise<JunctionState> {
  return rt.getState(junctionId);
}

function dbState(): JunctionState {
  const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
  return row.state as JunctionState;
}

function arrival(eventId: string, seq: number) {
  return {
    eventId,
    vehicleId: `V-${eventId}`,
    vehicleType: 'TRUCK' as const,
    direction: 'EAST' as const,
    kind: 'VEHICLE_ARRIVED' as const,
    sequenceNo: seq,
    eventTimestamp: new Date(),
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fakePrisma.reset();
  rt = new JunctionRuntime();
  const junction = await rt.createJunction('Persistence Junction');
  junctionId = junction.id;
});

afterEach(() => {
  rt.stopLoop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('database failure rollback', () => {
  it('telemetry persistence failure: queue mutation is rolled back and the event can be retried exactly once', async () => {
    fakePrisma.failNextTransaction = true;
    await expect(rt.applyTelemetry(junctionId, arrival('e1', 1))).rejects.toThrow(
      'Injected transaction failure',
    );
    // Memory must match the last committed state: no vehicle queued.
    expect((await state()).queues.EAST).toHaveLength(0);
    expect(dbState().queues.EAST).toHaveLength(0);
    expect(fakePrisma.db.telemetry).toHaveLength(0);
    // Retry of the same eventId applies cleanly, exactly once.
    const retry = await rt.applyTelemetry(junctionId, arrival('e1', 1));
    expect(retry.outcome).toBe('APPLIED');
    expect((await state()).queues.EAST).toHaveLength(1);
    expect(fakePrisma.db.telemetry).toHaveLength(1);
    assertStateInvariants(await state(), 'telemetry rollback');
  });

  it('failure at the audit-write op rolls back state, audit and telemetry together', async () => {
    // persist() ops: [0]=junction update, [1]=audit createMany, [2]=telemetry create
    fakePrisma.failTransactionAt = 1;
    await expect(rt.applyTelemetry(junctionId, arrival('e2', 1))).rejects.toThrow();
    expect((await state()).queues.EAST).toHaveLength(0);
    expect(dbState().queues.EAST).toHaveLength(0);
    expect(fakePrisma.db.telemetry).toHaveLength(0);
    // Only the JUNCTION_CREATED audit from setup exists.
    expect(fakePrisma.db.audits.every((a) => a.eventType === 'JUNCTION_CREATED')).toBe(true);
  });

  it('failure at the telemetry-insert op leaves no partial commit', async () => {
    fakePrisma.failTransactionAt = 2;
    await expect(rt.applyTelemetry(junctionId, arrival('e3', 1))).rejects.toThrow();
    expect((await state()).queues.EAST).toHaveLength(0);
    expect(dbState().queues.EAST).toHaveLength(0);
    expect(fakePrisma.db.telemetry).toHaveLength(0);
  });

  it('manual command persistence failure: mode and hold are rolled back', async () => {
    vi.setSystemTime(T0 + 8_000);
    fakePrisma.failNextTransaction = true;
    await expect(
      rt.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' }),
    ).rejects.toThrow('Injected transaction failure');
    const s = await state();
    expect(s.mode).toBe('AUTOMATIC');
    expect(s.manual).toBeNull();
    expect(s.pendingCommand).toBeNull();
    expect(dbState().mode).toBe('AUTOMATIC');
    // The next valid operation behaves correctly.
    const ok = await rt.applyCommand(junctionId, {
      type: 'MANUAL_GREEN_REQUEST',
      direction: 'EAST',
    });
    expect(ok.result.accepted).toBe(true);
    expect((await state()).mode).toBe('MANUAL');
  });

  it('controller OFFLINE persistence failure: controllerOnline is rolled back', async () => {
    fakePrisma.failNextTransaction = true;
    await expect(rt.simulateController(junctionId, 'OFFLINE')).rejects.toThrow();
    expect((await state()).controllerOnline).toBe(true);
    const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
    expect(row.controllerStatus).toBe('ONLINE');
  });

  it('ACK persistence failure: actual signals stay at the last committed state, then recover on the next ACK', async () => {
    vi.setSystemTime(T0 + 8_000);
    await rt.applyTelemetry(junctionId, arrival('e4', 1));
    await rt.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
    expect((await state()).pendingCommand?.id).toBe(1);
    fakePrisma.failNextTransaction = true;
    await vi.advanceTimersByTimeAsync(250); // ACK timer fires; persist fails inside the runtime
    let s = await state();
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN')); // not falsely advanced
    expect(s.pendingCommand?.id).toBe(1); // command still pending after rollback
    expect(dbState().actual).toEqual(signalsForPhase('NS_GREEN'));
    // A subsequent controller interaction re-schedules the ACK, which now commits.
    await rt.simulateController(junctionId, 'ONLINE');
    await vi.advanceTimersByTimeAsync(250);
    s = await state();
    expect(s.actual).toEqual(signalsForPhase('NS_YELLOW'));
    expect(s.pendingCommand).toBeNull();
    assertStateInvariants(s, 'ack persistence recovery');
  });

  it('tick persistence failure: the phase machine does not advance on uncommitted state', async () => {
    rt.startLoop();
    await rt.applyTelemetry(junctionId, arrival('e5', 1));
    fakePrisma.failNextTransaction = true;
    // Advance past MIN_GREEN: a tick attempts the scheduler switch, its
    // persist fails, and the phase must remain NS_GREEN in memory and DB.
    await vi.advanceTimersByTimeAsync(8_000);
    const s = await state();
    expect(s.phase).toBe('NS_GREEN');
    expect(dbState().phase).toBe('NS_GREEN');
    // With persistence healthy again the switch proceeds normally.
    await vi.advanceTimersByTimeAsync(400);
    expect((await state()).phase).toBe('NS_YELLOW');
    assertStateInvariants(await state(), 'tick rollback');
  });

  it('recovery persistence failure during init: startup fails loudly and memory keeps the committed state', async () => {
    // Build committed state with a second runtime sharing the same fake DB.
    await rt.applyTelemetry(junctionId, arrival('e6', 1));
    const committed = structuredClone(dbState());
    const rt2 = new JunctionRuntime();
    fakePrisma.failNextTransaction = true;
    await expect(rt2.init()).rejects.toThrow('Injected transaction failure');
    const recovered = await rt2.getState(junctionId);
    // The half-applied recovery (discarded command, re-issued command,
    // SYSTEM_RESTART audit) must not leak into the live state.
    expect(recovered.pendingCommand?.id ?? null).toBe(committed.pendingCommand?.id ?? null);
    expect(recovered.queues.EAST).toHaveLength(1);
    expect(fakePrisma.db.audits.some((a) => a.eventType === 'SYSTEM_RESTART')).toBe(false);
    // Retrying init with a healthy DB completes recovery.
    await rt2.init();
    expect(fakePrisma.db.audits.some((a) => a.eventType === 'SYSTEM_RESTART')).toBe(true);
    rt2.stopLoop();
  });
});
