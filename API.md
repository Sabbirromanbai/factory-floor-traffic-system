# API Documentation — Junction Control System (V3)

Base URL: `http://localhost:4000`
Content type: `application/json` for all requests and responses.
Authentication: none (the brief specifies no auth scheme — see README §4).

## Error format

Every error response uses one shape:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Human-readable explanation",
    "details": { "...": "field-level issues, when applicable" }
  }
}
```

Common codes: `VALIDATION_ERROR` (400), `NOT_FOUND` (404),
`CONFLICT` (409), `COMMAND_REJECTED` (409).

---

## 1. Junctions

### POST /api/junctions — create a junction dynamically

Junctions are never hardcoded; "Junction A" in a fresh install is just seed
data created through the same engine path.

Request:

```json
{ "name": "Junction B" }
```

Response `201 Created` — the new junction's live state view (shape as in
GET /api/junctions/:id below). A duplicate name returns `409 CONFLICT`.

### GET /api/junctions — list junctions with live state

Response `200`: an array of state views.

### GET /api/junctions/:id — one junction's live state

Response `200`:

```json
{
  "id": 1,
  "name": "Junction A",
  "mode": "AUTOMATIC",
  "phase": "NS_GREEN",
  "currentGreenAxis": "NORTH_SOUTH",
  "targetAxis": null,
  "phaseEndsAt": null,
  "desiredSignals": { "NORTH": "GREEN", "SOUTH": "GREEN", "EAST": "RED", "WEST": "RED" },
  "actualSignals":  { "NORTH": "GREEN", "SOUTH": "GREEN", "EAST": "RED", "WEST": "RED" },
  "actualConfirmed": true,
  "actualStatus": "CONFIRMED",
  "inSync": true,
  "directions": [
    {
      "direction": "NORTH",
      "desiredSignal": "GREEN",
      "actualSignal": "GREEN",
      "queueCount": 2,
      "vehicles": [
        { "vehicleId": "TRK-101", "vehicleType": "TRUCK", "waitingSeconds": 34 }
      ],
      "waitingSeconds": 34
    }
  ],
  "scores": { "NORTH_SOUTH": 62.5, "EAST_WEST": 52.5 },
  "controller": {
    "status": "ONLINE",
    "pendingCommand": null,
    "lastAckAt": "2026-12-06T09:41:03.644Z"
  },
  "manual": null,
  "emergency": null,
  "degradedReason": null,
  "updatedAt": "2026-12-06T09:41:03.900Z"
}
```

Notes:

- `desiredSignals` is what the state machine wants; `actualSignals` is the
  last state the controller confirmed. They differ while a command is
  awaiting ACK (`controller.pendingCommand` non-null) or during a fault.
- `actualConfirmed` / `actualStatus` say whether `actualSignals` may be
  trusted as the CURRENT physical state. After a server restart, a
  divergence (ACK timeout / NACK), an OFFLINE transition, or FAIL_SAFE
  fallback recovery, the values are the last confirmed ones but flagged
  `UNCONFIRMED` until a fresh ACK re-confirms them — matching values
  alone do not make them current. `inSync` is true only when the values
  match `desiredSignals` AND are confirmed.
- `manual` (when active): `{ "axis", "direction", "expiresAt" }`.
- `emergency` (when active): `{ "direction", "vehicleId", "since" }`.
- `degradedReason` explains the current DEGRADED / FAIL_SAFE state.

---

## 2. Telemetry

### POST /api/telemetry/events — ingest a vehicle event

Request:

```json
{
  "event_id": "3f6b0f52-9d4a-4c1e-9f2a-1a2b3c4d5e6f",
  "junction_id": 1,
  "vehicle_id": "TRK-101",
  "vehicle_type": "TRUCK",
  "direction": "NORTH",
  "sequence_no": 42,
  "timestamp": "2026-12-06T09:41:00.000Z",
  "type": "VEHICLE_ARRIVED"
}
```

Fields:

| Field | Required | Notes |
|---|---|---|
| `event_id` | yes | Unique per event — the idempotency key. |
| `junction_id` | no | Defaults to the first junction. |
| `vehicle_id` | yes | Sensor/operator-assigned vehicle identifier. |
| `vehicle_type` | yes | `EMERGENCY` > `TRUCK` > `FORKLIFT` > `EMPLOYEE_VEHICLE` (priority order). |
| `direction` | yes | `NORTH` / `SOUTH` / `EAST` / `WEST`. |
| `sequence_no` | yes | Per-direction sequence; must be newer than the last applied value. |
| `timestamp` | yes | ISO-8601 event time. |
| `type` | yes* | `VEHICLE_ARRIVED` or `VEHICLE_CLEARED`. *Also accepted as `event_type`. |

Responses:

| Case | Status | Body |
|---|---|---|
| Applied | `201` | `{ "status": "APPLIED", "junction": { ...state view } }` |
| Duplicate `event_id` (idempotent redelivery) | `200` | `{ "status": "DUPLICATE", ... }` |
| Stale `sequence_no` | `200` | `{ "status": "STALE_SEQUENCE", ... }` |
| Vehicle already in that queue (arrival) | `200` | `{ "status": "ALREADY_QUEUED", ... }` |
| Vehicle not queued (clearance) | `200` | `{ "status": "NOT_QUEUED", ... }` |
| Malformed payload | `400` | error object with field details |
| Unknown junction | `404` | error object |

Non-`APPLIED` 200 outcomes are deliberate: the delivery itself succeeded
and was recorded in the audit log; the outcome field says what the engine
did with it. Queues can never go below zero.

---

## 3. Operator commands

### POST /api/junctions/:id/commands — send an intent (never a raw state write)

Manual green request:

```json
{ "type": "MANUAL_GREEN_REQUEST", "direction": "EAST" }
```

Return to automatic:

```json
{ "type": "RETURN_TO_AUTOMATIC" }
```

Responses:

| Case | Status | Body |
|---|---|---|
| Accepted | `202` | `{ "accepted": true, "junction": { ...state view } }` |
| Rejected by the state machine (e.g. green request in FAIL_SAFE) | `409` | error object, `code: "COMMAND_REJECTED"`, message explains why |
| Unknown command type / raw state write attempt | `400` | error object |

Arbitration (full policy in README §2): latest manual request wins;
EMERGENCY preempts MANUAL and the hold resumes afterwards if unexpired;
manual holds expire after 60 s; in FAIL_SAFE only `RETURN_TO_AUTOMATIC`
is accepted.

---

## 4. Controller simulation

### POST /api/controller/ack — drive the simulated PLC

```json
{ "junction_id": 1, "response": "ACK" }
```

| `response` | Effect |
|---|---|
| `ACK` | ACK the pending command now (or no-op note if none pending). |
| `NACK` | NACK the pending command; if none is pending, the *next* command is NACKed. A NACK counts as a divergence → DEGRADED. |
| `OFFLINE` | Controller stops responding; subsequent commands time out → DEGRADED → FAIL_SAFE. Persists across server restarts until ONLINE. |
| `ONLINE` | Controller responds again (healthy ACK after ~250 ms). |
| `DELAYED_ACK` | The next ACK is delayed by `delay_ms` (default 5000) — used to demonstrate ACK-timeout handling. |

Optional fields: `junction_id` (defaults to the first junction),
`delay_ms` (for `DELAYED_ACK`).

Response `200`: the junction's state view after the response was applied.

**ACK/OFFLINE race semantics (safety-audit fix, 2026-12-06):** every
simulated response is bound to the exact command id it was scheduled for.
A response is applied only if that command is still pending **and** the
controller is still ONLINE at the moment the response fires. An ACK that
was scheduled before an `OFFLINE` therefore does **not** confirm the
command — the command stays pending and is re-scheduled for confirmation
when the controller returns `ONLINE`. A response for a superseded or
unknown command is ignored. A command timeout is never treated as
success: it is a divergence (DEGRADED, then FAIL_SAFE).

**Confirmation semantics (follow-up fix, 2026-12-06):** an ACK confirms
*only* the command it answers. An ACK received with no command pending
(stale, duplicate or spurious) is audited and ignored — it never copies
`desiredSignals` into `actualSignals`. The response protocol carries no
command ID, so the binding above is enforced by the runtime's
scheduling discipline (exact pending-ID + ONLINE checks); a production
PLC protocol should echo the command/sequence ID so the tie can be
verified on the wire. Whenever confirmation is lost or in doubt —
restart, divergence, OFFLINE, FAIL_SAFE fallback — the state view
reports `actualStatus: "UNCONFIRMED"` with the last confirmed values
until a fresh ACK restores `CONFIRMED`.

---

## 5. Audit history

### GET /api/junctions/:id/history — filterable, immutable audit log

Query parameters:

| Param | Notes |
|---|---|
| `eventType` | Exact event type, e.g. `TELEMETRY_ARRIVED`, `SCHEDULER_DECISION`, `DIVERGENCE_DETECTED` |
| `direction` | `NORTH` / `SOUTH` / `EAST` / `WEST` |
| `mode` | Mode recorded on the entry: `AUTOMATIC` / `MANUAL` / `EMERGENCY` / `DEGRADED` / `FAIL_SAFE` |
| `limit` | Page size, default 100, max 500 |
| `offset` | Pagination offset, default 0 |

Response `200`:

```json
{
  "junctionId": 1,
  "total": 267,
  "limit": 100,
  "offset": 0,
  "entries": [
    {
      "id": 281,
      "eventType": "TELEMETRY_ARRIVED",
      "direction": "NORTH",
      "mode": "AUTOMATIC",
      "vehicleId": "TRK-101",
      "details": "Vehicle TRK-101 (TRUCK) arrived on NORTH; queue is now 2",
      "createdAt": "2026-12-06T09:41:00.120Z"
    }
  ]
}
```

The log is append-only: there are no update or delete endpoints.

Event types emitted: `JUNCTION_CREATED`, `TELEMETRY_ARRIVED`,
`TELEMETRY_CLEARED`, `TELEMETRY_DUPLICATE_IGNORED`, `TELEMETRY_STALE_IGNORED`,
`PHASE_CHANGED`, `TRANSITION_RETARGETED`, `SIGNAL_COMMAND_SENT`,
`CONTROLLER_ACK`, `CONTROLLER_NACK`, `CONTROLLER_OFFLINE`,
`CONTROLLER_ONLINE`, `CONTROLLER_FAULT_ARMED`, `CONTROLLER_RECOVERED`,
`DIVERGENCE_DETECTED`, `FAIL_SAFE_ENTERED`, `RECOVERY_ATTEMPTED`,
`MODE_CHANGED`, `SCHEDULER_DECISION`, `COMMAND_RECEIVED`,
`COMMAND_REJECTED`, `MANUAL_OVERRIDE_SET`, `MANUAL_OVERRIDE_QUEUED`,
`MANUAL_EXPIRED`, `EMERGENCY_PREEMPTION`, `EMERGENCY_ENDED`,
`EMERGENCY_BLOCKED`, `SYSTEM_RESTART`, `RECOVERY_COMMAND_DISCARDED`,
`RECOVERY_PHASE_RESET`, `RECOVERY_STATE_INVALID`.

---

## 6. Health

### GET /health

Response `200`: `{ "status": "ok" }`.
