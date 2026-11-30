-- Litres, kilometres and stock quantities were whole numbers in the database,
-- so 0.5 litre of brake fluid or a 412.5 km trip could not be stored at all.
-- INTEGER -> DOUBLE PRECISION is lossless for every value already held.

-- AlterTable
ALTER TABLE "truck" ALTER COLUMN "currentMileage" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "trip" ALTER COLUMN "estimatedMileage" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "actualMileage" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "startOdometer" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "endOdometer" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "invoice_line_item" ALTER COLUMN "quantity" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "inventory_item" ALTER COLUMN "quantity" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "minQuantity" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "stock_movement" ALTER COLUMN "quantity" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "quantityBefore" SET DATA TYPE DOUBLE PRECISION,
ALTER COLUMN "quantityAfter" SET DATA TYPE DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "part_allocation" ALTER COLUMN "quantity" SET DATA TYPE DOUBLE PRECISION;
