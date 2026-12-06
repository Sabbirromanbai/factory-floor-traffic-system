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
import { ALL_RED_SIGNALS, JunctionEngine, signalsForPhase } from '../engine/engine';
import {
  AuditDraft,
  CommandInput,
  CommandResult,
  ControllerResponse,
  DIRECTIONS,
  JunctionState,
  SignalState,
  TelemetryInput,
  TelemetryOutcome,
  axisOf,
} from '../engine/types';
import { controllerAckDelayMs, loadEngineConfig, tickIntervalMs } from '../config';

const VALID_MODES = ['AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE'];
const VALID_PHASES = ['NS_GREEN', 'NS_YELLOW', 'ALL_RED', 'EW_GREEN', 'EW_YELLOW'];
const VALID_SIGNALS: SignalState[] = ['GREEN', 'YELLOW', 'RED'];

function signalsAreSafe(signals: unknown): signals is Record<string, SignalState> {
  if (!signals || typeof signals !== 'object') return false;
  const s = signals as Record<string, unknown>;
  for (const d of DIRECTIONS) {
    if (!VALID_SIGNALS.includes(s[d] as SignalState)) return false;
  }
  const nsGreen = s.NORTH === 'GREEN' || s.SOUTH === 'GREEN';
  const ewGreen = s.EAST === 'GREEN' || s.WEST === 'GREEN';
  return !(nsGreen && ewGreen); // conflicting greens = corrupt state
}

/**
 * Structural validation of a persisted engine snapshot before it is
 * trusted after a restart. A snapshot that is incomplete, malformed or
 * internally unsafe (e.g. conflicting greens) must never be resumed:
 * init() replaces it with a FAIL_SAFE fallback instead (see below).
 */
const VALID_AXES = ['NORTH_SOUTH', 'EAST_WEST'];
const VALID_VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'];

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNullableTimestamp(value: unknown): boolean {
  return value === null || isFiniteNumber(value);
}

function isValidPendingCommand(value: unknown): boolean {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  return Number.isSafeInteger(value.id) && value.id > 0 &&
    isFiniteNumber(value.sentAt) && value.sentAt >= 0 && isFiniteNumber(value.deadline) &&
    value.deadline >= value.sentAt && signalsAreSafe(value.signals);
}

/**
 * Validate the complete persisted shape before recovery. Treat JSON from the
 * database as untrusted: a partially written/old/malformed snapshot must
 * enter FAIL_SAFE rather than reaching engine code that assumes typed fields.
 *
 * Beyond shape, this checks the cross-field invariants the engine itself
 * maintains on every state it produces, so a snapshot that is well-typed
 * but internally inconsistent is also rejected:
 *  - desired signals are exactly the phase's signals (or ALL_RED under
 *    the all-red override);
 *  - a pending command always carries exactly the current desired
 *    signals (commands are issued atomically with the desired change);
 *  - per-direction queues have unique vehicle IDs, strictly increasing
 *    sequence numbers, and no item above lastSequence; firstWaitingAt
 *    marks the start of the current waiting streak, so it is set iff
 *    the queue is non-empty and never after the oldest queued arrival;
 *  - GREEN phases carry no phase deadline / transition target and have
 *    a greenSince; timed phases (YELLOW / ALL_RED) always have one;
 *  - manual/emergency holds sit on the axis of their direction;
 *  - DEGRADED / FAIL_SAFE are exactly the modes with the all-red
 *    override set and a recorded divergence reason.
 *
 * Invariants deliberately NOT checked, because they cannot be safely
 * inferred from the code or protocol:
 *  - firstWaitingAt need NOT equal the oldest queued vehicle's
 *    arrivedAt: it records when the current non-empty streak began,
 *    and that vehicle may already have cleared.
 *  - targetAxis may be null in ALL_RED / YELLOW snapshots and need not
 *    differ from currentGreenAxis (the FAIL_SAFE fallback targets
 *    NORTH_SOUTH from a NORTH_SOUTH start); recoverAfterRestart
 *    normalises a missing target instead of rejecting the snapshot.
 *  - a pending command's deadline is only checked against its sentAt:
 *    the exact offset is the configured ackTimeoutMs, which is an
 *    environment value, not a state invariant.
 *  - whether `actual` truly matches the physical lamps can never be
 *    validated locally — that is what actualConfirmed / controller ACKs
 *    are for.
 */
