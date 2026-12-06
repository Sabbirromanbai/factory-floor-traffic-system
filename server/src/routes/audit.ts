import { Router } from 'express';
import { prisma } from '../lib/prisma';

const router = Router();

// GET /api/audit-logs — newest first; optional ?action= and ?vehicleId= filters
router.get('/', async (req, res, next) => {
  try {
    const { action, vehicleId } = req.query;
    const where: Record<string, unknown> = {};
    if (action) where.action = String(action);
    if (vehicleId) where.vehicleId = Number(vehicleId);
    const logs = await prisma.auditLog.findMany({
      where,
      include: { vehicle: true, gate: true, bay: true, user: { select: { id: true, username: true, role: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    res.json(logs);
  } catch (err) {
    next(err);
  }
});

export default router;
