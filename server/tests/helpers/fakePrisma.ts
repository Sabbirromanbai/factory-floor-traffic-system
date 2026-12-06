/**
 * In-memory fake of the Prisma client surface used by the runtime, routes
 * and seed. It exists so runtime tests can:
 *  - run deterministically without a database server, and
 *  - inject transaction failures at an exact operation index (Phase 3 of
 *    the safety audit: DB failure must not leave in-memory state ahead of
 *    the database).
 *
 * Behavioural fidelity notes:
 *  - Model methods return LAZY thenables (like PrismaPromise): calling a
 *    method does not execute it; execution happens when awaited or when
 *    the op is passed to $transaction.
 *  - $transaction(array) executes the ops against a staged deep copy and
 *    commits only if every op succeeds — mirroring real atomicity.
 *  - Rows are deep-cloned on write and on read, mirroring the fact that a
 *    real database round-trip never shares object references (this is
 *    what makes restart/recovery tests meaningful).
 *  - TelemetryEvent.eventId uniqueness is enforced with a P2002-shaped
 *    error, like the real unique constraint.
 */

export interface FakeDb {
  junctions: any[];
  telemetry: any[];
  audits: any[];
  nextJunctionId: number;
  nextTelemetryId: number;
  nextAuditId: number;
}

interface Op {
  model: string;
  action: string;
  run: (db: FakeDb) => unknown;
}

function emptyDb(): FakeDb {
  return {
    junctions: [],
    telemetry: [],
    audits: [],
    nextJunctionId: 1,
    nextTelemetryId: 1,
    nextAuditId: 1,
  };
}

const clone = <T>(value: T): T => structuredClone(value);

export interface FakePrisma {
  prisma: any;
  db: FakeDb;
  /** When set to an op index, the next $transaction throws at that op. One-shot. */
  failTransactionAt: number | null;
  /** When true, the next $transaction throws before executing any op. One-shot. */
  failNextTransaction: boolean;
  reset(): void;
}

