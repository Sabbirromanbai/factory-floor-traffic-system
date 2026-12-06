# Factory Floor Traffic & Bay Interlock System

A full-stack system for managing vehicles moving through factory gates and loading bays. It enforces safety interlock rules (gate status, bay capacity, one active movement per vehicle), records every vehicle movement, keeps an immutable audit trail, and gives operators a live view of bay occupancy and traffic.

Built for the **CSI Smart Tech — Full-Stack Developer Intern Assessment**.

---

## Tech stack

| Layer    | Technology                                    |
| -------- | --------------------------------------------- |
| Frontend | React 18 + TypeScript (Vite), React Router    |
| Backend  | Node.js + Express + TypeScript (REST API)     |
| Database | PostgreSQL with Prisma ORM                    |
| Auth     | HTTP Basic authentication, roles: `ADMIN` / `OPERATOR`, passwords stored as bcrypt hashes |
| Validation | Zod schemas on every write endpoint         |

## Project structure

```
.
├── server/                 # Express + Prisma API
│   ├── prisma/
│   │   ├── schema.prisma   # database schema
│   │   ├── migrations/     # SQL migrations
│   │   └── seed.ts         # demo users, gates, bays, vehicles, movements
│   └── src/
│       ├── app.ts          # express app wiring
│       ├── index.ts        # entry point
│       ├── lib/            # prisma client, error types, zod schemas
│       ├── middleware/     # Basic-auth, role guard, central error handler
│       ├── routes/         # auth, vehicles, gates, bays, movements, dashboard, audit
│       └── services/
│           └── movementService.ts   # the interlock engine (all traffic rules)
└── client/                 # React frontend (6 pages + login)
    └── src/
        ├── lib/api.ts      # API client, session storage, shared types
        ├── components/     # layout, badges, banners
        └── pages/          # Login, Dashboard, Vehicles, GatesBays, Traffic, History, AuditLogs
```

---

## Setup instructions

### Prerequisites

- Node.js 18+ and npm
- A running PostgreSQL instance (12+)

### 1. Database

Create a database, e.g.:

```sql
CREATE DATABASE factory_interlock;
```

### 2. Backend

```bash
cd server
cp .env.example .env        # then edit DATABASE_URL for your PostgreSQL
npm install
npx prisma migrate dev      # creates all tables
npm run seed                # demo users + sample gates/bays/vehicles/movements
npm run dev                 # API on http://localhost:4000
```

`.env` variables:

