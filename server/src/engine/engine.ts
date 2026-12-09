/**
 * JunctionEngine — the framework-agnostic domain engine.
 *
 * A pure state machine for one traffic-signal junction. It knows nothing
 * about HTTP, databases or real timers: callers pass the current time in,
 * persist the returned audit drafts, and call tick() from their own loop.
 *
 * Hard safety invariants enforced here (assessment brief §2):
 *  1. No conflicting greens — signals are derived from a single phase, and
 *     a phase only ever greens one axis, so NORTH/SOUTH and EAST/WEST can
 *     never be GREEN at the same time, in desired OR actual state.
 *  2. Mandatory clearance — the only way to move green between axes is
 *     GREEN → YELLOW (yellowMs) → ALL_RED (allRedMs) → GREEN. There is no
 *     code path that writes a new green directly.
 *  3. No direct state writes — clients can only submit telemetry and
 *     commands; signal states are computed by this engine alone.
 *  4. Desired vs actual — desired changes are issued as controller
 *     "commands" that must be ACKed; divergence or timeout degrades the
 *     junction (DEGRADED, then FAIL_SAFE).
 */
import {
  AuditDraft,
  Axis,
  AXIS_DIRECTIONS,
  CommandInput,
  CommandResult,
  ControllerResponse,
  DIRECTIONS,
  DirectionName,
  EngineConfig,
  JunctionState,
  PRIORITY_WEIGHT,
  PendingCommand,
  PhaseName,
  SignalState,
  TelemetryInput,
  TelemetryOutcome,
  axisOf,
  otherAxis,
} from './types';

// বাংলা নোট: ALL_RED মানে চার দিকই RED — junction-এর সবচেয়ে safe অবস্থা।
// Phase বদলের মাঝখানে আর fail-safe-এর সময় এই অবস্থা আসে।
export const ALL_RED_SIGNALS: Record<DirectionName, SignalState> = {
  NORTH: 'RED',
  SOUTH: 'RED',
  EAST: 'RED',
  WEST: 'RED',
};

// বাংলা নোট: ⭐ এই project-এর সবচেয়ে important function।
// Signal কখনো আলাদা করে set হয় না — সব signal শুধু এই function থেকে আসে, phase দেখে।
// তাই দুই দিক একসাথে GREEN হওয়া impossible — এটাই main safety guarantee।
export function signalsForPhase(phase: PhaseName): Record<DirectionName, SignalState> {
  switch (phase) {
    case 'NS_GREEN':
      return { NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'RED', WEST: 'RED' };
    case 'NS_YELLOW':
      return { NORTH: 'YELLOW', SOUTH: 'YELLOW', EAST: 'RED', WEST: 'RED' };
    case 'EW_GREEN':
      return { NORTH: 'RED', SOUTH: 'RED', EAST: 'GREEN', WEST: 'GREEN' };
    case 'EW_YELLOW':
      return { NORTH: 'RED', SOUTH: 'RED', EAST: 'YELLOW', WEST: 'YELLOW' };
    case 'ALL_RED':
      return { ...ALL_RED_SIGNALS };
  }
}

function signalsEqual(
  a: Record<DirectionName, SignalState>,
  b: Record<DirectionName, SignalState>,
): boolean {
  return DIRECTIONS.every((d) => a[d] === b[d]);
}

function describeSignals(s: Record<DirectionName, SignalState>): string {
  return DIRECTIONS.map((d) => `${d}=${s[d]}`).join(' ');
}

export class JunctionEngine {
  constructor(private readonly config: EngineConfig) {}

  /** Fresh state for a newly created junction: NORTH_SOUTH starts green and
   *  the physical controller is assumed in sync at birth. */
  createInitialState(name: string, now: number): JunctionState {
    const desired = signalsForPhase('NS_GREEN');
    return {
      name,
      mode: 'AUTOMATIC',
      phase: 'NS_GREEN',
      currentGreenAxis: 'NORTH_SOUTH',
      targetAxis: null,
      phaseEndsAt: null,
      greenSince: now,
      desired,
      actual: { ...desired },
      actualConfirmed: true,
      desiredOverrideAllRed: false,
      queues: { NORTH: [], SOUTH: [], EAST: [], WEST: [] },
      firstWaitingAt: { NORTH: null, SOUTH: null, EAST: null, WEST: null },
      lastSequence: { NORTH: -1, SOUTH: -1, EAST: -1, WEST: -1 },
      pendingCommand: null,
      commandSeq: 0,
      divergenceCount: 0,
      controllerOnline: true,
      lastAckAt: now,
      manual: null,
      emergency: null,
      degradedReason: null,
      updatedAt: now,
    };
  }

  // ------------------------------------------------------------------ //
  // Scheduling                                                          //
  // ------------------------------------------------------------------ //

