import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/prisma', async () => {
  const m = await import('../helpers/fakePrisma');
  return { prisma: m.fakePrisma.prisma };
});

import { fakePrisma } from '../helpers/fakePrisma';
import { JunctionRuntime } from '../../src/services/junctionRuntime';
import { JunctionState } from '../../src/engine/types';
import { ALL_RED_SIGNALS, signalsForPhase } from '../../src/engine/engine';
import { assertStateInvariants } from '../helpers/invariants';

/**
 * Integration-level checks that the API state view reports physical
 * signal state truthfully: after FAIL_SAFE fallback recovery, after a
 * restart, and while the controller is OFFLINE, the last confirmed
 * values must be flagged UNCONFIRMED (and never "in sync") until a
 * controller ACK re-confirms them. Fake timers drive the simulated
 * PLC's 250 ms ACK delay deterministically.
 */

const T0 = 1_700_000_000_000;

let rt: JunctionRuntime;
let junctionId: number;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  fakePrisma.reset();
  rt = new JunctionRuntime();
  const junction = await rt.createJunction('Confirmation Junction');
  junctionId = junction.id;
});

afterEach(() => {
  rt.stopLoop();
  vi.useRealTimers();
});

/** Issue a manual green for EAST so command #1 (NS_YELLOW) is pending. */
async function issueCommand1(): Promise<void> {
  vi.setSystemTime(T0 + 8_000);
  await rt.applyTelemetry(junctionId, {
    eventId: 'evt-1',
    vehicleId: 'V-1',
    vehicleType: 'TRUCK',
    direction: 'EAST',
    kind: 'VEHICLE_ARRIVED',
    sequenceNo: 1,
    eventTimestamp: new Date(),
  });
  await rt.applyCommand(junctionId, { type: 'MANUAL_GREEN_REQUEST', direction: 'EAST' });
  const s = await rt.getState(junctionId);
  expect(s.pendingCommand?.id).toBe(1);
}

describe('API view: actual-state confirmation', () => {
  it('corrupt snapshot: FAIL_SAFE fallback reports actual as UNCONFIRMED until the fresh command is ACKed', async () => {
    // Corrupt the persisted snapshot so init() must use the fallback.
    const row = fakePrisma.db.junctions.find((j) => j.id === junctionId);
    row.state = { name: 'Confirmation Junction', mode: 'AUTOMATIC', phase: 'NS_GREEN' };

    const rtB = new JunctionRuntime();
    await rtB.init();
    const s = await rtB.getState(junctionId);
    expect(s.mode).toBe('FAIL_SAFE');
    expect(s.desired).toEqual(ALL_RED_SIGNALS);
    expect(s.actual).toEqual(ALL_RED_SIGNALS); // working assumption values…
    expect(s.actualConfirmed).toBe(false); // …but NOT confirmed physical state
    expect(s.pendingCommand).not.toBeNull(); // fresh ALL_RED command sent

    const view = rtB.buildStateView(s);
    expect(view.actualConfirmed).toBe(false);
    expect(view.actualStatus).toBe('UNCONFIRMED');
    expect(view.inSync).toBe(false); // values match desired, yet NOT in sync

    // The simulated (online) controller ACKs the fallback command.
    await vi.advanceTimersByTimeAsync(250);
    const after = await rtB.getState(junctionId);
    expect(after.actualConfirmed).toBe(true);
    const viewAfter = rtB.buildStateView(after);
    expect(viewAfter.actualStatus).toBe('CONFIRMED');
    expect(viewAfter.inSync).toBe(true);
    assertStateInvariants(after, 'fallback re-confirmed');
    rtB.stopLoop();
  });

  it('restart recovery: recovered state is UNCONFIRMED until the re-issued command is ACKed', async () => {
    await issueCommand1();
    await vi.advanceTimersByTimeAsync(250); // command #1 ACKed
    expect((await rt.getState(junctionId)).actualConfirmed).toBe(true);

    // Simulate process death + restart from the persisted snapshot.
    rt.stopLoop();
    vi.setSystemTime(T0 + 60_000);
    const rtB = new JunctionRuntime();
    await rtB.init();
    const s = await rtB.getState(junctionId);
    expect(s.pendingCommand).not.toBeNull(); // re-issued for re-confirmation
    expect(s.actualConfirmed).toBe(false); // outage state unknown
    const view = rtB.buildStateView(s);
    expect(view.actualStatus).toBe('UNCONFIRMED');
    expect(view.inSync).toBe(false);

    await vi.advanceTimersByTimeAsync(250); // re-issued command ACKed
    const after = await rtB.getState(junctionId);
    expect(after.actualConfirmed).toBe(true);
    expect(rtB.buildStateView(after).inSync).toBe(true);
    assertStateInvariants(after, 'restart re-confirmed');
    rtB.stopLoop();
  });

  it('OFFLINE preserves the last confirmed actual values and flags them UNCONFIRMED; the pending command re-confirms after ONLINE', async () => {
    await issueCommand1();
    await rt.simulateController(junctionId, 'OFFLINE');
    const offline = await rt.getState(junctionId);
    expect(offline.actual).toEqual(signalsForPhase('NS_GREEN')); // last confirmed values
    expect(offline.actualConfirmed).toBe(false);
    expect(rt.buildStateView(offline).actualStatus).toBe('UNCONFIRMED');

    await vi.advanceTimersByTimeAsync(250); // pre-OFFLINE ACK timer fires: must not confirm
    expect((await rt.getState(junctionId)).actualConfirmed).toBe(false);

    await rt.simulateController(junctionId, 'ONLINE');
    await vi.advanceTimersByTimeAsync(250); // re-scheduled ACK confirms command #1
    const back = await rt.getState(junctionId);
    expect(back.actual).toEqual(signalsForPhase('NS_YELLOW'));
    expect(back.actualConfirmed).toBe(true);
    expect(rt.buildStateView(back).inSync).toBe(true);
    assertStateInvariants(back, 'offline/online re-confirm');
  });

  it('a NACKed command leaves actual at the last confirmed values, flagged UNCONFIRMED in the view', async () => {
    await rt.simulateController(junctionId, 'NACK'); // arm NACK for the next command
    await issueCommand1();
    await vi.advanceTimersByTimeAsync(250); // NACK delivered
    const s: JunctionState = await rt.getState(junctionId);
    expect(s.mode).toBe('DEGRADED');
    expect(s.actual).toEqual(signalsForPhase('NS_GREEN'));
    expect(s.actualConfirmed).toBe(false);
    const view = rt.buildStateView(s);
    expect(view.actualStatus).toBe('UNCONFIRMED');
    expect(view.inSync).toBe(false);
    assertStateInvariants(s, 'nack view');
  });
});