export function isSafeRecoveredState(state: unknown): state is JunctionState {
  if (!isRecord(state)) return false;
  const s = state;
  if (typeof s.name !== 'string' || s.name.trim().length === 0) return false;
  if (!VALID_MODES.includes(s.mode) || !VALID_PHASES.includes(s.phase)) return false;
  if (!VALID_AXES.includes(s.currentGreenAxis)) return false;
  if (s.targetAxis !== null && !VALID_AXES.includes(s.targetAxis)) return false;
  if (!isNullableTimestamp(s.phaseEndsAt) || !isNullableTimestamp(s.greenSince)) return false;
  if ((s.phaseEndsAt !== null && s.phaseEndsAt < 0) ||
      (s.greenSince !== null && s.greenSince < 0)) return false;
  if (!signalsAreSafe(s.desired) || !signalsAreSafe(s.actual)) return false;
  if (typeof s.actualConfirmed !== 'boolean') return false;
  if (typeof s.desiredOverrideAllRed !== 'boolean') return false;
  if (s.desiredOverrideAllRed && DIRECTIONS.some((d) => s.desired[d] !== 'RED')) return false;

  // desired is a pure function of phase + override in every engine path.
  const expectedDesired = s.desiredOverrideAllRed
    ? ALL_RED_SIGNALS
    : signalsForPhase(s.phase);
  if (DIRECTIONS.some((d) => s.desired[d] !== expectedDesired[d])) return false;

  // Phase timing fields: GREEN phases are untimed and targetless; timed
  // phases always carry their deadline.
  const isGreenPhase = s.phase === 'NS_GREEN' || s.phase === 'EW_GREEN';
  if (isGreenPhase && (s.phaseEndsAt !== null || s.targetAxis !== null || s.greenSince === null)) {
    return false;
  }
  if (!isGreenPhase && s.phaseEndsAt === null) return false;

  if (!isRecord(s.queues) || !isRecord(s.firstWaitingAt) || !isRecord(s.lastSequence)) return false;
  if (!isFiniteNumber(s.updatedAt) || s.updatedAt < 0) return false;
  for (const d of DIRECTIONS) {
    if (!Array.isArray(s.queues[d])) return false;
    if (!Number.isSafeInteger(s.lastSequence[d]) || s.lastSequence[d] < -1) return false;
    if (!isNullableTimestamp(s.firstWaitingAt[d])) return false;
    if (s.firstWaitingAt[d] !== null && (s.firstWaitingAt[d] < 0 || s.firstWaitingAt[d] > s.updatedAt)) {
      return false;
    }
    const seenVehicleIds = new Set<string>();
    let previousSequence = Number.NEGATIVE_INFINITY;
    for (const item of s.queues[d]) {
      if (!isRecord(item) || typeof item.vehicleId !== 'string' || item.vehicleId.length === 0) return false;
      if (!VALID_VEHICLE_TYPES.includes(item.vehicleType) ||
          !isFiniteNumber(item.arrivedAt) || !Number.isSafeInteger(item.sequenceNo)) return false;
      if (seenVehicleIds.has(item.vehicleId)) return false; // one entry per vehicle per direction
      seenVehicleIds.add(item.vehicleId);
      // Applied telemetry is sequence-ordered: queue order is arrival
      // order, and no queued item can sit above the last applied value.
      if (item.sequenceNo <= previousSequence || item.sequenceNo > s.lastSequence[d]) return false;
      previousSequence = item.sequenceNo;
      if (item.arrivedAt < 0 || item.arrivedAt > s.updatedAt) return false;
    }
    if (s.queues[d].length === 0 && s.firstWaitingAt[d] !== null) return false;
    if (s.queues[d].length > 0 && s.firstWaitingAt[d] === null) return false;
    // firstWaitingAt starts the current waiting streak, so it can never
    // be later than the oldest vehicle still queued.
    if (s.queues[d].length > 0 &&
        s.firstWaitingAt[d] > Math.min(...s.queues[d].map((item: any) => item.arrivedAt))) {
      return false;
    }
  }

  if (!isValidPendingCommand(s.pendingCommand)) return false;
  if (!Number.isSafeInteger(s.commandSeq) || s.commandSeq < 0 ||
      !Number.isSafeInteger(s.divergenceCount) || s.divergenceCount < 0) return false;
  if (s.pendingCommand && s.pendingCommand.id > s.commandSeq) return false;
  // A pending command is issued atomically with the desired change, so
  // its signals are always exactly the current desired signals.
  if (s.pendingCommand &&
      DIRECTIONS.some((d) => s.pendingCommand.signals[d] !== s.desired[d])) return false;
  if (typeof s.controllerOnline !== 'boolean' || !isNullableTimestamp(s.lastAckAt) ||
      (s.lastAckAt !== null && s.lastAckAt < 0)) return false;

  if (s.manual !== null) {
    if (!isRecord(s.manual) || !VALID_AXES.includes(s.manual.axis) ||
        !DIRECTIONS.includes(s.manual.direction) || !isFiniteNumber(s.manual.requestedAt) ||
        !isFiniteNumber(s.manual.expiresAt) || s.manual.expiresAt < s.manual.requestedAt) return false;
    if (axisOf(s.manual.direction) !== s.manual.axis) return false;
    if (s.manual.requestedAt < 0) return false;
  }
  if (s.emergency !== null) {
    if (!isRecord(s.emergency) || !DIRECTIONS.includes(s.emergency.direction) ||
        !VALID_AXES.includes(s.emergency.axis) ||
        typeof s.emergency.vehicleId !== 'string' || s.emergency.vehicleId.length === 0 ||
        !isFiniteNumber(s.emergency.since) || s.emergency.since < 0 ||
        !['AUTOMATIC', 'MANUAL'].includes(s.emergency.previousMode)) return false;
    if (axisOf(s.emergency.direction) !== s.emergency.axis) return false;
  }
  if (s.degradedReason !== null && typeof s.degradedReason !== 'string') return false;

  // Divergence bookkeeping: DEGRADED / FAIL_SAFE are entered only via
  // enterDegraded (which sets the override + reason together) and left
  // only via recoverFromDivergence (which clears both together).
  const diverged = s.mode === 'DEGRADED' || s.mode === 'FAIL_SAFE';
  if (s.desiredOverrideAllRed !== diverged) return false;
  if (diverged && (typeof s.degradedReason !== 'string' || s.degradedReason.length === 0)) {
    return false;
  }
  if (!diverged && s.degradedReason !== null) return false;

  return true;
}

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