  /**
   * Scheduling score for one axis (brief §3B — formula documented in README):
   *
   *   score = 3 × queueCount
   *         + Σ priority weights of queued vehicles
   *             (EMERGENCY 40, TRUCK 10, FORKLIFT 6, EMPLOYEE_VEHICLE 3)
   *         + oldestWaitSeconds
   *         + starvationBonus, where
   *             starvationBonus = 3 × max(0, oldestWaitSeconds − starvationThresholdS)
   *
   * The scheduler switches axes only when the challenger beats the incumbent
   * by more than SWITCH_HYSTERESIS, or the incumbent queue is empty, or the
   * incumbent has held green for maxGreenMs with traffic waiting opposite.
   */
  static readonly SWITCH_HYSTERESIS = 10; // বাংলা নোট: অন্য দিক এই পরিমাণ point-এ না হারালে green বদলায় না — signal ঘন ঘন switch হওয়া আটকায়। Interviewer এই value change করতে বলতে পারে।

  // বাংলা নোট: score-এর formula = 3×গাড়ির সংখ্যা + priority point + wait করা second + starvation bonus।
  // কোন দিক আগে green পাবে, এই score দিয়েই ঠিক হয়।
  scoreAxis(state: JunctionState, axis: Axis, now: number): number {
    const [d1, d2] = AXIS_DIRECTIONS[axis];
    const vehicles = [...state.queues[d1], ...state.queues[d2]];
    if (vehicles.length === 0) return 0;
    const queueCount = vehicles.length;
    const prioritySum = vehicles.reduce((sum, v) => sum + PRIORITY_WEIGHT[v.vehicleType], 0);
    const oldestWaitS = Math.max(
      0,
      (now - Math.min(...vehicles.map((v) => v.arrivedAt))) / 1000,
    );
    // বাংলা নোট: ⭐ starvation bonus — কোনো দিক threshold (30 second)-এর বেশি wait করলে
    // প্রতি extra second-এ bonus বাড়ে, যাতে কোনো গাড়ি বেশিক্ষণ আটকে না থাকে।
    // Interviewer এই গুণটা (এখানে 3) বাড়াতে বা কমাতে বলতে পারে।
    const starvationBonus =
      3 * Math.max(0, oldestWaitS - this.config.starvationThresholdS);
    return 3 * queueCount + prioritySum + oldestWaitS + starvationBonus;
  }

  queueCount(state: JunctionState, axis: Axis): number {
    const [d1, d2] = AXIS_DIRECTIONS[axis];
    return state.queues[d1].length + state.queues[d2].length;
  }

  // ------------------------------------------------------------------ //
  // Internal helpers                                                    //
  // ------------------------------------------------------------------ //

  /** Recompute desired signals from the phase (or the ALL_RED override) and,
   *  if they changed, issue a new controller command that must be ACKed. */
  private syncDesired(state: JunctionState, now: number, audits: AuditDraft[]): void {
    const next = state.desiredOverrideAllRed
      ? { ...ALL_RED_SIGNALS }
      : signalsForPhase(state.phase);
    if (signalsEqual(next, state.desired)) return;
    state.desired = next;
    const command: PendingCommand = {
      id: ++state.commandSeq,
      sentAt: now,
      deadline: now + this.config.ackTimeoutMs,
      signals: { ...next },
    };
    state.pendingCommand = command;
    audits.push({
      eventType: 'SIGNAL_COMMAND_SENT',
      details: `Controller command #${command.id} sent: desired signals ${describeSignals(next)} (phase ${state.phase})`,
      metadata: { commandId: command.id, signals: next, phase: state.phase },
    });
  }

  private setPhase(
    state: JunctionState,
    phase: PhaseName,
    now: number,
    audits: AuditDraft[],
    reason: string,
  ): void {
    if (state.phase === phase) return;
    const from = state.phase;
    state.phase = phase;
    state.phaseEndsAt =
      phase === 'NS_YELLOW' || phase === 'EW_YELLOW'
        ? now + this.config.yellowMs
        : phase === 'ALL_RED'
          ? now + this.config.allRedMs
          : null;
    if (phase === 'NS_GREEN' || phase === 'EW_GREEN') {
      state.greenSince = now;
      state.currentGreenAxis = phase === 'NS_GREEN' ? 'NORTH_SOUTH' : 'EAST_WEST';
      state.targetAxis = null;
    }
    audits.push({
      eventType: 'PHASE_CHANGED',
      details: `Phase ${from} → ${phase} (${reason})`,
      metadata: { from, to: phase, reason },
    });
    this.syncDesired(state, now, audits);
  }