export function createFakePrisma(): FakePrisma {
  const fake: FakePrisma = {
    prisma: null,
    db: emptyDb(),
    failTransactionAt: null,
    failNextTransaction: false,
    reset() {
      const fresh = emptyDb();
      fake.db.junctions = fresh.junctions;
      fake.db.telemetry = fresh.telemetry;
      fake.db.audits = fresh.audits;
      fake.db.nextJunctionId = 1;
      fake.db.nextTelemetryId = 1;
      fake.db.nextAuditId = 1;
      fake.failTransactionAt = null;
      fake.failNextTransaction = false;
    },
  };

  function makeOp(model: string, action: string, run: (db: FakeDb) => unknown) {
    const op: Op = { model, action, run };
    const thenable = {
      _op: op,
      then(onFulfilled: any, onRejected: any) {
        return Promise.resolve()
          .then(() => op.run(fake.db))
          .then(onFulfilled, onRejected);
      },
      catch(onRejected: any) {
        return Promise.resolve()
          .then(() => op.run(fake.db))
          .catch(onRejected);
      },
      finally(onFinally: any) {
        return Promise.resolve()
          .then(() => op.run(fake.db))
          .finally(onFinally);
      },
    };
    return thenable;
  }

  function matches(row: any, where: any): boolean {
    return Object.entries(where ?? {}).every(([k, v]) => v === undefined || row[k] === v);
  }

  const junction = {
    findMany: (args: any = {}) =>
      makeOp('junction', 'findMany', (db) => {
        const rows = [...db.junctions].sort((a, b) => a.id - b.id);
        return clone(args?.take ? rows.slice(0, args.take) : rows);
      }),
    findFirst: (args: any = {}) =>
      makeOp('junction', 'findFirst', (db) => {
        const rows = [...db.junctions].sort((a, b) => a.id - b.id);
        return clone(rows[0] ?? null);
      }),
    findUnique: (args: any) =>
      makeOp('junction', 'findUnique', (db) => {
        const row = db.junctions.find((j) => matches(j, args.where));
        return clone(row ?? null);
      }),
    create: (args: any) =>
      makeOp('junction', 'create', (db) => {
        const now = new Date();
        const row = {
          id: db.nextJunctionId++,
          createdAt: now,
          updatedAt: now,
          ...clone(args.data),
        };
        db.junctions.push(row);
        return clone(row);
      }),
    update: (args: any) =>
      makeOp('junction', 'update', (db) => {
        const row = db.junctions.find((j) => j.id === args.where.id);
        if (!row) {
          const err: any = new Error('Record to update not found');
          err.code = 'P2025';
          throw err;
        }
        Object.assign(row, clone(args.data));
        row.updatedAt = new Date();
        return clone(row);
      }),
  };

  const telemetryEvent = {
    findUnique: (args: any) =>
      makeOp('telemetryEvent', 'findUnique', (db) => {
        const row = db.telemetry.find((t) => t.eventId === args.where.eventId);
        return clone(row ?? null);
      }),
    create: (args: any) =>
      makeOp('telemetryEvent', 'create', (db) => {
        if (db.telemetry.some((t) => t.eventId === args.data.eventId)) {
          const err: any = new Error('Unique constraint failed on the fields: (`eventId`)');
          err.code = 'P2002';
          throw err;
        }
        const row = { id: db.nextTelemetryId++, receivedAt: new Date(), ...clone(args.data) };
        db.telemetry.push(row);
        return clone(row);
      }),
  };

  const junctionAuditLog = {
    createMany: (args: any) =>
      makeOp('junctionAuditLog', 'createMany', (db) => {
        for (const data of args.data) {
          db.audits.push({ id: db.nextAuditId++, createdAt: new Date(), ...clone(data) });
        }
        return { count: args.data.length };
      }),
    count: (args: any = {}) =>
      makeOp('junctionAuditLog', 'count', (db) => {
        return db.audits.filter((a) => matches(a, args.where)).length;
      }),
    findMany: (args: any = {}) =>
      makeOp('junctionAuditLog', 'findMany', (db) => {
        let rows = db.audits.filter((a) => matches(a, args.where));
        rows = [...rows].sort((a, b) => b.id - a.id);
        if (args.skip) rows = rows.slice(args.skip);
        if (args.take) rows = rows.slice(0, args.take);
        return clone(rows);
      }),
  };

  async function $transaction(ops: any[]): Promise<unknown[]> {
    if (!Array.isArray(ops)) {
      throw new Error('fake prisma only supports $transaction(array)');
    }
    if (fake.failNextTransaction) {
      fake.failNextTransaction = false;
      throw new Error('Injected transaction failure (before first op)');
    }
    const staged = clone(fake.db);
    const results: unknown[] = [];
    for (let i = 0; i < ops.length; i++) {
      if (fake.failTransactionAt === i) {
        fake.failTransactionAt = null;
        throw new Error(`Injected transaction failure at op ${i}`);
      }
      const op: Op | undefined = ops[i]?._op;
      if (!op) throw new Error('fake $transaction received a non-op value');
      results.push(op.run(staged));
    }
    // Commit in place so holders of `fake.db` see the new contents.
    fake.db.junctions = staged.junctions;
    fake.db.telemetry = staged.telemetry;
    fake.db.audits = staged.audits;
    fake.db.nextJunctionId = staged.nextJunctionId;
    fake.db.nextTelemetryId = staged.nextTelemetryId;
    fake.db.nextAuditId = staged.nextAuditId;
    return results;
  }

  fake.prisma = {
    junction,
    telemetryEvent,
    junctionAuditLog,
    $transaction,
    $disconnect: async () => undefined,
  };
  return fake;
}

/** Shared singleton used by the vi.mock factory in runtime/api tests. */
export const fakePrisma = createFakePrisma();
