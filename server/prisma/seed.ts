import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

async function main() {
  // Clean slate (order respects foreign keys)
  await prisma.auditLog.deleteMany();
  await prisma.vehicleMovement.deleteMany();
  await prisma.vehicle.deleteMany();
  await prisma.gate.deleteMany();
  await prisma.bay.deleteMany();
  await prisma.user.deleteMany();

  /* Users ----------------------------------------------------------- */
  const admin = await prisma.user.create({
    data: { username: 'admin', passwordHash: await bcrypt.hash('admin123', 10), role: 'ADMIN' },
  });
  const operator = await prisma.user.create({
    data: { username: 'operator', passwordHash: await bcrypt.hash('operator123', 10), role: 'OPERATOR' },
  });

  /* Gates ------------------------------------------------------------ */
  const gateMain = await prisma.gate.create({ data: { name: 'Main Gate', type: 'ENTRY', status: 'OPEN' } });
  const gateExit = await prisma.gate.create({ data: { name: 'Main Exit', type: 'EXIT', status: 'OPEN' } });
  const gateNorth = await prisma.gate.create({ data: { name: 'North Gate', type: 'ENTRY', status: 'CLOSED' } });
  await prisma.gate.create({ data: { name: 'Service Exit', type: 'EXIT', status: 'OPEN' } });

  /* Bays -------------------------------------------------------------- */
  const bay1 = await prisma.bay.create({
    data: { bayNumber: 'BAY-01', location: 'Warehouse A', capacity: 2, currentOccupancy: 0, status: 'AVAILABLE' },
  });
  const bay2 = await prisma.bay.create({
    data: { bayNumber: 'BAY-02', location: 'Warehouse A', capacity: 1, currentOccupancy: 1, status: 'OCCUPIED' },
  });
  const bay3 = await prisma.bay.create({
    data: { bayNumber: 'BAY-03', location: 'Warehouse B', capacity: 3, currentOccupancy: 0, status: 'AVAILABLE' },
  });
  await prisma.bay.create({
    data: { bayNumber: 'BAY-04', location: 'Warehouse B', capacity: 2, currentOccupancy: 0, status: 'MAINTENANCE' },
  });

  /* Vehicles ------------------------------------------------------------ */
  const v1 = await prisma.vehicle.create({ data: { plateNumber: 'DHA-1234', type: 'Truck', status: 'AT_BAY' } });
  const v2 = await prisma.vehicle.create({ data: { plateNumber: 'TRK-2024-07', type: 'Truck', status: 'OUTSIDE' } });
  const v3 = await prisma.vehicle.create({ data: { plateNumber: 'VAN-009', type: 'Van', status: 'OUTSIDE' } });
  const v4 = await prisma.vehicle.create({ data: { plateNumber: 'PCK-5521', type: 'Pickup', status: 'OUTSIDE' } });
  await prisma.vehicle.create({ data: { plateNumber: 'FRK-330', type: 'Forklift Carrier', status: 'OUTSIDE' } });

  /* Movements ------------------------------------------------------------ */
  const now = Date.now();
  // A completed visit earlier today (v2 entered and exited)
  await prisma.vehicleMovement.create({
    data: {
      vehicleId: v2.id,
      gateId: gateMain.id,
      entryTime: new Date(now - 1000 * 60 * 60 * 3),
      exitTime: new Date(now - 1000 * 60 * 60 * 1),
      direction: 'IN',
      movementStatus: 'COMPLETED',
    },
  });
  // An active visit: v1 is inside and occupying BAY-02
  await prisma.vehicleMovement.create({
    data: {
      vehicleId: v1.id,
      gateId: gateMain.id,
      bayId: bay2.id,
      entryTime: new Date(now - 1000 * 60 * 45),
      direction: 'IN',
      movementStatus: 'IN_PROGRESS',
    },
  });
  // A rejected attempt: v3 tried the closed North Gate
  await prisma.vehicleMovement.create({
    data: {
      vehicleId: v3.id,
      gateId: gateNorth.id,
      entryTime: new Date(now - 1000 * 60 * 20),
      direction: 'IN',
      movementStatus: 'REJECTED',
      rejectReason: 'Gate "North Gate" is CLOSED',
    },
  });
  void v4;
  void bay1;
  void bay3;

  /* Audit logs ------------------------------------------------------------ */
  const auditRows = [
    { action: 'GATE_ENTRY', details: `Vehicle ${v2.plateNumber} entered through gate "${gateMain.name}"`, vehicleId: v2.id, gateId: gateMain.id, userId: operator.id },
    { action: 'GATE_EXIT', details: `Vehicle ${v2.plateNumber} exited through gate "${gateExit.name}"`, vehicleId: v2.id, gateId: gateExit.id, userId: operator.id },
    { action: 'GATE_ENTRY', details: `Vehicle ${v1.plateNumber} entered through gate "${gateMain.name}"`, vehicleId: v1.id, gateId: gateMain.id, userId: admin.id },
    { action: 'BAY_ASSIGNED', details: `Vehicle ${v1.plateNumber} assigned to bay ${bay2.bayNumber} (occupancy 1/1)`, vehicleId: v1.id, bayId: bay2.id, userId: admin.id },
    { action: 'GATE_ENTRY_REJECTED', details: 'Gate "North Gate" is CLOSED', vehicleId: v3.id, gateId: gateNorth.id, userId: operator.id },
  ];
  for (const row of auditRows) {
    await prisma.auditLog.create({ data: row });
  }

  console.log('Seed complete.');
  console.log('  admin    / admin123    (ADMIN)');
  console.log('  operator / operator123 (OPERATOR)');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
