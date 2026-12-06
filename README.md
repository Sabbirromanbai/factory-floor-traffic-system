# Factory Floor Traffic & Bay Interlock System — Junction Control (V3)

**CSI Smart Tech — Backend Developer Intern Assessment (V3)**
*Industrial IoT Technical Assessment: Factory Floor Traffic & Bay Interlock System*

A traffic-signal **junction control system** for a factory floor. Four
directions (NORTH / SOUTH / EAST / WEST) are served by one signal state
machine that can never show conflicting greens, ingests vehicle telemetry
idempotently, schedules green time by a documented scoring formula, supports
manual override and emergency preemption, tracks desired-vs-actual signal
state against a (simulated) PLC controller, degrades safely on faults, and
persists everything in PostgreSQL so a restart resumes safely.

The submission package is this repository: **source code + this README +
`API.md`** (standalone API documentation with example requests/responses).

---

## Quick start

Prerequisites: Node.js 20+, a PostgreSQL database.

```bash
# 1. Server
cd server
cp .env.example .env          # set DATABASE_URL to your PostgreSQL
npm install
npx prisma migrate dev        # creates the schema
npm run seed                  # creates the default "Junction A" + sample traffic
npm run dev                   # API on http://localhost:4000

# 2. Operator console (separate terminal)
cd client
npm install
npm run dev                   # http://localhost:5173 (proxies /api -> :4000)
```

There is **no login**: the brief specifies no authentication scheme (see
*Assumptions*). The console opens directly on the live junction view.

### Repository layout

```
server/
  prisma/schema.prisma        # Junction, TelemetryEvent, JunctionAuditLog
  prisma/seed.ts              # default Junction A (seed data, not hardcode)
  src/engine/                 # framework-agnostic domain engine (state machine)
    types.ts                  # pure domain types — no imports from web/DB layers
    engine.ts                 # JunctionEngine: signals, scheduler, modes, faults
  src/services/junctionRuntime.ts
                              # actor serialization, persistence, PLC simulation, tick loop
  src/routes/                 # thin REST transport (validation + status codes)
  src/lib/                    # prisma client, error format, zod validation
client/                       # React + Vite operator console
API.md                        # standalone API documentation
```

---

## 1. Architecture & Concurrency Strategy

### Layering

| Layer | Responsibility | Depends on |
|---|---|---|
| **Domain engine** (`server/src/engine/`) | The signal state machine: phases, queues, scheduler, modes, emergency preemption, divergence detection, restart recovery. Pure TypeScript; time is *injected* into every method (`now` parameter) — no HTTP, no database, no timers. It can be unit-tested by constructing states and stepping time. | nothing |
| **Runtime / service layer** (`junctionRuntime.ts`) | Owns live engine instances, serializes work, persists snapshots + audit + telemetry transactionally, runs the tick loop, simulates the PLC controller. | engine, Prisma |
| **REST transport** (`routes/`) | Payload validation (zod), HTTP status codes, the central error format. No business rules, no timers, no blocking calls. | runtime |
| **Controller Adapter** | The simulated PLC inside the runtime: it "receives" each desired-state command and ACKs it after a short delay. Faults (NACK / OFFLINE / delayed ACK) are injected through `POST /api/controller/ack` so the divergence paths can be exercised from the console. A real deployment would replace this adapter with a Modbus/OPC-UA client without touching the engine. | engine (via runtime) |
| **Operator console** (React) | Live view + simulation panel; polls the API every second. | REST API |

### Concurrency strategy

The state machine is **single-writer per junction**, implemented as an
**actor model**: every operation on a junction — telemetry event, operator
command, controller response, timer tick — is funnelled through a
per-junction promise chain (`enqueue()` in `junctionRuntime.ts`) and applied
strictly one at a time. Consequences:

- Two events arriving in the same millisecond cannot interleave inside the
  engine; queue counts, sequence checks and dedupe are race-free.
- The idempotency check (`event_id` lookup) happens *inside* the serialized
  section, so a duplicate delivered concurrently is still applied once
  (verified: 8 concurrent copies of one event → 1 applied, 7 duplicates).
