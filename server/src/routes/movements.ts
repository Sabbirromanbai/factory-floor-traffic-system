import { Router } from 'express';
import { prisma } from '../lib/prisma';
import {
  movementAssignBaySchema,
  movementEntrySchema,
  movementExitSchema,
  movementReleaseBaySchema,
} from '../lib/validation';
import { notFound } from '../lib/errors';
import * as movementService from '../services/movementService';

const router = Router();

const includeRelations = { vehicle: true, gate: true, bay: true } as const;

// POST /api/movements/entry — log vehicle entry through a gate
router.post('/entry', async (req, res, next) => {
  try {
    const { vehicleId, gateId } = movementEntrySchema.parse(req.body);
    const movement = await movementService.vehicleEntry(vehicleId, gateId, req.user?.id);
    res.status(201).json(movement);
  } catch (err) {
    next(err);
  }
});

// POST /api/movements/exit — log vehicle exit through a gate
router.post('/exit', async (req, res, next) => {
  try {
    const { vehicleId, gateId } = movementExitSchema.parse(req.body);
    const movement = await movementService.vehicleExit(vehicleId, gateId, req.user?.id);
    res.json(movement);
  } catch (err) {
    next(err);
  }
});

// POST /api/movements/assign-bay — assign an inside vehicle to a bay
router.post('/assign-bay', async (req, res, next) => {
  try {
    const { vehicleId, bayId } = movementAssignBaySchema.parse(req.body);
    const movement = await movementService.assignBay(vehicleId, bayId, req.user?.id);
    res.json(movement);
  } catch (err) {
    next(err);
  }
});

// POST /api/movements/release-bay — release a vehicle from its bay
router.post('/release-bay', async (req, res, next) => {
  try {
    const { vehicleId, bayId } = movementReleaseBaySchema.parse(req.body);
    const movement = await movementService.releaseBay(vehicleId, bayId, req.user?.id);
    res.json(movement);
  } catch (err) {
    next(err);
  }
});

// GET /api/movements — list, with optional filters: vehicleId, gateId, bayId, date (YYYY-MM-DD), status
router.get('/', async (req, res, next) => {
  try {
    const { vehicleId, gateId, bayId, date, status } = req.query;
    const where: Record<string, unknown> = {};
    if (vehicleId) where.vehicleId = Number(vehicleId);
    if (gateId) where.gateId = Number(gateId);
    if (bayId) where.bayId = Number(bayId);
    if (status) where.movementStatus = String(status);
    if (date) {
      const start = new Date(`${date}T00:00:00.000Z`);
      const end = new Date(`${date}T23:59:59.999Z`);
      if (!Number.isNaN(start.getTime())) where.entryTime = { gte: start, lte: end };
    }
    const movements = await prisma.vehicleMovement.findMany({
      where,
      include: includeRelations,
      orderBy: { createdAt: 'desc' },
    });
    res.json(movements);
  } catch (err) {
    next(err);
  }
});

// GET /api/movements/vehicle/:vehicleId — full movement history of one vehicle
router.get('/vehicle/:vehicleId', async (req, res, next) => {
  try {
    const vehicleId = Number(req.params.vehicleId);
    const vehicle = await prisma.vehicle.findUnique({ where: { id: vehicleId } });
    if (!vehicle) throw notFound('Vehicle');
    const movements = await prisma.vehicleMovement.findMany({
      where: { vehicleId },
      include: includeRelations,
      orderBy: { createdAt: 'asc' },
    });
    res.json(movements);
  } catch (err) {
    next(err);
  }
});

// GET /api/movements/:id
router.get('/:id', async (req, res, next) => {
  try {
    const movement = await prisma.vehicleMovement.findUnique({
      where: { id: Number(req.params.id) },
      include: includeRelations,
    });
    if (!movement) throw notFound('Movement');
    res.json(movement);
  } catch (err) {
    next(err);
  }
});

export default router;