  /**
   * Begin (or retarget) the mandatory clearance sequence toward `axis`.
   * This is the ONLY way green moves between axes: current green → YELLOW →
   * ALL_RED → target green. If a clearance is already in progress, only the
   * target changes — the sequence is never shortcut.
   */
  // বাংলা নোট: ⭐ green বদলানোর একমাত্র রাস্তা — সরাসরি green থেকে green হয় না।
  // সবসময় এই sequence: GREEN → YELLOW (5s) → ALL_RED (3s) → নতুন GREEN।
  private beginTransitionTo(
    state: JunctionState,
    axis: Axis,
    now: number,
    audits: AuditDraft[],
    reason: string,
  ): void {
    if (state.phase === 'NS_GREEN' || state.phase === 'EW_GREEN') {
      if (state.currentGreenAxis === axis) return; // already green
      state.targetAxis = axis;
      this.setPhase(
        state,
        state.currentGreenAxis === 'NORTH_SOUTH' ? 'NS_YELLOW' : 'EW_YELLOW',
        now,
        audits,
        reason,
      );
      return;
    }
    if (state.phase === 'NS_YELLOW' || state.phase === 'EW_YELLOW') {
      // Clearance already running from currentGreenAxis; just retarget.
      if (state.targetAxis !== axis && state.currentGreenAxis !== axis) {
        state.targetAxis = axis;
        audits.push({
          eventType: 'TRANSITION_RETARGETED',
          details: `Clearance target changed to ${axis} (${reason}); clearance sequence continues`,
          metadata: { targetAxis: axis, reason },
        });
      }
      return;
    }
    // ALL_RED: clearance in progress toward targetAxis.
    if (state.targetAxis !== axis && state.currentGreenAxis !== axis) {
      state.targetAxis = axis;
      audits.push({
        eventType: 'TRANSITION_RETARGETED',
        details: `Clearance target changed to ${axis} (${reason}); clearance sequence continues`,
        metadata: { targetAxis: axis, reason },
      });
    }
  }

  private setMode(
    state: JunctionState,
    mode: JunctionState['mode'],
    audits: AuditDraft[],
    reason: string,
  ): void {
    if (state.mode === mode) return;
    const from = state.mode;
    state.mode = mode;
    audits.push({
      eventType: 'MODE_CHANGED',
      details: `Mode ${from} → ${mode} (${reason})`,
      metadata: { from, to: mode, reason },
    });
  }

  /** Force the junction toward its safe state after a controller divergence. */
  private enterDegraded(
    state: JunctionState,
    now: number,
    audits: AuditDraft[],
    reason: string,
  ): void {
    const wasFailSafe = state.mode === 'FAIL_SAFE';
    state.divergenceCount += 1;
    state.degradedReason = reason;
    state.pendingCommand = null;
    // A divergence means the controller did not confirm the commanded
    // signals (timeout) or explicitly refused them (NACK): the physical
    // state is no longer confirmed. The last confirmed values stay in
    // `actual` as stale data until a fresh ACK re-confirms them.
    state.actualConfirmed = false;
    if (state.divergenceCount >= 2 || wasFailSafe) {
      this.setMode(state, 'FAIL_SAFE', audits, reason);
    } else {
      this.setMode(state, 'DEGRADED', audits, reason);
    }
    audits.push({
      eventType: 'DIVERGENCE_DETECTED',
      direction: null,
      details: `Desired/actual divergence #${state.divergenceCount}: ${reason}. Commanding ALL_RED safe state.`,
      metadata: { divergenceCount: state.divergenceCount },
    });
    state.desiredOverrideAllRed = true;
    const next = { ...ALL_RED_SIGNALS };
    if (!signalsEqual(next, state.desired)) {
      state.desired = next;
    }
    if (state.mode === 'FAIL_SAFE') {
      // বাংলা নোট: controller বারবার reply (ACK) না দিলে junction FAIL_SAFE-এ যায় — সব RED থাকে,
      // operator recovery না করা পর্যন্ত নতুন কোনো command পাঠানো হয় না।
      // FAIL_SAFE is terminal until an operator/controller recovery action:
      // do not keep re-issuing commands to a controller that is not
      // responding (that would spam both the controller and the audit log).
      audits.push({
        eventType: 'FAIL_SAFE_ENTERED',
        details:
          'Junction is FAIL_SAFE: desired state is ALL_RED and no further commands are issued until RETURN_TO_AUTOMATIC recovery re-issues the fail-safe command and the controller ACKs it',
      });
      return;
    }
    // DEGRADED: command the safe state once; if this command is ACKed the
    // junction recovers, if it times out the junction escalates to FAIL_SAFE.
    const command: PendingCommand = {
      id: ++state.commandSeq,
      sentAt: now,
      deadline: now + this.config.ackTimeoutMs,
      signals: { ...next },
    };
    state.pendingCommand = command;
    audits.push({
      eventType: 'SIGNAL_COMMAND_SENT',
      details: `Controller command #${command.id} sent: desired signals ${describeSignals(next)} (fail-safe ALL_RED)`,
      metadata: { commandId: command.id, signals: next, failsafe: true },
    });
  }