export class JunctionRuntime {
  private readonly engine: JunctionEngine;
  private readonly entries = new Map<number, RuntimeEntry>();
  private tickTimer: NodeJS.Timeout | null = null;

  constructor() {
    this.engine = new JunctionEngine(loadEngineConfig());
  }

  // ---------------------------------------------------------------- //
  // Lifecycle                                                         //
  // ---------------------------------------------------------------- //

  /**
   * Safe fallback for a junction whose persisted snapshot failed
   * validation: FAIL_SAFE with desired ALL_RED, an empty traffic state,
   * and a fresh ALL_RED command so the controller must re-confirm the
   * physical signals before anything else can happen. The physical
   * state after a corrupt recovery is UNKNOWN — nothing trustworthy
   * survived validation — so `actual` carries the ALL_RED values only
   * as the fail-safe working assumption, explicitly flagged
   * unconfirmed (actualConfirmed = false): the API/console must not
   * present ALL_RED as the physical state until the fresh command
   * below is ACKed.
   */
  private buildFailSafeFallback(name: string, controllerOnline: boolean, now: number): JunctionState {
    const config = loadEngineConfig();
    const fallback = this.engine.createInitialState(name, now);
    fallback.mode = 'FAIL_SAFE';
    fallback.phase = 'ALL_RED';
    fallback.phaseEndsAt = now + config.allRedMs;
    fallback.greenSince = null;
    fallback.targetAxis = 'NORTH_SOUTH';
    fallback.desired = { ...ALL_RED_SIGNALS };
    fallback.actual = { ...ALL_RED_SIGNALS };
    fallback.actualConfirmed = false;
    fallback.desiredOverrideAllRed = true;
    fallback.controllerOnline = controllerOnline;
    fallback.degradedReason =
      'Persisted state failed validation during restart recovery; junction forced to FAIL_SAFE (ALL_RED)';
    fallback.pendingCommand = {
      id: ++fallback.commandSeq,
      sentAt: now,
      deadline: now + config.ackTimeoutMs,
      signals: { ...ALL_RED_SIGNALS },
    };
    return fallback;
  }