- Different junctions have independent chains and run in parallel.
- Engine mutations, their audit entries and the telemetry record are written
  in **one database transaction**, so the persisted snapshot can never be
  ahead of (or behind) the audit log.
- **Persistence failure strategy (clone-and-commit):** because the engine
  mutates state in place, the runtime snapshots the last committed state
  before each mutation (`structuredClone` — the state is plain JSON-shaped
  data) and **rolls the in-memory state back to that snapshot if the
  database transaction fails**. The runtime therefore never operates on an
  uncommitted state, a failed telemetry event can be retried without
  duplicating its effect, and memory can never silently diverge from
  PostgreSQL. (Verified by failure-injection tests — see §5.)

Timers: a single `setInterval` (200 ms) drives `engine.tick()` for all
junctions — phase timing, scheduler decisions, manual/emergency expiry and
ACK-timeout detection all happen there, **never inside an HTTP handler**.

### Safety invariants (enforced by construction, verified by tests)

1. **No conflicting greens.** Signals are *derived from a single phase
   variable* (NS_GREEN / NS_YELLOW / ALL_RED / EW_YELLOW / EW_GREEN). There
   is no code path that can set NORTH green and EAST green independently, so
   the N+S and E+W axes can never be green at the same time — in desired
   state or, because actual state only changes by ACKed commands, in actual
   state either.
2. **Clearance sequence only.** The phase graph is
   `GREEN → YELLOW (5 s) → ALL_RED (2 s) → GREEN`. Retargeting mid-clearance
   only changes the *target* axis; the sequence never short-circuits.
3. **No direct state writes.** The API exposes intents only
   (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, telemetry events,
   controller responses). There is no endpoint that sets a signal or a mode
   directly — an attempted raw write is rejected (`400`/`404`, verified).
4. **Desired vs actual.** Every desired change is issued as a numbered
   controller *command* with a deadline. Actual state changes only when the
   controller ACKs that exact command. Additionally, **timed phases do not
   advance while a command is unconfirmed** (ACK-gating), so the physical
   signals can never skip a clearance state even if the controller is slow.
   Actual state is also *labelled* truthfully: `actualConfirmed` is true
   only while the displayed actual values are backed by an ACK — after a
   restart, divergence, OFFLINE transition or FAIL_SAFE fallback the
   values are the last confirmed ones, flagged **UNCONFIRMED** until a
   fresh ACK re-confirms them, and an ACK with no command outstanding
   confirms nothing.
5. **Queues never go below zero** — a clearance for a vehicle that is not
   queued is recorded as `NOT_QUEUED` and changes nothing.

---

## 2. Scheduling & State Machine

### Phases and transitions

```
NS_GREEN ──▶ NS_YELLOW ──▶ ALL_RED ──▶ EW_GREEN ──▶ EW_YELLOW ──▶ ALL_RED ──▶ NS_GREEN …
   (5 s yellow, 2 s all-red; green held between MIN_GREEN and MAX_GREEN)
```

Transition rules:

- A green axis is held at least **MIN_GREEN (8 s)** before any switch.
- A switch is triggered by the scheduler score (below), by an emergency, by
  a manual request, or when **MAX_GREEN (30 s)** is reached with traffic
  waiting on the other axis.
- If both axes are empty, the junction simply stays on the current green.

### Scheduling formula (brief §3B)

For each axis, over all vehicles queued on its two directions:

```
score(axis) = 3 × queueCount
            + Σ priorityWeight(vehicle)     EMERGENCY 40 · TRUCK 10 · FORKLIFT 6 · EMPLOYEE_VEHICLE 3
            + oldestWaitSeconds
            + starvationBonus
starvationBonus = 2 × max(0, oldestWaitSeconds − 30 s)
```

This is the brief's *Queue Size + Vehicle Priority + Wait Time + Starvation
Protection* made concrete: queue size and priority are weighted sums, wait
time enters linearly, and once the oldest vehicle has waited past the 30 s
starvation threshold its bonus grows at double rate, so a low-priority axis
can never starve. The scheduler switches only when the challenger beats the
incumbent by more than a **hysteresis of 5 points** (prevents flapping),
when the incumbent's queue is empty, or at MAX_GREEN. Every switch decision
is written to the audit log (`SCHEDULER_DECISION`) with both scores.