  private recoverFromDivergence(state: JunctionState, now: number, audits: AuditDraft[]): void {
    const was = state.mode;
    state.divergenceCount = 0;
    state.degradedReason = null;
    state.desiredOverrideAllRed = false;
    const restore =
      state.emergency != null
        ? 'EMERGENCY'
        : state.manual != null && state.manual.expiresAt > now
          ? 'MANUAL'
          : 'AUTOMATIC';
    this.setMode(state, restore, audits, `controller back in sync; recovered from ${was}`);
    audits.push({
      eventType: 'CONTROLLER_RECOVERED',
      details: `Controller state matches desired state again; junction recovered from ${was} to ${restore}`,
    });
    // Restart any timed phase from scratch — never resume a clearance mid-way.
    if (state.phase === 'NS_YELLOW' || state.phase === 'EW_YELLOW') {
      state.phaseEndsAt = now + this.config.yellowMs;
    } else if (state.phase === 'ALL_RED') {
      state.phaseEndsAt = now + this.config.allRedMs;
    }
    // If an emergency or manual hold was waiting out the divergence, start
    // its (safe, clearance-respecting) transition now.
    if (state.emergency && state.emergency.axis !== state.currentGreenAxis) {
      this.beginTransitionTo(state, state.emergency.axis, now, audits, 'emergency resumes after recovery');
    } else if (
      state.mode === 'MANUAL' &&
      state.manual &&
      state.manual.axis !== state.currentGreenAxis
    ) {
      this.beginTransitionTo(state, state.manual.axis, now, audits, 'manual hold resumes after recovery');
    } else {
      this.syncDesired(state, now, audits);
    }
  }

  // ------------------------------------------------------------------ //
  // Telemetry                                                           //
  // ------------------------------------------------------------------ //

  applyTelemetry(
    state: JunctionState,
    input: TelemetryInput,
    now: number,
  ): { outcome: TelemetryOutcome; audits: AuditDraft[] } {
    const audits: AuditDraft[] = [];
    const { direction, vehicleId } = input;

    // Out-of-order protection: a sequence_no at or below the last applied
    // value for this direction is stale and must not mutate the queue again.
    //
    // Late-clear exception: a VEHICLE_CLEARED that is stale by that rule
    // still applies when the vehicle is currently queued AND the clear's
    // sequence_no is newer than the vehicle's own arrival sequence_no —
    // the clear is genuine, just delivered after newer events on the same
    // direction. Rejecting it would strand the vehicle in the queue
    // forever (a phantom vehicle). The direction's lastSequence is NOT
    // advanced for such a clear: the newer events already applied keep
    // their ordering guarantee.
    let lateClear = false;
    // বাংলা নোট: ⭐ duplicate event আটকানোর জায়গা — একই event দুইবার এলে (যেমন network retry)
    // তার sequence number পুরনোটার সমান বা ছোট হয়, তখন সেটা ignore করা হয়।
    // তাই একই গাড়ি কখনো দুইবার count হয় না।
    if (input.sequenceNo <= state.lastSequence[direction]) {
      if (input.kind === 'VEHICLE_CLEARED') {
        const queued = state.queues[direction].find((v) => v.vehicleId === vehicleId);
        lateClear = queued !== undefined && input.sequenceNo > queued.sequenceNo;
      }
      if (!lateClear) {
        audits.push({
          eventType: 'TELEMETRY_STALE_IGNORED',
          direction,
          vehicleId,
          details: `${input.kind} for vehicle ${vehicleId} ignored: sequence_no ${input.sequenceNo} ≤ last applied ${state.lastSequence[direction]} on ${direction}`,
          metadata: { sequenceNo: input.sequenceNo, lastSequence: state.lastSequence[direction] },
        });
        state.updatedAt = now;
        return { outcome: 'STALE_SEQUENCE', audits };
      }
    }
    if (!lateClear) {
      state.lastSequence[direction] = input.sequenceNo;
    }

    if (input.kind === 'VEHICLE_ARRIVED') {
      const queue = state.queues[direction];
      if (queue.some((v) => v.vehicleId === vehicleId)) {
        audits.push({
          eventType: 'TELEMETRY_ARRIVED',
          direction,
          vehicleId,
          details: `Vehicle ${vehicleId} (${input.vehicleType}) reported ARRIVED on ${direction} but is already queued; queue unchanged`,
          metadata: { outcome: 'ALREADY_QUEUED', vehicleType: input.vehicleType },
        });
        state.updatedAt = now;
        return { outcome: 'ALREADY_QUEUED', audits };
      }
      queue.push({
        vehicleId,
        vehicleType: input.vehicleType,
        arrivedAt: now,
        sequenceNo: input.sequenceNo,
      });
      if (state.firstWaitingAt[direction] === null) {
        state.firstWaitingAt[direction] = now;
      }
      audits.push({
        eventType: 'TELEMETRY_ARRIVED',
        direction,
        vehicleId,
        details: `Vehicle ${vehicleId} (${input.vehicleType}) arrived on ${direction}; queue is now ${queue.length}`,
        metadata: { vehicleType: input.vehicleType, queueLength: queue.length },
      });
      if (input.vehicleType === 'EMERGENCY') {
        this.startEmergency(state, direction, vehicleId, now, audits);
      }
      state.updatedAt = now;
      return { outcome: 'APPLIED', audits };
    }

    // VEHICLE_CLEARED
    const queue = state.queues[direction];
    const idx = queue.findIndex((v) => v.vehicleId === vehicleId);
    if (idx === -1) {
      // Queue floor: a clearance for a vehicle that is not queued can never
      // drive the count below zero.
      audits.push({
        eventType: 'TELEMETRY_CLEARED',
        direction,
        vehicleId,
        details: `Vehicle ${vehicleId} reported CLEARED on ${direction} but was not in the queue; queue stays at ${queue.length} (never below 0)`,
        metadata: { outcome: 'NOT_QUEUED' },
      });
      state.updatedAt = now;
      return { outcome: 'NOT_QUEUED', audits };
    }
    const [removed] = queue.splice(idx, 1);
    if (queue.length === 0) state.firstWaitingAt[direction] = null;
    audits.push({
      eventType: 'TELEMETRY_CLEARED',
      direction,
      vehicleId,
      details: `Vehicle ${vehicleId} (${removed.vehicleType}) cleared from ${direction}; queue is now ${queue.length}`,
      metadata: { vehicleType: removed.vehicleType, queueLength: queue.length },
    });
    if (state.emergency && state.emergency.vehicleId === vehicleId) {
      this.endEmergency(state, now, audits, `emergency vehicle ${vehicleId} cleared`);
    }
    state.updatedAt = now;
    return { outcome: 'APPLIED', audits };
  }

