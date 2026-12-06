import { Router } from 'express';
import { prisma } from '../lib/prisma';
import { gateCreateSchema, gateUpdateSchema } from '../lib/validation';
import { notFound } from '../lib/errors';

const router = Router();

router.post('/', async (req, res, next) => {
  try {
    const data = gateCreateSchema.parse(req.body);
    const gate = await prisma.gate.create({ data });
    res.status(201).json(gate);
  } catch (err) {
    next(err);
  }
});

router.get('/', async (_req, res, next) => {
  try {
    res.json(await prisma.gate.findMany({ orderBy: { id: 'asc' } }));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const gate = await prisma.gate.findUnique({ where: { id: Number(req.params.id) } });
    if (!gate) throw notFound('Gate');
    res.json(gate);
  } catch (err) {
    next(err);
  }
});

router.put('/:id', async (req, res, next) => {
  try {
    const data = gateUpdateSchema.parse(req.body);
    const gate = await prisma.gate.update({ where: { id: Number(req.params.id) }, data });
    res.json(gate);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    await prisma.gate.delete({ where: { id: Number(req.params.id) } });
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

export default router;