### Modes

| Mode | Meaning |
|---|---|
| `AUTOMATIC` | Scheduler controls the junction. |
| `MANUAL` | An operator holds one axis green (until expiry or return). |
| `EMERGENCY` | An EMERGENCY vehicle is being served with priority. |
| `DEGRADED` | Desired ≠ actual (NACK or ACK timeout). Desired state forced to ALL_RED until the controller confirms it. |
| `FAIL_SAFE` | Second consecutive divergence. Desired ALL_RED latched; normal commands refused until an operator returns the junction to AUTOMATIC with a healthy controller. |

### Emergency preemption

A `VEHICLE_ARRIVED` with `vehicle_type = EMERGENCY` switches the junction to
EMERGENCY mode and starts a **safe** transition to the emergency's axis —
through YELLOW → ALL_RED, never directly. When the emergency vehicle is
cleared (or after the 45 s emergency timeout), the junction returns to the
mode it came from (AUTOMATIC, or MANUAL if a hold is still unexpired).

### Command arbitration policy (brief §4)

- **Conflicting manual commands:** the *latest* `MANUAL_GREEN_REQUEST` wins.
  If a clearance is already running, the request simply retargets it.
- **EMERGENCY during MANUAL:** emergency always wins — it preempts
  immediately (safe sequence). The manual hold is *not* cancelled; if it is
  still unexpired when the emergency ends, MANUAL resumes.
- **Manual expiration:** a manual hold expires after **60 s**
  (`MANUAL_TIMEOUT_MS`) unless refreshed by a new request; expiry returns
  the junction to AUTOMATIC and is audit-logged (`MANUAL_EXPIRED`).
- **In DEGRADED:** new green requests are refused (`409 COMMAND_REJECTED`);
  `RETURN_TO_AUTOMATIC` is accepted as a recovery attempt.
- **In FAIL_SAFE:** everything except `RETURN_TO_AUTOMATIC` is refused.
  Emergency arrivals are logged (`EMERGENCY_BLOCKED`) but cannot force a
  green — safety state outranks traffic priority.
- **Divergence handling:** first NACK/timeout → DEGRADED + ALL_RED command;
  when that command is ACKed, the junction recovers to its previous mode.
  A second consecutive divergence → FAIL_SAFE.

### Telemetry rules (brief §3A)

- Payloads are validated field-by-field; malformed events get `400`.
- **Idempotent:** `event_id` is unique; a redelivery returns
  `200 {status:"DUPLICATE"}` and is never applied twice (also recorded in
  the audit log).
- **Out-of-order:** `sequence_no` is tracked per direction; an event whose
  sequence is not newer than the last applied one returns
  `STALE_SEQUENCE` and mutates nothing. A sequence gap is tolerated (the
  newer event applies) because factory sensors on lossy links may drop
  packets — the stale check, not gap-freedom, is what protects the queues.
- A vehicle already queued cannot arrive twice (`ALREADY_QUEUED`); clearing
  a vehicle that is not queued is a safe no-op (`NOT_QUEUED`).

---

## 3. Crash Recovery Protocol

Persistence: after **every** engine mutation, the junction's full engine
snapshot (phase, mode, queues, per-direction sequence numbers, manual /
emergency holds, pending command), the audit entries and the telemetry
record are written to PostgreSQL in a single transaction. The audit log is
append-only — nothing ever updates or deletes it.

On startup, each junction is recovered by `engine.recoverAfterRestart()`:

0. **The persisted snapshot is validated first** (structure, valid
   phase/mode/signal values, per-direction queues, no conflicting
   greens, plus cross-field consistency: desired↔phase, pending
   command↔desired, queue sequence integrity, hold axis↔direction, and
   divergence bookkeeping). A snapshot that fails validation is **never
   resumed**: the junction is forced to a FAIL_SAFE (ALL_RED) fallback
   with a fresh controller command for re-confirmation, and the
   decision is audited (`RECOVERY_STATE_INVALID`). The fallback's
   ALL_RED `actual` values are flagged **UNCONFIRMED**
   (`actualConfirmed = false`) — they are the fail-safe working
   assumption, not a confirmed physical state — until that command is
   ACKed. Recovery is deterministic and idempotent.