  private startEmergency(
    state: JunctionState,
    direction: DirectionName,
    vehicleId: string,
    now: number,
    audits: AuditDraft[],
  ): void {
    const axis = axisOf(direction);
    if (state.mode === 'FAIL_SAFE') {
      audits.push({
        eventType: 'EMERGENCY_BLOCKED',
        direction,
        vehicleId,
        details: `Emergency vehicle ${vehicleId} queued on ${direction}, but junction is FAIL_SAFE; preemption blocked until the controller recovers`,
      });
      return;
    }
    if (state.emergency && state.emergency.vehicleId === vehicleId) return;
    const previousMode =
      state.mode === 'EMERGENCY' && state.emergency
        ? state.emergency.previousMode
        : state.mode === 'DEGRADED'
          ? 'AUTOMATIC'
          : state.mode;
    // বাংলা নোট: ⭐ emergency preemption শুরু — emergency গাড়ি এলে বাকি সব নিয়ম pause হয়ে যায়,
    // কিন্তু safety sequence (YELLOW → ALL_RED → GREEN) কখনো skip হয় না।
    state.emergency = { direction, axis, vehicleId, since: now, previousMode };
    audits.push({
      eventType: 'EMERGENCY_PREEMPTION',
      direction,
      vehicleId,
      details: `EMERGENCY vehicle ${vehicleId} on ${direction}: preempting ${previousMode} mode; safe transition (YELLOW → ALL_RED → GREEN) to ${axis}`,
      metadata: { axis, previousMode },
    });
    if (state.mode !== 'DEGRADED') {
      this.setMode(state, 'EMERGENCY', audits, `emergency vehicle ${vehicleId} on ${direction}`);
      // Emergency preemption ignores the minimum-green rule but ALWAYS uses
      // the mandatory clearance sequence.
      this.beginTransitionTo(state, axis, now, audits, 'emergency preemption');
    }
  }

  private endEmergency(
    state: JunctionState,
    now: number,
    audits: AuditDraft[],
    reason: string,
  ): void {
    if (!state.emergency) return;
    state.emergency = null;
    audits.push({
      eventType: 'EMERGENCY_ENDED',
      details: `Emergency ended (${reason})`,
    });
    if (state.mode === 'EMERGENCY') {
      const restore =
        state.manual && state.manual.expiresAt > now ? 'MANUAL' : 'AUTOMATIC';
      this.setMode(state, restore, audits, `emergency ended; restoring ${restore}`);
      if (restore === 'MANUAL' && state.manual) {
        this.beginTransitionTo(state, state.manual.axis, now, audits, 'manual hold resumes');
      }
    }
  }

  // ------------------------------------------------------------------ //
  // Operator commands                                                   //
  // ------------------------------------------------------------------ //

