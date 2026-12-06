import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { vehicleCreateSchema, vehicleUpdateSchema } from '../lib/validation';
import { conflict, notFound } from '../lib/errors';
import { requireRole } from '../middleware/auth';

const router = Router();

// POST /api/vehicles — any authenticated role (operator + admin). Rule 5.
router.post('/', async (req, res, next) => {
  try {
    const data = vehicleCreateSchema.parse(req.body);
    const vehicle = await prisma.vehicle.create({ data });
    await prisma.auditLog.create({
      data: {
        action: 'VEHICLE_CREATED',
        details: `Vehicle ${vehicle.plateNumber} (${vehicle.type}) registered`,
        vehicleId: vehicle.id,
        userId: req.user?.id,
      },
    });
    res.status(201).json(vehicle);
  } catch (err) {
    next(err);
  }
});

// GET /api/vehicles
router.get('/', async (_req, res, next) => {
  try {
    const vehicles = await prisma.vehicle.findMany({ orderBy: { createdAt: 'desc' } });
    res.json(vehicles);
  } catch (err) {
    next(err);
  }
});

// GET /api/vehicles/:id
router.get('/:id', async (req, res, next) => {
  try {
    const vehicle = await prisma.vehicle.findUnique({ where: { id: Number(req.params.id) } });
    if (!vehicle) throw notFound('Vehicle');
    res.json(vehicle);
  } catch (err) {
    next(err);
  }
});

// PUT /api/vehicles/:id — admin only. Rule 5.
router.put('/:id', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const data = vehicleUpdateSchema.parse(req.body);
    const vehicle = await prisma.vehicle.update({ where: { id: Number(req.params.id) }, data });
    res.json(vehicle);
  } catch (err) {
    next(err);
  }
});

// DELETE /api/vehicles/:id — admin only. Rule 5.
router.delete('/:id', requireRole('ADMIN'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const active = await prisma.vehicleMovement.findFirst({
      where: { vehicleId: id, movementStatus: 'IN_PROGRESS' },
    });
    if (active) {
      throw conflict('VEHICLE_INSIDE', 'Cannot delete a vehicle that is currently inside the factory');
    }
    await prisma.vehicle.delete({ where: { id } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
