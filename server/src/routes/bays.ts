import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { bayCreateSchema, bayUpdateSchema } from '../lib/validation';
import { badRequest, conflict, notFound } from '../lib/errors';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const data = bayCreateSchema.parse(req.body);
    const bay = await prisma.bay.create({ data });
    res.status(201).json(bay);
  } catch (err) {
    next(err);
  }
});

router.get('/', async (_req, res, next) => {
  try {
    res.json(await prisma.bay.findMany({ orderBy: { id: 'asc' } }));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const bay = await prisma.bay.findUnique({ where: { id: Number(req.params.id) } });
    if (!bay) throw notFound('Bay');
    res.json(bay);
  } catch (err) {
    next(err);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    const data = bayUpdateSchema.parse(req.body);
    const existing = await prisma.bay.findUnique({ where: { id: Number(req.params.id) } });
    if (!existing) throw notFound('Bay');
    if (data.capacity !== undefined && data.capacity < existing.currentOccupancy) {
      throw badRequest(
        `Capacity cannot be lower than the current occupancy (${existing.currentOccupancy})`,
        'CAPACITY_BELOW_OCCUPANCY',
      );
    }
    const bay = await prisma.bay.update({ where: { id: existing.id }, data });
    res.json(bay);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const bay = await prisma.bay.findUnique({ where: { id: Number(req.params.id) } });
    if (!bay) throw notFound('Bay');
    if (bay.currentOccupancy > 0) {
      throw conflict('BAY_OCCUPIED', 'Cannot delete a bay that currently holds vehicles');
    }
    await prisma.bay.delete({ where: { id: bay.id } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