  applyCommand(
    state: JunctionState,
    command: CommandInput,
    now: number,
  ): { result: CommandResult; audits: AuditDraft[] } {
    const audits: AuditDraft[] = [];

    if (command.type === 'RETURN_TO_AUTOMATIC') {
      audits.push({
        eventType: 'COMMAND_RECEIVED',
        details: 'Operator command RETURN_TO_AUTOMATIC received',
        metadata: { command: command.type },
      });
      state.manual = null;
      if (state.emergency) {
        state.emergency = null;
        audits.push({
          eventType: 'EMERGENCY_ENDED',
          details: 'Emergency hold cleared by RETURN_TO_AUTOMATIC',
        });
      }
      if (state.mode === 'FAIL_SAFE' || state.mode === 'DEGRADED') {
        // Recovery attempt: re-issue the ALL_RED command and wait for ACK.
        state.divergenceCount = 1;
        state.desiredOverrideAllRed = true;
        const next = { ...ALL_RED_SIGNALS };
        state.desired = next;
        const cmd: PendingCommand = {
          id: ++state.commandSeq,
          sentAt: now,
          deadline: now + this.config.ackTimeoutMs,
          signals: { ...next },
        };
        state.pendingCommand = cmd;
        audits.push({
          eventType: 'RECOVERY_ATTEMPTED',
          details: `Recovery attempted from ${state.mode}: ALL_RED command #${cmd.id} re-issued; waiting for controller ACK`,
          metadata: { commandId: cmd.id },
        });
      } else {
        this.setMode(state, 'AUTOMATIC', audits, 'operator returned junction to automatic');
      }
      state.updatedAt = now;
      return { result: { accepted: true }, audits };
    }

    // MANUAL_GREEN_REQUEST
    const direction = command.direction;
    const axis = axisOf(direction);
    audits.push({
      eventType: 'COMMAND_RECEIVED',
      direction,
      details: `Operator command MANUAL_GREEN_REQUEST for ${direction} (${axis}) received`,
      metadata: { command: command.type, direction, axis },
    });
    if (state.mode === 'FAIL_SAFE') {
      const reason =
        'Junction is FAIL_SAFE (controller unreachable); manual commands are rejected until RETURN_TO_AUTOMATIC recovery succeeds';
      audits.push({
        eventType: 'COMMAND_REJECTED',
        direction,
        details: `MANUAL_GREEN_REQUEST for ${direction} rejected: ${reason}`,
        metadata: { command: command.type, reason },
      });
      return { result: { accepted: false, reason }, audits };
    }
    if (state.mode === 'DEGRADED') {
      const reason =
        'Junction is DEGRADED (desired/actual state diverged); manual commands are held until the controller is back in sync';
      audits.push({
        eventType: 'COMMAND_REJECTED',
        direction,
        details: `MANUAL_GREEN_REQUEST for ${direction} rejected: ${reason}`,
        metadata: { command: command.type, reason },
      });
      return { result: { accepted: false, reason }, audits };
    }

    // Arbitration: the latest manual request wins and (re)arms the expiry.
    state.manual = {
      axis,
      direction,
      requestedAt: now,
      expiresAt: now + this.config.manualTimeoutMs,
    };
    audits.push({
      eventType: 'MANUAL_OVERRIDE_SET',
      direction,
      details: `Manual override set: hold ${axis} green (requested for ${direction}); expires in ${Math.round(this.config.manualTimeoutMs / 1000)}s unless refreshed`,
      metadata: { axis, direction, expiresAt: state.manual.expiresAt },
    });
    if (state.mode !== 'EMERGENCY') {
      this.setMode(state, 'MANUAL', audits, `manual green requested for ${direction}`);
      const greenAge = state.greenSince !== null ? now - state.greenSince : Infinity;
      if (greenAge >= this.config.minGreenMs) {
        this.beginTransitionTo(state, axis, now, audits, 'manual override');
      }
      // Otherwise tick() starts the transition as soon as min-green elapses.
    } else {
      audits.push({
        eventType: 'MANUAL_OVERRIDE_QUEUED',
        direction,
        details: `Manual override for ${axis} recorded but EMERGENCY mode has priority; it takes effect when the emergency ends`,
        metadata: { axis },
      });
    }
    state.updatedAt = now;
    return { result: { accepted: true }, audits };
  }

  // ------------------------------------------------------------------ //
  // Controller responses                                                //
  // ------------------------------------------------------------------ //

