-- CreateEnum
CREATE TYPE "JunctionMode" AS ENUM ('AUTOMATIC', 'MANUAL', 'EMERGENCY', 'DEGRADED', 'FAIL_SAFE');

-- CreateEnum
CREATE TYPE "ControllerStatus" AS ENUM ('ONLINE', 'OFFLINE');

-- CreateEnum
CREATE TYPE "VehicleType" AS ENUM ('EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE');

-- CreateEnum
CREATE TYPE "DirectionName" AS ENUM ('NORTH', 'SOUTH', 'EAST', 'WEST');

-- CreateEnum
CREATE TYPE "TelemetryKind" AS ENUM ('VEHICLE_ARRIVED', 'VEHICLE_CLEARED');

-- CreateTable
CREATE TABLE "Junction" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "mode" "JunctionMode" NOT NULL DEFAULT 'AUTOMATIC',
    "phase" TEXT NOT NULL,
    "controllerStatus" "ControllerStatus" NOT NULL DEFAULT 'ONLINE',
    "state" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Junction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TelemetryEvent" (
    "id" SERIAL NOT NULL,
    "eventId" TEXT NOT NULL,
    "junctionId" INTEGER NOT NULL,
    "vehicleId" TEXT NOT NULL,
    "vehicleType" "VehicleType" NOT NULL,
    "direction" "DirectionName" NOT NULL,
    "kind" "TelemetryKind" NOT NULL,
    "sequenceNo" INTEGER NOT NULL,
    "eventTimestamp" TIMESTAMP(3) NOT NULL,
    "outcome" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelemetryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "JunctionAuditLog" (
    "id" SERIAL NOT NULL,
    "junctionId" INTEGER NOT NULL,
    "eventType" TEXT NOT NULL,
    "direction" "DirectionName",
    "mode" "JunctionMode",
    "vehicleId" TEXT,
    "details" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JunctionAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Junction_name_key" ON "Junction"("name");

-- CreateIndex
CREATE INDEX "Junction_name_idx" ON "Junction"("name");

-- CreateIndex
CREATE UNIQUE INDEX "TelemetryEvent_eventId_key" ON "TelemetryEvent"("eventId");

-- CreateIndex
CREATE INDEX "TelemetryEvent_junctionId_receivedAt_idx" ON "TelemetryEvent"("junctionId", "receivedAt");

-- CreateIndex
CREATE INDEX "TelemetryEvent_junctionId_direction_idx" ON "TelemetryEvent"("junctionId", "direction");

-- CreateIndex
CREATE INDEX "JunctionAuditLog_junctionId_createdAt_idx" ON "JunctionAuditLog"("junctionId", "createdAt");

-- CreateIndex
CREATE INDEX "JunctionAuditLog_junctionId_eventType_idx" ON "JunctionAuditLog"("junctionId", "eventType");

-- CreateIndex
CREATE INDEX "JunctionAuditLog_junctionId_direction_idx" ON "JunctionAuditLog"("junctionId", "direction");

-- CreateIndex
CREATE INDEX "JunctionAuditLog_junctionId_mode_idx" ON "JunctionAuditLog"("junctionId", "mode");

-- AddForeignKey
ALTER TABLE "TelemetryEvent" ADD CONSTRAINT "TelemetryEvent_junctionId_fkey" FOREIGN KEY ("junctionId") REFERENCES "Junction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JunctionAuditLog" ADD CONSTRAINT "JunctionAuditLog_junctionId_fkey" FOREIGN KEY ("junctionId") REFERENCES "Junction"("id") ON DELETE CASCADE ON UPDATE CASCADE;
