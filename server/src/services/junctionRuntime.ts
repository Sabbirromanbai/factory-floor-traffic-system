/**
 * JunctionRuntime — the application/service layer around the domain engine.
 *
 * Responsibilities:
 *  - Actor-model concurrency: every operation on a junction (telemetry,
 *    operator command, controller response, timer tick) is funnelled
 *    through a per-junction promise chain, so events arriving milliseconds
 *    apart are applied strictly one at a time and can never corrupt the
 *    state machine. Different junctions still run fully in parallel.
 *  - Persistence: after every engine mutation, the engine snapshot, the
 *    audit drafts and any telemetry record are written to PostgreSQL in a
 *    single transaction. The audit log is append-only.
 *  - Controller simulation: a healthy simulated PLC ACKs each signal
 *    command after CONTROLLER_ACK_DELAY_MS. Faults injected through
 *    POST /api/controller/ack (OFFLINE / NACK / delayed ACK) change that
 *    behaviour so divergence handling can be demonstrated and tested.
 *  - Timers: a single setInterval drives engine.tick() for all junctions.
 *    No timer or sleep ever runs inside an HTTP request handler.
 */
import { Junction, Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { notFound } from '../lib/errors';
import { JunctionEngine } from '../engine/engine';
import {
  AuditDraft,
  CommandInput,
  CommandResult,
  ControllerResponse,
  JunctionState,
  TelemetryInput,
  TelemetryOutcome,
} from '../engine/types';
import { controllerAckDelayMs, loadEngineConfig, tickIntervalMs } from '../config';

interface RuntimeEntry {
  state: JunctionState;
  chain: Promise<void>;
  /** One-shot fault: delay the next automatic ACK by this many ms. */
  delayNextAckMs: number | null;
  /** One-shot fault: respond to the next command with this instead of ACK. */
  armedResponse: 'NACK' | null;
  /** Timers scheduled by the controller simulator (for cleanup/tests). */
  ackTimers: NodeJS.Timeout[];
  /** Command id a simulator response is already scheduled for (dedupe). */
  ackScheduledFor: number | null;
}

export interface TelemetryRecordInput extends TelemetryInput {
  eventId: string;
  eventTimestamp: Date;
}

class JunctionRuntime {
  private readonly engine: JunctionEngine;
  private readonly entries = new Map<number, RuntimeEntry>();
  private tickTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.engine = new JunctionEngine(loadEngineConfig());
  }

  // ---------------------------------------------------------------- //
  // Lifecycle                                                         //
  // ---------------------------------------------------------------- //

  /** Load every junction from the database and run restart recovery. */
  async init(): Promise<void> {
    const junctions = await prisma.junction.findMany({ orderBy: { id: 'asc' } });
    for (const junction of junctions) {
      const state = junction.state as unknown as JunctionState;
      const entry = this.newEntry(state);
      this.entries.set(junction.id, entry);
      await this.enqueue(junction.id, async () => {
        const audits = this.engine.recoverAfterRestart(entry.state, Date.now());
        await this.persist(junction.id, entry.state, audits);
        this.scheduleControllerAck(junction.id);
      });
    }
  }

  startLoop(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      for (const id of this.entries.keys()) {
        void this.enqueue(id, async () => {
          const entry = this.entries.get(id);
          if (!entry) return;
          const audits = this.engine.tick(entry.state, Date.now());
          if (audits.length > 0) {
            await this.persist(id, entry.state, audits);
          }
          this.scheduleControllerAck(id);
        }).catch((err) => {
          // eslint-disable-next-line no-console
          console.error(`Tick failed for junction ${id}:`, err);
        });
      }
    }, tickIntervalMs());
  }

  stopLoop(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    for (const entry of this.entries.values()) {
      entry.ackTimers.forEach(clearTimeout);
      entry.ackTimers = [];
    }
  }

  private newEntry(state: JunctionState): RuntimeEntry {
    return {
      state,
      chain: Promise.resolve(),
      delayNextAckMs: null,
      armedResponse: null,
      ackTimers: [],
      ackScheduledFor: null,
    };
  }

  /** Serialize all work for one junction through its promise chain. */
  private enqueue<T>(junctionId: number, task: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(junctionId);
    if (!entry) return Promise.reject(notFound(`Junction ${junctionId}`));
    const run = entry.chain.then(task, task);
    entry.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ---------------------------------------------------------------- //
  // Persistence                                                       //
  // ---------------------------------------------------------------- //

  private async persist(
    junctionId: number,
    state: JunctionState,
    audits: AuditDraft[],
    telemetry?: { input: TelemetryRecordInput; outcome: TelemetryOutcome },
  ): Promise<void> {
    const ops: Prisma.PrismaPromise<unknown>[] = [
      prisma.junction.update({
        where: { id: junctionId },
        data: {
          mode: state.mode,
          phase: state.phase,
          controllerStatus: state.controllerOnline ? 'ONLINE' : 'OFFLINE',
          state: state as unknown as Prisma.InputJsonValue,
        },
      }),
    ];
    if (audits.length > 0) {
      ops.push(
        prisma.junctionAuditLog.createMany({
          data: audits.map((a) => ({
            junctionId,
            eventType: a.eventType,
            direction: a.direction ?? null,
            mode: state.mode,
            vehicleId: a.vehicleId ?? null,
            details: a.details,
            metadata: (a.metadata ?? undefined) as Prisma.InputJsonValue | undefined,
          })),
        }),
      );
    }
    if (telemetry) {
      ops.push(
        prisma.telemetryEvent.create({
          data: {
            eventId: telemetry.input.eventId,
            junctionId,
            vehicleId: telemetry.input.vehicleId,
            vehicleType: telemetry.input.vehicleType,
            direction: telemetry.input.direction,
            kind: telemetry.input.kind,
            sequenceNo: telemetry.input.sequenceNo,
            eventTimestamp: telemetry.input.eventTimestamp,
            outcome: telemetry.outcome,
          },
        }),
      );
    }
    await prisma.$transaction(ops);
  }

  // ---------------------------------------------------------------- //
  // Controller simulation                                             //
  // ---------------------------------------------------------------- //

  /**
   * If a signal command is waiting for the controller and the controller is
   * online, schedule the simulated PLC's response. A healthy controller
   * ACKs after a short delay; injected faults delay or replace that ACK.
   */
  private scheduleControllerAck(junctionId: number): void {
    const entry = this.entries.get(junctionId);
    if (!entry) return;
    const pending = entry.state.pendingCommand;
    if (!pending || !entry.state.controllerOnline) return;
    if (entry.ackScheduledFor === pending.id) return; // already scheduled
    const commandId = pending.id;
    entry.ackScheduledFor = commandId;
    const armed = entry.armedResponse;
    const delay = entry.delayNextAckMs ?? controllerAckDelayMs();
    entry.armedResponse = null;
    entry.delayNextAckMs = null;
    const timer = setTimeout(() => {
      void this.enqueue(junctionId, async () => {
        const current = this.entries.get(junctionId);
        if (!current) return;
        current.ackScheduledFor = null;
        // Only respond if this exact command is still the pending one.
        if (current.state.pendingCommand?.id !== commandId) return;
        const audits = this.engine.applyControllerResponse(
          current.state,
          armed === 'NACK' ? 'NACK' : 'ACK',
          Date.now(),
        );
        await this.persist(junctionId, current.state, audits);
        this.scheduleControllerAck(junctionId);
      }).catch((err) => {
        // eslint-disable-next-line no-console
        console.error(`Controller simulation failed for junction ${junctionId}:`, err);
      });
    }, delay);
    entry.ackTimers.push(timer);
  }

  // ---------------------------------------------------------------- //
  // Public operations (called by routes)                              //
  // ---------------------------------------------------------------- //

  async createJunction(name: string): Promise<Junction> {
    const state = this.engine.createInitialState(name, Date.now());
    const junction = await prisma.junction.create({
      data: {
        name,
        mode: state.mode,
        phase: state.phase,
        controllerStatus: 'ONLINE',
        state: state as unknown as Prisma.InputJsonValue,
      },
    });
    this.entries.set(junction.id, this.newEntry(state));
    await this.enqueue(junction.id, async () => {
      await this.persist(junction.id, state, [
        {
          eventType: 'JUNCTION_CREATED',
          details: `Junction "${name}" created dynamically via API; starts in AUTOMATIC mode with NORTH_SOUTH green`,
        },
      ]);
    });
    return junction;
  }

  async listJunctions(): Promise<Junction[]> {
    return prisma.junction.findMany({ orderBy: { id: 'asc' } });
  }

  async getState(junctionId: number): Promise<JunctionState> {
    const entry = this.entries.get(junctionId);
    if (!entry) {
      const junction = await prisma.junction.findUnique({ where: { id: junctionId } });
      if (!junction) throw notFound(`Junction ${junctionId}`);
      const state = junction.state as unknown as JunctionState;
      this.entries.set(junctionId, this.newEntry(state));
      return state;
    }
    return entry.state;
  }

  async getDefaultJunctionId(): Promise<number> {
    const first = await prisma.junction.findFirst({ orderBy: { id: 'asc' } });
    if (!first) throw notFound('Any junction (none exist yet — create one first)');
    return first.id;
  }

  async applyTelemetry(
    junctionId: number,
    input: TelemetryRecordInput,
  ): Promise<{ outcome: TelemetryOutcome | 'DUPLICATE'; state: JunctionState }> {
    return this.enqueue(junctionId, async () => {
      const entry = this.entries.get(junctionId)!;
      // Idempotency: the unique eventId is checked before the engine runs;
      // a duplicate delivery is acknowledged but never applied twice.
      const existing = await prisma.telemetryEvent.findUnique({
        where: { eventId: input.eventId },
      });
      if (existing) {
        await this.persist(junctionId, entry.state, [
          {
            eventType: 'TELEMETRY_DUPLICATE_IGNORED',
            direction: input.direction,
            vehicleId: input.vehicleId,
            details: `Duplicate telemetry event ${input.eventId} ignored (idempotent ingestion); original outcome was ${existing.outcome}`,
            metadata: { eventId: input.eventId, originalOutcome: existing.outcome },
          },
        ]);
        return { outcome: 'DUPLICATE' as const, state: entry.state };
      }
      const { outcome, audits } = this.engine.applyTelemetry(entry.state, input, Date.now());
      await this.persist(junctionId, entry.state, audits, { input, outcome });
      this.scheduleControllerAck(junctionId);
      return { outcome, state: entry.state };
    });
  }

  async applyCommand(
    junctionId: number,
    command: CommandInput,
  ): Promise<{ result: CommandResult; state: JunctionState }> {
    return this.enqueue(junctionId, async () => {
      const entry = this.entries.get(junctionId)!;
      const { result, audits } = this.engine.applyCommand(entry.state, command, Date.now());
      await this.persist(junctionId, entry.state, audits);
      this.scheduleControllerAck(junctionId);
      return { result, state: entry.state };
    });
  }

  /**
   * POST /api/controller/ack — simulate controller behaviour:
   *  - ACK / NACK: respond to the currently pending command now; if none is
   *    pending, arm the response for the next command.
   *  - OFFLINE / ONLINE: take the controller down / bring it back.
   *  - DELAYED_ACK: the next automatic ACK is delayed by `delayMs`
   *    (used to demonstrate ACK timeouts → DEGRADED).
   */
  async simulateController(
    junctionId: number,
    response: 'ACK' | 'NACK' | 'OFFLINE' | 'ONLINE' | 'DELAYED_ACK',
    delayMs?: number,
  ): Promise<JunctionState> {
    return this.enqueue(junctionId, async () => {
      const entry = this.entries.get(junctionId)!;
      if (response === 'DELAYED_ACK') {
        entry.delayNextAckMs = delayMs ?? 5_000;
        await this.persist(junctionId, entry.state, [
          {
            eventType: 'CONTROLLER_FAULT_ARMED',
            details: `Simulation: the next controller ACK will be delayed by ${entry.delayNextAckMs}ms`,
            metadata: { delayMs: entry.delayNextAckMs },
          },
        ]);
        // A command may already be pending with a healthy ACK scheduled;
        // re-schedule so the delay applies to it.
        entry.ackTimers.forEach(clearTimeout);
        entry.ackTimers = [];
        entry.ackScheduledFor = null;
        this.scheduleControllerAck(junctionId);
        return entry.state;
      }
      if (response === 'NACK' && !entry.state.pendingCommand) {
        entry.armedResponse = 'NACK';
        await this.persist(junctionId, entry.state, [
          {
            eventType: 'CONTROLLER_FAULT_ARMED',
            details: 'Simulation: the next controller command will be answered with NACK',
            metadata: { armedResponse: 'NACK' },
          },
        ]);
        return entry.state;
      }
      if (response === 'ACK' && !entry.state.pendingCommand) {
        await this.persist(junctionId, entry.state, [
          {
            eventType: 'CONTROLLER_ACK',
            details: 'Simulation: ACK received with no command pending; no state change (ACK is the default healthy response)',
          },
        ]);
        return entry.state;
      }
      const audits = this.engine.applyControllerResponse(
        entry.state,
        response as ControllerResponse,
        Date.now(),
      );
      await this.persist(junctionId, entry.state, audits);
      this.scheduleControllerAck(junctionId);
      return entry.state;
    });
  }

  /** Junction state view for the API/console. */
  buildStateView(state: JunctionState) {
    const now = Date.now();
    const directions = (['NORTH', 'SOUTH', 'EAST', 'WEST'] as const).map((d) => ({
      direction: d,
      desiredSignal: state.desired[d],
      actualSignal: state.actual[d],
      queueCount: state.queues[d].length,
      vehicles: state.queues[d].map((v) => ({
        vehicleId: v.vehicleId,
        vehicleType: v.vehicleType,
        waitingSeconds: Math.max(0, Math.round((now - v.arrivedAt) / 1000)),
      })),
      waitingSeconds:
        state.firstWaitingAt[d] !== null
          ? Math.max(0, Math.round((now - state.firstWaitingAt[d]!) / 1000))
          : 0,
    }));
    return {
      name: state.name,
      mode: state.mode,
      phase: state.phase,
      currentGreenAxis: state.currentGreenAxis,
      targetAxis: state.targetAxis,
      phaseEndsAt: state.phaseEndsAt ? new Date(state.phaseEndsAt).toISOString() : null,
      desiredSignals: state.desired,
      actualSignals: state.actual,
      inSync: (Object.keys(state.desired) as (keyof typeof state.desired)[]).every(
        (d) => state.desired[d] === state.actual[d],
      ),
      directions,
      scores: {
        NORTH_SOUTH: Math.round(this.engine.scoreAxis(state, 'NORTH_SOUTH', now) * 10) / 10,
        EAST_WEST: Math.round(this.engine.scoreAxis(state, 'EAST_WEST', now) * 10) / 10,
      },
      controller: {
        status: state.controllerOnline ? 'ONLINE' : 'OFFLINE',
        pendingCommand: state.pendingCommand
          ? {
              id: state.pendingCommand.id,
              sentAt: new Date(state.pendingCommand.sentAt).toISOString(),
              deadline: new Date(state.pendingCommand.deadline).toISOString(),
            }
          : null,
        lastAckAt: state.lastAckAt ? new Date(state.lastAckAt).toISOString() : null,
      },
      manual: state.manual
        ? {
            axis: state.manual.axis,
            direction: state.manual.direction,
            expiresAt: new Date(state.manual.expiresAt).toISOString(),
          }
        : null,
      emergency: state.emergency
        ? {
            direction: state.emergency.direction,
            vehicleId: state.emergency.vehicleId,
            since: new Date(state.emergency.since).toISOString(),
          }
        : null,
      degradedReason: state.degradedReason,
      updatedAt: new Date(state.updatedAt).toISOString(),
    };
  }
}

export const junctionRuntime = new JunctionRuntime();