  applyControllerResponse(
    state: JunctionState,
    response: ControllerResponse,
    now: number,
  ): AuditDraft[] {
    const audits: AuditDraft[] = [];
    switch (response) {
      case 'ACK': {
        const pending = state.pendingCommand;
        if (pending) {
          // The controller response protocol carries no command ID: an
          // ACK is meaningful only as the response to the one command
          // currently outstanding, and the runtime only delivers it
          // while that exact command is still pending (see
          // JunctionRuntime.scheduleControllerAck). It therefore
          // confirms exactly that command's signals — nothing else.
          state.actual = { ...pending.signals };
          state.actualConfirmed = true;
          state.pendingCommand = null;
          audits.push({
            eventType: 'CONTROLLER_ACK',
            details: `Controller ACKed command #${pending.id}; actual signals now ${describeSignals(state.actual)}`,
            metadata: { commandId: pending.id },
          });
        } else {
          // An ACK with no command outstanding (stale, duplicate or
          // spurious) confirms NOTHING: it must never copy desired into
          // actual. Previously this branch set actual = desired, which
          // could fabricate a confirmed physical state — worst in
          // FAIL_SAFE, where desired is ALL_RED with no command pending
          // and a bare ACK would have "confirmed" ALL_RED and triggered
          // recovery on no evidence.
          audits.push({
            eventType: 'CONTROLLER_ACK',
            details:
              'Controller ACK received with no command pending; ignored — an ACK can only confirm the command it answers, so actual signals are unchanged',
          });
        }
        state.lastAckAt = now;
        if (
          (state.mode === 'DEGRADED' || state.mode === 'FAIL_SAFE') &&
          signalsEqual(state.actual, state.desired)
        ) {
          this.recoverFromDivergence(state, now, audits);
        }
        break;
      }
      case 'NACK': {
        const pending = state.pendingCommand;
        audits.push({
          eventType: 'CONTROLLER_NACK',
          details: pending
            ? `Controller NACKed command #${pending.id}; the command was not executed`
            : 'Controller NACK received with no command pending',
          metadata: pending ? { commandId: pending.id } : undefined,
        });
        if (pending) {
          this.enterDegraded(state, now, audits, `controller NACKed command #${pending.id}`);
        }
        break;
      }
      case 'OFFLINE': {
        if (state.controllerOnline) {
          state.controllerOnline = false;
          // The confirmation channel is gone: the last confirmed values
          // stay in `actual`, but they are stale from this moment and
          // are only trusted again after a fresh ACK.
          state.actualConfirmed = false;
          audits.push({
            eventType: 'CONTROLLER_OFFLINE',
            details:
              'Controller reported OFFLINE; it will not ACK commands until it comes back online, and the last confirmed actual signals are now stale (unconfirmed)',
          });
        }
        break;
      }
      case 'ONLINE': {
        if (!state.controllerOnline) {
          state.controllerOnline = true;
          audits.push({
            eventType: 'CONTROLLER_ONLINE',
            details: 'Controller is back ONLINE',
          });
        }
        break;
      }
    }
    state.updatedAt = now;
    return audits;
  }

  // ------------------------------------------------------------------ //
  // Tick: timers, divergence detection, scheduler                      //
  // ------------------------------------------------------------------ //

  tick(state: JunctionState, now: number): AuditDraft[] {
    const audits: AuditDraft[] = [];

    // 1. Controller divergence: a pending command whose deadline passed
    //    without the actual state matching what was commanded.
    const pending = state.pendingCommand;
    if (
      pending &&
      now > pending.deadline &&
      !signalsEqual(state.actual, pending.signals)
    ) {
      this.enterDegraded(
        state,
        now,
        audits,
        `command #${pending.id} timed out after ${this.config.ackTimeoutMs}ms without ACK`,
      );
    }

    // While diverged/fail-safe the phase machine is frozen: the junction is
    // being driven to (or held at) ALL_RED until the controller recovers.
    if (state.mode === 'DEGRADED' || state.mode === 'FAIL_SAFE') {
      state.updatedAt = now;
      return audits;
    }

    // 2. Manual override expiration.
    if (state.manual && now > state.manual.expiresAt) {
      const expired = state.manual;
      state.manual = null;
      audits.push({
        eventType: 'MANUAL_EXPIRED',
        direction: expired.direction,
        details: `Manual override for ${expired.axis} expired after ${Math.round(this.config.manualTimeoutMs / 1000)}s; returning to automatic scheduling`,
        metadata: { axis: expired.axis },
      });
      if (state.mode === 'MANUAL') {
        this.setMode(state, 'AUTOMATIC', audits, 'manual override expired');
      }
    }

    // 3. Emergency safety timeout (vehicle never reported cleared).
    if (
      state.emergency &&
      now - state.emergency.since > this.config.emergencyTimeoutMs
    ) {
      this.endEmergency(
        state,
        now,
        audits,
        `emergency vehicle ${state.emergency.vehicleId} never reported cleared within ${Math.round(this.config.emergencyTimeoutMs / 1000)}s`,
      );
    }

    // 4. Timed phases: YELLOW → ALL_RED → GREEN (the only legal path).
    //    ACK-gating: a timed phase never advances while the controller has
    //    not yet confirmed the current desired signals. Proceeding on an
    //    unconfirmed command could make the physical signals skip a
    //    clearance state entirely; instead the phase waits, and if the
    //    command times out step 1 degrades the junction.
    if (!state.pendingCommand) {
      if (
        (state.phase === 'NS_YELLOW' || state.phase === 'EW_YELLOW') &&
        state.phaseEndsAt !== null &&
        now >= state.phaseEndsAt
      ) {
        this.setPhase(state, 'ALL_RED', now, audits, 'yellow clearance complete');
      }
      if (
        state.phase === 'ALL_RED' &&
        state.phaseEndsAt !== null &&
        now >= state.phaseEndsAt &&
        state.targetAxis !== null
      ) {
        this.setPhase(
          state,
          state.targetAxis === 'NORTH_SOUTH' ? 'NS_GREEN' : 'EW_GREEN',
          now,
          audits,
          'all-red clearance complete; target axis green',
        );
      }
    }

    // 5. Mode-specific green management (only from a stable GREEN phase).
    if (state.phase === 'NS_GREEN' || state.phase === 'EW_GREEN') {
      const greenAge = state.greenSince !== null ? now - state.greenSince : 0;
      if (state.mode === 'EMERGENCY' && state.emergency) {
        if (state.emergency.axis !== state.currentGreenAxis) {
          this.beginTransitionTo(state, state.emergency.axis, now, audits, 'emergency preemption');
        }
      } else if (state.mode === 'MANUAL' && state.manual) {
        if (
          state.manual.axis !== state.currentGreenAxis &&
          greenAge >= this.config.minGreenMs
        ) {
          this.beginTransitionTo(state, state.manual.axis, now, audits, 'manual override');
        }
      } else if (state.mode === 'AUTOMATIC' && greenAge >= this.config.minGreenMs) {
        const current = state.currentGreenAxis;
        const challenger = otherAxis(current);
        const currentScore = this.scoreAxis(state, current, now);
        const challengerScore = this.scoreAxis(state, challenger, now);
        const currentEmpty = this.queueCount(state, current) === 0;
        const challengerWaiting = this.queueCount(state, challenger) > 0;
        const shouldSwitch =
          challengerWaiting &&
          ((currentEmpty && challengerScore > 0) ||
            challengerScore > currentScore + JunctionEngine.SWITCH_HYSTERESIS ||
            greenAge >= this.config.maxGreenMs);
        if (shouldSwitch) {
          audits.push({
            eventType: 'SCHEDULER_DECISION',
            details: `Scheduler switching green ${current} → ${challenger}: score ${currentScore.toFixed(1)} vs ${challengerScore.toFixed(1)}`,
            metadata: { current, challenger, currentScore, challengerScore },
          });
          this.beginTransitionTo(state, challenger, now, audits, 'scheduler decision');
        }
      }
    }

    state.updatedAt = now;
    return audits;
  }