1. A `SYSTEM_RESTART` audit entry records the recovered mode and phase.
2. **An un-ACKed command from before the crash is discarded**
   (`RECOVERY_COMMAND_DISCARDED`) — it may or may not have reached the PLC,
   so it is never trusted; the current desired state is **re-issued as a
   fresh command** and re-confirmed by the controller.
3. **Mid-transition crashes:** a junction found in YELLOW is reset to
   ALL_RED for the *full* clearance time (`RECOVERY_PHASE_RESET`) — the
   physical signals' state during the outage is unknown, so clearance
   restarts from the safest state rather than resuming mid-way.
4. Queues, mode (including latched DEGRADED / FAIL_SAFE), holds and audit
   history survive unchanged. A controller left OFFLINE stays offline
   across the restart (a dead PLC does not resurrect because the server
   rebooted) until an operator brings it ONLINE.
5. Recovery from FAIL_SAFE after a restart follows the normal operator
   path: controller ONLINE → `RETURN_TO_AUTOMATIC` → the fail-safe state
   is re-confirmed by ACK → normal operation resumes.

This protocol was verified live: the server was killed while Junction A was
mid-YELLOW with an unacknowledged command pending; after restart the
junction had reset to ALL_RED, the discarded/re-issued command flow and a
second junction's queues (3 NORTH / 1 EAST) were intact, and the documented
recovery path restored AUTOMATIC with desired = actual.

---

## 4. Assumptions / Questions / Requirement Issues

1. **Authentication is not specified** in the brief, so the API and console
   have no login. Adding an operator role check would slot into the route
   layer without touching the engine. *(Question for CSI: is auth expected
   for the console in production?)*
2. **Event kind field name:** the brief names the events
   `VEHICLE_ARRIVED` / `VEHICLE_CLEARED` but does not name the JSON field
   that carries the kind. The API accepts it as `type` **or** `event_type`.
3. **Direction field:** the brief's telemetry field list does not include a
   direction, yet queues are inherently per-direction. The API therefore
   requires `direction` (NORTH/SOUTH/EAST/WEST) on telemetry events.
   *(Requirement issue — flagged rather than silently guessed.)*
4. **`junction_id` is optional** on telemetry: when omitted, the event goes
   to the first (default) junction, which is Junction A in a fresh install.
   Junctions are never hardcoded — Junction A is ordinary seed data and any
   junction can be created via `POST /api/junctions`.