| Variable       | Example                                                        |
| -------------- | -------------------------------------------------------------- |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/factory_interlock?schema=public` |
| `PORT`         | `4000` (default)                                               |

### 3. Frontend

```bash
cd client
npm install
npm run dev                 # app on http://localhost:5173 (proxies /api to :4000)
```

### Demo credentials (created by the seed)

| Username   | Password      | Role     | Permissions                                             |
| ---------- | ------------- | -------- | ------------------------------------------------------- |
| `admin`    | `admin123`    | ADMIN    | Everything, including vehicle update/delete             |
| `operator` | `operator123` | OPERATOR | Create vehicles, run traffic, view everything; **cannot** update/delete vehicles |

---

## Database schema

- **User** — `id`, `username` (unique), `passwordHash` (bcrypt), `role` (`ADMIN` | `OPERATOR`).
- **Vehicle** — `id`, `plateNumber` (unique), `type`, `status` (`OUTSIDE` | `INSIDE` | `AT_BAY`). The status mirrors the vehicle's current movement so lists and dashboards stay cheap to render.
- **Gate** — `id`, `name`, `type` (`ENTRY` | `EXIT`), `status` (`OPEN` | `CLOSED`).
- **Bay** — `id`, `bayNumber` (unique), `location`, `capacity`, `currentOccupancy`, `status` (`AVAILABLE` | `OCCUPIED` | `MAINTENANCE`). `currentOccupancy` is only ever changed inside the movement transactions (see Rule 3).
- **VehicleMovement** — one record per factory visit ("session"): `id`, `vehicleId`, `gateId`, `bayId` (set while the vehicle occupies a bay), `entryTime`, `exitTime`, `direction` (`IN` | `OUT`), `movementStatus` (`PENDING` | `IN_PROGRESS` | `COMPLETED` | `REJECTED`), `rejectReason`. Rejected gate attempts are stored as `REJECTED` movements so the history shows them too.
- **AuditLog** — `id`, `action`, `details`, `vehicleId`, `gateId`, `bayId`, `userId`, `createdAt`. Append-only; foreign keys use `ON DELETE SET NULL` so the audit trail survives deletion of the referenced records.

Relationships: a vehicle/gate/bay has many movements and audit logs; deleting a vehicle cascades to its movements but its audit rows are kept (vehicle reference nulled).

---

## API documentation

All endpoints except `POST /api/auth/login` require HTTP Basic auth:
`Authorization: Basic base64(username:password)`.

Errors always have the shape `{ "error": { "code": "...", "message": "..." } }`.
Status codes: `400` validation, `401` unauthenticated, `403` wrong role, `404` not found, `409` business-rule conflict.

### Auth

| Method | Endpoint           | Description                                             |
| ------ | ------------------ | ------------------------------------------------------- |
| POST   | `/api/auth/login`  | Verifies credentials once, returns `{ user, authScheme }`. The client then sends the same credentials as a Basic header on every request. |

### Vehicles

| Method | Endpoint             | Role          | Description              |
| ------ | -------------------- | ------------- | ------------------------ |
| POST   | `/api/vehicles`      | admin, operator | Register a vehicle     |
| GET    | `/api/vehicles`      | any           | List vehicles            |
| GET    | `/api/vehicles/:id`  | any           | Get one vehicle          |
| PUT    | `/api/vehicles/:id`  | **admin only** | Update a vehicle        |
| DELETE | `/api/vehicles/:id`  | **admin only** | Delete (rejected with `409` while the vehicle is inside) |

### Gates

`POST /api/gates`, `GET /api/gates`, `GET /api/gates/:id`, `PUT /api/gates/:id`, `DELETE /api/gates/:id` — body: `{ name, type: ENTRY|EXIT, status?: OPEN|CLOSED }`.

### Bays

`POST /api/bays`, `GET /api/bays`, `GET /api/bays/:id`, `PUT /api/bays/:id`, `DELETE /api/bays/:id` — body: `{ bayNumber, location, capacity, status? }`. Capacity cannot be lowered below current occupancy (`400`); a bay holding vehicles cannot be deleted (`409`).

### Movements (traffic)

| Method | Endpoint                        | Description |
| ------ | ------------------------------- | ----------- |
| POST   | `/api/movements/entry`          | `{ vehicleId, gateId }` — log entry through a gate |
| POST   | `/api/movements/exit`           | `{ vehicleId, gateId }` — log exit through a gate |
| POST   | `/api/movements/assign-bay`     | `{ vehicleId, bayId }` — assign an inside vehicle to a bay |
| POST   | `/api/movements/release-bay`    | `{ vehicleId, bayId? }` — release a vehicle from its bay |
| GET    | `/api/movements`                | List movements; filters: `?vehicleId=&gateId=&bayId=&date=YYYY-MM-DD&status=` |
| GET    | `/api/movements/:id`            | Get one movement |
| GET    | `/api/movements/vehicle/:vehicleId` | Full movement timeline of one vehicle |

### Dashboard & audit

| Method | Endpoint                      | Description |
| ------ | ----------------------------- | ----------- |
| GET    | `/api/dashboard/stats`        | `{ totalVehicles, activeVehicles, bayOccupancyRate, totalEntriesToday, totalExitsToday, totalBays, totalCapacity, totalOccupancy }` |
| GET    | `/api/dashboard/bay-occupancy`| All bays with `freeSlots` and per-bay `occupancyRate` |
| GET    | `/api/audit-logs`             | Audit trail, newest first; filters: `?action=&vehicleId=` |

---

## Business rules implemented

All ten rules from the specification are enforced **server-side** in `server/src/services/movementService.ts`:

1. **Gate must be OPEN for entry** — entry through a `CLOSED` gate is rejected with `409 GATE_CLOSED`, and the attempt is recorded as a `REJECTED` movement + audit event.
2. **Bay must be AVAILABLE with free capacity** — assignment requires `status = AVAILABLE` and `currentOccupancy < capacity`, otherwise `409 BAY_FULL`.
3. **Atomic occupancy updates** — bay assignment/release runs in a Prisma transaction that (a) updates the movement, (b) increments/decrements occupancy with a *compare-and-swap* `updateMany` (it only matches if occupancy still equals the value read inside the transaction), and (c) writes the audit row. If a concurrent request took the last slot first, the CAS matches 0 rows and the whole transaction aborts — occupancy can never exceed capacity or go negative.
4. **Checkout before re-check-in** — a vehicle with an `IN_PROGRESS` movement (or status ≠ `OUTSIDE`) cannot enter again (`409 ALREADY_INSIDE`).
5. **Role-based vehicle writes** — any authenticated user can create vehicles; `PUT`/`DELETE /api/vehicles/:id` are guarded by an admin-only middleware (`403` for operators).
6. **Maintenance bays take no vehicles** — assignment to a `MAINTENANCE` bay is rejected (`409 BAY_MAINTENANCE`).
7. **One active movement per vehicle** — a vehicle can have at most one `IN_PROGRESS` movement; the check is repeated inside the entry transaction to close the race window.
8. **Entry/exit times recorded** — `entryTime` is set on entry, `exitTime` on exit, on the same movement record.
9. **Full audit logging** — every gate entry/exit, bay assignment/release **and every rejected attempt** writes an `AuditLog` row (with the acting user), visible in the Audit Log Viewer page.
10. **Validation of every movement request** — Zod schemas validate ids and payloads; plate numbers must match a format rule (4–17 chars, letters/digits/hyphens, at least one letter and one digit); gate type must match the operation (entry via an `EXIT` gate → `409 WRONG_GATE_TYPE`); **exit without a corresponding entry is rejected** (`409 NO_ACTIVE_ENTRY`); exiting while still assigned to a bay is rejected (`409 VEHICLE_AT_BAY`) so occupancy can never leak.

Additional edge cases handled: duplicate plate numbers (`409` via the unique constraint), deleting a vehicle that is inside (`409`), deleting an occupied bay (`409`), lowering bay capacity below occupancy (`400`), unknown ids (`404`), missing/invalid credentials (`401`).

## Frontend pages

1. **Dashboard** — stat cards (total vehicles, active vehicles, occupancy rate, entries/exits today) + a bay status overview with occupancy bars; auto-refreshes every 15s.
2. **Vehicle Management** — register vehicles; edit/delete buttons are shown to admins only (and the API enforces it regardless).
3. **Gate & Bay Management** — CRUD for gates and bays with status badges, open/close gate toggle, maintenance toggle.
4. **Traffic & Movement Control** — pick a vehicle, then log entry/exit or assign/release a bay; API rule violations are shown as clear error banners; live list of vehicles currently inside.
5. **Movement History** — filterable table (vehicle, gate, bay, date) including rejected attempts with reasons, plus a per-vehicle timeline view.
6. **Audit Log Viewer** — every traffic event with timestamp, vehicle, gate/bay, acting user and details; filterable by action type.

## Design decisions

- **Movement = one visit session.** A movement record is created at gate entry, carries the bay assignment while the vehicle is at a bay, and is completed at gate exit. This makes Rule 7 ("one active movement") a simple, enforceable invariant and gives each visit a single timeline record. Bay assign/release events are preserved in the audit log.
- **Basic auth, verified per request.** The spec asks for Basic authentication with roles. Passwords are stored as bcrypt hashes; `POST /api/auth/login` verifies credentials once so the UI can log in and learn the role, after which the client sends the standard `Authorization: Basic …` header and the server re-verifies it on every request (stateless, no session store needed).
- **Compare-and-swap occupancy instead of read-then-write.** The occupancy increment/decrement is a conditional `updateMany` inside the same transaction as the movement update, which keeps Rule 3 true under concurrent requests without explicit row locks, and works identically on any Prisma-supported database.
- **Rejected attempts are data, not just errors.** A rejected gate entry/exit creates a `REJECTED` movement row (with reason) in addition to the audit entry, so operators can see failed attempts in the movement history, not only in logs.
- **Vehicle status is denormalised** (`OUTSIDE`/`INSIDE`/`AT_BAY`) and updated in the same transactions as movements, keeping list/dashboard queries simple.
- **Central error format.** Every failure — validation, auth, rule conflict, Prisma unique-violation — is normalised by one error-handling middleware into `{ error: { code, message } }` with stable machine-readable codes the frontend displays verbatim.

## Verification performed

The system was run end-to-end locally against **PostgreSQL 16** (migrations + seed applied) and exercised with a 34-case smoke suite covering: login/auth failures, role enforcement (operator `403` on update/delete), vehicle CRUD, duplicate/invalid plates, entry via closed gate, entry via exit gate, double entry, maintenance-bay and full-bay assignment, occupancy never exceeding capacity, exit-while-at-bay, release-then-exit, exit-without-entry, dashboard stats, movement filters/timeline, and audit logging of rejected events. **All 34 checks passed.** The React client was production-built (`vite build`) and served against the live API.

## Known limitations / not implemented

- **No live deployment link** — optional per the spec; the system is verified locally (setup above reproduces it in minutes).
- **No demo video** — optional per the spec.
- Passwords travel as HTTP Basic credentials; a production deployment should put the API behind HTTPS (and could swap Basic auth for token-based auth without changing the rule engine).
- The dashboard "entries/exits today" uses the server's local timezone.
- No pagination on list endpoints (audit log is capped at the latest 500 rows); fine for assessment scale.
- `PENDING` movement status exists in the schema for future pre-booking of bays but is not produced by the current flows.

## Sample seed data

4 gates (incl. one CLOSED entry gate), 4 bays (incl. one full and one under MAINTENANCE), 5 vehicles, a completed visit, an active visit occupying a bay, a rejected entry attempt, and matching audit rows — so every rule can be tried immediately after seeding.