  // ------------------------------------------------------------------ //
  // Crash recovery                                                      //
  // ------------------------------------------------------------------ //

  /**
   * Restart recovery (see README "Crash Recovery Protocol"):
   * - A junction found mid-clearance (YELLOW / ALL_RED) never resumes the
   *   clearance mid-way: it restarts at ALL_RED for the full clearance time
   *   and re-issues its controller command, because the physical state of
   *   the signals during the outage is unknown.
   * - An outstanding un-ACKed command is discarded and re-issued.
   * - DEGRADED / FAIL_SAFE modes persist across the restart.
   */
  recoverAfterRestart(state: JunctionState, now: number): AuditDraft[] {
    const audits: AuditDraft[] = [];
    audits.push({
      eventType: 'SYSTEM_RESTART',
      details: `Server restarted; recovered junction "${state.name}" in mode ${state.mode}, phase ${state.phase}`,
      metadata: { mode: state.mode, phase: state.phase },
    });
    if (state.pendingCommand) {
      state.pendingCommand = null;
      audits.push({
        eventType: 'RECOVERY_COMMAND_DISCARDED',
        details: 'Un-ACKed controller command from before the restart was discarded; a fresh command is issued instead',
      });
    }
    // The physical signals' state during the outage is unknown: whatever
    // `actual` held before the crash is now stale. It stays as the last
    // confirmed values, flagged unconfirmed, until the fresh command
    // issued below is ACKed.
    state.actualConfirmed = false;
    if (state.phase === 'NS_YELLOW' || state.phase === 'EW_YELLOW') {
      state.phase = 'ALL_RED';
      audits.push({
        eventType: 'RECOVERY_PHASE_RESET',
        details: 'Junction was mid-YELLOW at shutdown; clearance restarted from ALL_RED for safety',
      });
    }
    if (state.phase === 'ALL_RED') {
      state.phaseEndsAt = now + this.config.allRedMs;
      if (state.targetAxis === null) state.targetAxis = otherAxis(state.currentGreenAxis);
    }
    // Force a fresh desired-state command so actual state is re-confirmed.
    const desiredNow = state.desiredOverrideAllRed
      ? { ...ALL_RED_SIGNALS }
      : signalsForPhase(state.phase);
    state.desired = desiredNow;
    const command: PendingCommand = {
      id: ++state.commandSeq,
      sentAt: now,
      deadline: now + this.config.ackTimeoutMs,
      signals: { ...desiredNow },
    };
    state.pendingCommand = command;
    audits.push({
      eventType: 'SIGNAL_COMMAND_SENT',
      details: `Controller command #${command.id} sent after restart: desired signals ${describeSignals(desiredNow)}`,
      metadata: { commandId: command.id, signals: desiredNow, afterRestart: true },
    });
    state.updatedAt = now;
    return audits;
  }
}