5. **ALL_RED is modelled as a phase**, not a fourth lamp state, matching the
   brief's clearance description (`GREEN → YELLOW (5s) → ALL_RED (2s) →
   GREEN`).
6. **Timings are configuration**, with the brief's values as defaults
   (YELLOW 5 s, ALL_RED 2 s). Assumed supporting values: MIN_GREEN 8 s,
   MAX_GREEN 30 s, ACK timeout 3 s, manual hold 60 s, emergency timeout
   45 s, simulated controller ACK delay 250 ms. All are environment
   variables so tests/demos can scale time without changing logic.
7. **"Bay" in the title:** the V3 document's functional content specifies
   the junction/signal system only; no separate bay-allocation rules are
   given, so none were invented. The interlock *is* the bay-safety
   mechanism: conflicting movements can never be green together.
8. **Real-time transport:** the brief allows polling; the console polls
   every 1 s. No websockets were implemented.
9. The scheduling formula's weights (3 × queue, 40/10/6/3 priority, 2 ×
   starvation rate, 30 s threshold, hysteresis 5) are our concrete
   instantiation of the brief's four named components, documented in §2 so
   they can be judged and tuned.
10. **Late clearances:** a `VEHICLE_CLEARED` whose `sequence_no` is older
    than the direction's last applied sequence still applies when the
    vehicle is currently queued and the sequence is newer than that
    vehicle's arrival sequence — otherwise a late sensor report would
    strand the vehicle in the queue forever; all other stale events are
    rejected as `STALE_SEQUENCE` as documented in §2.

---

## 5. Implementation Status & Next Steps

### Safety audit fixes (2026-12-06)

A full safety audit (Phases 0–10) was performed after the initial build.
Three verified defects were found by writing failing tests first, then
fixed minimally:

1. **ACK-after-OFFLINE race (critical).** The simulated controller's ACK
   timer did not re-check controller status when it fired: a command
   issued while ONLINE could be "confirmed" after the controller went
   OFFLINE, falsely marking unexecuted signals as the physical (actual)
   state. **Fix:** the response callback now verifies the controller is
   still ONLINE and the exact command is still pending before applying;
   the pending command is reconciled by re-scheduling its confirmation
   when the controller returns ONLINE.
2. **DB-failure divergence (critical).** The runtime mutated in-memory
   state before persisting; a failed transaction left memory ahead of
   PostgreSQL, and a later successful write would silently commit the
   failed operation's effects. **Fix:** clone-and-commit rollback around
   every mutation (see §1).
3. **Unvalidated recovery.** A corrupt or incomplete persisted snapshot
   would be resumed unchecked. **Fix:** structural + safety validation
   on startup with a FAIL_SAFE fallback (see §3).
4. **Unconfirmed physical state reported as fact (follow-up fix).**
   Three paths could present signal values as the confirmed physical
   state without a controller ACK: the FAIL_SAFE fallback assigned
   `actual = ALL_RED` at construction; an ACK received with **no
   command pending** copied `desired` into `actual` (in FAIL_SAFE that
   fabricated an ALL_RED confirmation and triggered recovery on no
   evidence); and restart recovery kept the pre-crash `actual` without
   marking it stale. **Fix:** the state model now carries
   `actualConfirmed`. `actual` holds the last confirmed values and is
   flagged unconfirmed after a restart, a divergence (timeout/NACK),
   an OFFLINE transition, or fallback recovery; only the ACK of the
   exact pending command sets it again. A bare ACK is audited and
   ignored. The API exposes `actualConfirmed` / `actualStatus`, and
   `inSync` now requires confirmation as well as matching values; the
   console shows **UNCONFIRMED** instead of IN SYNC/DIVERGED while
   unconfirmed. Snapshot validation was also strengthened with the
   engine's cross-field invariants (desired↔phase, pending
   command↔desired, queue sequence integrity, hold axis↔direction,
   mode↔override↔reason). **Open protocol question:** the controller
   response protocol carries no command ID, so an ACK can only be tied
   to the outstanding command by the runtime's scheduling discipline
   (exact pending-ID + ONLINE checks); a real PLC protocol should echo
   the command/sequence ID so the tie can be verified on the wire.

### Automated test suite (added by the safety audit)

The engine's pure design is now covered by a real automated suite
(Vitest; the project previously had no test framework — Vitest was
chosen as a lightweight TypeScript-native runner with deterministic
fake timers and module mocking for Prisma failure injection):

```bash
cd server && npm test        # vitest run
```

| Suite | Covers | Tests |
|---|---|---|
| `tests/engine` | State machine, clearance boundaries (before/at/after deadlines, stalled-loop), desired-vs-actual, telemetry integrity, scheduler formula/fairness/starvation, emergency & manual arbitration, engine-level recovery | 35 |
| `tests/engine/actualConfirmation` | Confirmation semantics: ACK confirms only the pending command, bare ACK in FAIL_SAFE confirms nothing, duplicate ACK, NACK/timeout/OFFLINE unconfirming, restart re-confirmation, commanded FAIL_SAFE recovery | 9 |
| `tests/runtime/ackRace` | ACK/NACK, OFFLINE-before-ACK, delayed ACK after timeout, superseded/unknown commands, ONLINE recovery, sequential commands, shutdown with pending timers | 9 |
| `tests/runtime/actualConfirmation` | API-view truthfulness: FAIL_SAFE fallback, restart recovery and OFFLINE report actual as UNCONFIRMED (never in sync) until an ACK re-confirms | 4 |
| `tests/runtime/recoveredStateValidation` | Persisted-snapshot validation: structure, cross-field invariants, genuine engine-produced states (AUTOMATIC/DEGRADED/FAIL_SAFE/recovered/queued) accepted | 18 |
| `tests/runtime/persistence` | DB failure injection at every persistence point (telemetry, command, ACK, OFFLINE, tick, recovery, audit write, telemetry insert) with rollback + safe-retry assertions | 8 |
| `tests/runtime/concurrency` | Concurrent bursts, 8× duplicate storm, mixed operations, chain resilience after an exception, two junctions in parallel | 5 |
| `tests/recovery` | Restart recovery at 8 crash points (GREEN, YELLOW + pending command, emergency, manual, FAIL_SAFE, corrupt state, unsafe state, idempotency) | 8 |
| `tests/api` | HTTP contract: validation 400s, duplicate telemetry, raw-write rejection, missing junction 404, controller simulation, history filters | 13 |
| **Total** | | **109 passing** |

Runtime/API/recovery suites run against a faithful in-memory Prisma
fake (lazy ops, staged atomic transactions, failure injection at exact
op indexes, clone-on-read/write). Reusable invariant assertions
(no conflicting greens, valid signal combinations, queue consistency)
run after transitions throughout the suites. The audit additionally
re-verified the real stack end-to-end: PostgreSQL 16 was installed,
`prisma migrate deploy` applied cleanly to a fresh database, the server
booted against it, telemetry apply/duplicate and OFFLINE/ONLINE behaved
as specified, and a real kill-and-restart cycle recovered the junction
with its queue intact and a `SYSTEM_RESTART` audit entry.

### Implemented and verified (scripted HTTP smoke tests against real PostgreSQL, plus the automated suite above)

| Area | Status | Evidence |
|---|---|---|
| Signal state machine, phases, clearance timing | ✅ | 97-sample live trace: only legal transitions, zero conflicting greens (desired & actual) |
| Telemetry: validation, dedupe, stale-sequence, queue floor | ✅ | 21/21 checks incl. 4 malformed variants → 400 |
| Scheduler scoring + decisions audit | ✅ | Switch to the waiting axis observed; `SCHEDULER_DECISION` carries both scores |
| Emergency preemption (safe sequence) | ✅ | EMERGENCY mode → axis green via YELLOW → ALL_RED → back to AUTOMATIC |
| Manual commands + arbitration + expiry | ✅ | 13/13 checks: expiry at the configured timeout, emergency-over-manual, latest-wins |
| Controller ACK/NACK/OFFLINE/DELAYED_ACK → DEGRADED/FAIL_SAFE | ✅ | All five responses exercised; FAIL_SAFE rejects commands with 409; recovery verified |
| Concurrency (actor model) | ✅ | 5-event concurrent burst + 8× duplicate storm: no lost updates, no negative queues |
| Dynamic junctions | ✅ | Junction B created via API, operated independently; duplicate name → 409 |
| Audit history + filters | ✅ | eventType / direction / mode filters + pagination verified against 267 entries |
| Crash recovery | ✅ | Kill mid-transition → restart → state, queues, audit intact; recovery path verified |
| Operator console | ✅ | Live view (desired vs actual, queues, mode, controller), simulation panel, stress-test button, history filters, junction create/switch, offline/error banners |

### Honest limitations

- The PLC is **simulated** (by design — the brief asks for a Controller
  Adapter simulating a PLC). No real hardware protocol is implemented,
  and **physical PLC recovery has not been verified** — only the
  simulated controller's behaviour. After a restart, the physical signal
  state is treated as unknown until the re-issued command is ACKed; a
  real controller protocol that cannot report its physical state would
  keep that limitation. The state model represents this explicitly via
  `actualConfirmed` (the same flag covers divergences, OFFLINE
  transitions and FAIL_SAFE fallback recovery), but only a real
  controller that can report or verifiably ACK its physical outputs
  can close the gap on hardware.
- No authentication/authorization (brief silent — see Assumptions).
- **Timing source:** the runtime passes wall-clock epoch milliseconds
  (`Date.now()`) into the engine. Clearance durations are enforced as
  minimums from the moment a phase is entered and a tick advances at
  most one phase step, so a stalled event loop can delay a transition
  but can never skip a clearance (verified by test). A monotonic clock
  source is a production hardening item.
- Single-server deployment; the per-junction actor (promise chain) lives
  in **one process** — it provides no cross-process or distributed
  locking. A multi-instance deployment would need the serialization
  moved into the database (e.g. row locks / advisory locks per junction).
- When two EMERGENCY vehicles are active at once, the **latest**
  emergency holds the preemption (the earlier vehicle stays queued with
  its priority weight); this arbitration choice is deliberate and
  covered by a test.

### Next steps (if this were going to production)

1. Real controller adapter (Modbus TCP / OPC-UA) behind the existing
   adapter boundary; hardware-in-the-loop tests.
2. Auth + roles for the console/API; TLS; rate limiting on telemetry.
3. SSE/websocket push instead of polling; corridor coordination between
   neighbouring junctions.
4. Property-based invariant fuzzing on top of the existing unit suite
   (random event streams asserting the safety invariants continuously).
5. Metrics/alerting on divergence counts and ACK latency.

---

## 6. AI / Tool Usage

This project was built with AI assistance, as the brief's mandatory section
anticipates:

- **AI tools used: OpenCode and ChatGPT.**
  - **OpenCode** — AI coding assistant used during development for code
    drafting, debugging and refactoring assistance, under the candidate's
    direction.
  - **ChatGPT** — used for architecture discussion, problem-solving and
    documentation drafting assistance.

  All design decisions (axis/phase model, actor serialization, scoring
  weights, arbitration and recovery policies) were reviewed against the
  brief, and every behaviour claimed in this README was verified with live
  tests against the running system before being written down.
- **Stack:** TypeScript, Express, Prisma, PostgreSQL, React, Vite, zod.
- **Verification tooling:** scripted Node.js HTTP smoke-test suites run
  against the real server + database (queue/dedupe/sequence rules,
  invariant sampling, scheduler/emergency/arbitration flows, controller
  fault injection, concurrent bursts, kill-and-restart recovery).

---

## API summary

Full documentation with examples: **[API.md](./API.md)**.

| Method & path | Purpose |
|---|---|
| `POST /api/junctions` | Create a junction dynamically |
| `GET /api/junctions` | List junctions with full live state |
| `GET /api/junctions/:id` | One junction's live state (desired vs actual, queues, scores, controller) |
| `POST /api/telemetry/events` | Ingest `VEHICLE_ARRIVED` / `VEHICLE_CLEARED` (idempotent) |
| `POST /api/junctions/:id/commands` | Operator intents: `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC` |
| `POST /api/controller/ack` | Controller simulation: `ACK`, `NACK`, `OFFLINE`, `ONLINE`, `DELAYED_ACK` |
| `GET /api/junctions/:id/history` | Filterable audit log (`eventType`, `direction`, `mode`, `limit`, `offset`) |

### Database schema (summary)

- **Junction** — `id`, unique `name`, denormalized `mode` / `phase` /
  `controllerStatus` for querying, and the full engine snapshot as JSON
  (single source of truth for state-machine internals).
- **TelemetryEvent** — one row per received event; `eventId` UNIQUE (the
  idempotency key), vehicle, type, direction, `sequenceNo`, timestamp,
  recorded outcome.
- **JunctionAuditLog** — append-only: `eventType`, `direction`, `mode` at
  write time, `vehicleId`, human-readable `details`, JSON `metadata`,
  timestamps. No update/delete paths exist.

### Environment variables (server)

`DATABASE_URL`, `PORT` (4000), and the optional timing overrides listed in
§4.6 (`YELLOW_MS`, `ALL_RED_MS`, `MIN_GREEN_MS`, `MAX_GREEN_MS`,
`ACK_TIMEOUT_MS`, `MANUAL_TIMEOUT_MS`, `EMERGENCY_TIMEOUT_MS`,
`STARVATION_THRESHOLD_S`, `CONTROLLER_ACK_DELAY_MS`, `TICK_INTERVAL_MS`).
