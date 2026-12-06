import { Router } from 'express';
import { prisma } from '../lib/prisma';

const router = Router();

// GET /api/dashboard/stats
router.get('/stats', async (_req, res, next) => {
  try {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const endOfDay = new Date();
    endOfDay.setHours(23, 59, 59, 999);

    const [totalVehicles, activeVehicles, bays, entriesToday, exitsToday] = await Promise.all([
      prisma.vehicle.count(),
      prisma.vehicleMovement.count({ where: { movementStatus: 'IN_PROGRESS' } }),
      prisma.bay.findMany({ select: { capacity: true, currentOccupancy: true } }),
      prisma.vehicleMovement.count({
        where: { entryTime: { gte: startOfDay, lte: endOfDay }, movementStatus: { not: 'REJECTED' } },
      }),
      prisma.vehicleMovement.count({
        where: { exitTime: { gte: startOfDay, lte: endOfDay }, movementStatus: 'COMPLETED' },
      }),
    ]);

    const totalCapacity = bays.reduce((sum, b) => sum + b.capacity, 0);
    const totalOccupancy = bays.reduce((sum, b) => sum + b.currentOccupancy, 0);
    const bayOccupancyRate =
      totalCapacity === 0 ? 0 : Math.round((totalOccupancy / totalCapacity) * 10000) / 100;

    res.json({
      totalVehicles,
      activeVehicles,
      bayOccupancyRate,
      totalEntriesToday: entriesToday,
      totalExitsToday: exitsToday,
      totalBays: bays.length,
      totalCapacity,
      totalOccupancy,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/dashboard/bay-occupancy — current status of all bays
router.get('/bay-occupancy', async (_req, res, next) => {
  try {
    const bays = await prisma.bay.findMany({ orderBy: { id: 'asc' } });
    res.json(
      bays.map((b) => ({
        ...b,
        freeSlots: b.capacity - b.currentOccupancy,
        occupancyRate: b.capacity === 0 ? 0 : Math.round((b.currentOccupancy / b.capacity) * 100),
      })),
    );
  } catch (err) {
    next(err);
  }
});

export default router;