  /** Load every junction from the database and run restart recovery. */
  async init(): Promise<void> {
    const junctions = await prisma.junction.findMany({ orderBy: { id: 'asc' } });
    for (const junction of junctions) {
      const rawState = junction.state as unknown as JunctionState;
      if (!isSafeRecoveredState(rawState)) {
        // Never resume a corrupt/unsafe snapshot: fall back to FAIL_SAFE
        // and audit the decision. Recovery stays deterministic and the
        // junction cannot silently come up in an unsafe green state.
        const entry = this.newEntry(
          this.buildFailSafeFallback(
            junction.name,
            junction.controllerStatus === 'ONLINE',
            Date.now(),
          ),
        );
        this.entries.set(junction.id, entry);
        await this.enqueue(junction.id, async () => {
          await this.commitMutation(entry, async () => {
            await this.persist(junction.id, entry.state, [
              {
                eventType: 'SYSTEM_RESTART',
                details: `Server restarted; persisted state for junction "${junction.name}" failed validation`,
              },
              {
                eventType: 'RECOVERY_STATE_INVALID',
                details:
                  'Persisted engine snapshot was incomplete or unsafe; junction forced to FAIL_SAFE (ALL_RED) with a fresh controller command for re-confirmation',
              },
            ]);
            this.scheduleControllerAck(junction.id);
          });
        });
        continue;
      }
      const state = rawState;
      const entry = this.newEntry(state);
      this.entries.set(junction.id, entry);
      await this.enqueue(junction.id, async () => {
        await this.commitMutation(entry, async () => {
          const audits = this.engine.recoverAfterRestart(entry.state, Date.now());
          await this.persist(junction.id, entry.state, audits);
          this.scheduleControllerAck(junction.id);
        });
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
          await this.commitMutation(entry, async () => {
            const audits = this.engine.tick(entry.state, Date.now());
            if (audits.length > 0) {
              await this.persist(id, entry.state, audits);
            }
            this.scheduleControllerAck(id);
          });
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

  /**
   * Clone-and-commit: run an engine mutation and its persistence as one
   * logical unit. The engine mutates state in place, so before the task
   * runs we take a deep snapshot of the last committed state
   * (structuredClone — the engine state is plain JSON-shaped data with
   * epoch-ms numbers, no Date/class instances, so cloning is exact).
   * If persistence fails, the snapshot is restored: the runtime must
   * never keep operating on a state the database did not commit, or
   * memory and PostgreSQL would silently diverge and a later successful
   * write would smuggle the failed operation's effects into the
   * committed history (and break telemetry idempotency on retry).
   */
  private async commitMutation<T>(
    entry: RuntimeEntry,
    task: () => Promise<T>,
  ): Promise<T> {
    const committed = structuredClone(entry.state);
    try {
      return await task();
    } catch (err) {
      entry.state = committed;
      throw err;
    }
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
        // Safety: a controller that has gone OFFLINE since this response
        // was scheduled cannot have executed the command, so the response
        // must NOT be applied — an ACK delivered after OFFLINE would
        // falsely mark unexecuted signals as the physical (actual) state.
        // The command stays pending; when the controller returns ONLINE,
        // simulateController() re-schedules a fresh response for it via
        // scheduleControllerAck (ackScheduledFor was reset above).
        if (!current.state.controllerOnline) return;
        await this.commitMutation(current, async () => {
          const audits = this.engine.applyControllerResponse(
            current.state,
            armed === 'NACK' ? 'NACK' : 'ACK',
            Date.now(),
          );
          await this.persist(junctionId, current.state, audits);
          this.scheduleControllerAck(junctionId);
        });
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
      return this.commitMutation(entry, async () => {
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
    });
  }

  async applyCommand(
    junctionId: number,
    command: CommandInput,
  ): Promise<{ result: CommandResult; state: JunctionState }> {
    return this.enqueue(junctionId, async () => {
      const entry = this.entries.get(junctionId)!;
      return this.commitMutation(entry, async () => {
        const { result, audits } = this.engine.applyCommand(entry.state, command, Date.now());
        await this.persist(junctionId, entry.state, audits);
        this.scheduleControllerAck(junctionId);
        return { result, state: entry.state };
      });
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
      return this.commitMutation(entry, async () => {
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
      // `actualSignals` are the last controller-confirmed physical
      // values. `actualConfirmed` says whether they may be trusted as
      // the CURRENT physical state: false after a restart, a
      // divergence, an OFFLINE transition or FAIL_SAFE fallback
      // recovery, until a fresh ACK re-confirms them. `inSync` is only
      // true when the values both match desired AND are confirmed —
      // matching-but-stale values are not "in sync".
      actualConfirmed: state.actualConfirmed,
      actualStatus: state.actualConfirmed ? 'CONFIRMED' : 'UNCONFIRMED',
      inSync:
        state.actualConfirmed &&
        (Object.keys(state.desired) as (keyof typeof state.desired)[]).every(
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
