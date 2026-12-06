import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { badRequest, conflict, notFound } from '../lib/errors';
import {
  commandSchema,
  historyQuerySchema,
  junctionCreateSchema,
} from '../lib/validation';
import { junctionRuntime } from '../services/junctionRuntime';

const router = Router();

function parseId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('Junction id must be a positive integer');
  return id;
}

/**
 * POST /api/junctions — create/configure a new junction dynamically.
 * Junctions are never hardcoded: "Junction A" is just the seeded default.
 */
router.post('/', async (req, res, next) => {
  try {
    const { name } = junctionCreateSchema.parse(req.body);
    const existing = await prisma.junction.findUnique({ where: { name } });
    if (existing) throw conflict('DUPLICATE', `A junction named "${name}" already exists`);
    const junction = await junctionRuntime.createJunction(name);
    const state = await junctionRuntime.getState(junction.id);
    res.status(201).json({ id: junction.id, ...junctionRuntime.buildStateView(state) });
  } catch (err) {
    next(err);
  }
});

/** GET /api/junctions — list all junctions with their live state. */
router.get('/', async (_req, res, next) => {
  try {
    const junctions = await junctionRuntime.listJunctions();
    const views = [];
    for (const junction of junctions) {
      const state = await junctionRuntime.getState(junction.id);
      views.push({ id: junction.id, ...junctionRuntime.buildStateView(state) });
    }
    res.json(views);
  } catch (err) {
    next(err);
  }
});

/** GET /api/junctions/:id — full live state of one junction. */
router.get('/:id', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    const state = await junctionRuntime.getState(id);
    res.json({ id, ...junctionRuntime.buildStateView(state) });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/junctions/:id/commands — operator intents only
 * (MANUAL_GREEN_REQUEST / RETURN_TO_AUTOMATIC). Raw signal states are
 * never accepted from clients (brief §2, invariant 3).
 * A rejected command returns 409 with the rejection reason.
 */
router.post('/:id/commands', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    const command = commandSchema.parse(req.body);
    const { result, state } = await junctionRuntime.applyCommand(id, command);
    const view = { id, ...junctionRuntime.buildStateView(state) };
    if (!result.accepted) {
      return res.status(409).json({
        error: { code: 'COMMAND_REJECTED', message: result.reason },
        junction: view,
      });
    }
    res.status(202).json({ accepted: true, junction: view });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/junctions/:id/history — the immutable audit log.
 * Filterable by eventType, direction and mode (brief §3D / §4.3).
 */
router.get('/:id/history', async (req, res, next) => {
  try {
    const id = parseId(req.params.id);
    const junction = await prisma.junction.findUnique({ where: { id } });
    if (!junction) throw notFound(`Junction ${id}`);
    const { eventType, direction, mode, limit, offset } = historyQuerySchema.parse(req.query);
    const where = {
      junctionId: id,
      ...(eventType ? { eventType } : {}),
      ...(direction ? { direction } : {}),
      ...(mode ? { mode } : {}),
    };
    const [total, rows] = await Promise.all([
      prisma.junctionAuditLog.count({ where }),
      prisma.junctionAuditLog.findMany({
        where,
        orderBy: { id: 'desc' },
        take: limit,
        skip: offset,
      }),
    ]);
    res.json({
      junctionId: id,
      total,
      limit,
      offset,
      entries: rows.map((r) => ({
        id: r.id,
        eventType: r.eventType,
        direction: r.direction,
        mode: r.mode,
        vehicleId: r.vehicleId,
        details: r.details,
        metadata: r.metadata,
        createdAt: r.createdAt,
      })),
    });
  } catch (err) {
    next(err);
  }
});

export default router;
