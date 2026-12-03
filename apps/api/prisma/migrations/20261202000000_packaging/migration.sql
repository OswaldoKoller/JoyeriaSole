-- Empaques entregados con la venta (pedido del cliente del 2026-12-02, ADR-027): lista de bolsas y
-- cajas con su propio stock y su libro de movimientos, y los empaques de cada venta.
-- DDL generado por prisma migrate diff + garantías escritas a mano (sección final) + datos iniciales.

-- CreateEnum
CREATE TYPE "packaging_movement_type" AS ENUM ('ENTRY', 'CORRECTION', 'SALE', 'SALE_ADDED');

-- CreateTable
CREATE TABLE "packaging_items" (
    "id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "unit_cost" DECIMAL(12,2) NOT NULL,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "min_stock" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "packaging_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "packaging_movements" (
    "id" BIGSERIAL NOT NULL,
    "item_id" UUID NOT NULL,
    "item_name" VARCHAR(100) NOT NULL,
    "type" "packaging_movement_type" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "balance_before" INTEGER NOT NULL,
    "balance_after" INTEGER NOT NULL,
    "unit_cost" DECIMAL(12,2) NOT NULL,
    "sale_id" UUID,
    "note" VARCHAR(300),
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT "packaging_movements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "packaging_items_is_active_sort_order_idx" ON "packaging_items"("is_active", "sort_order");

-- CreateIndex
CREATE INDEX "packaging_movements_item_id_id_idx" ON "packaging_movements"("item_id", "id" DESC);

-- CreateIndex
CREATE INDEX "packaging_movements_sale_id_idx" ON "packaging_movements"("sale_id");

-- CreateIndex
CREATE INDEX "packaging_movements_user_id_idx" ON "packaging_movements"("user_id");

-- CreateIndex
CREATE INDEX "packaging_movements_type_created_at_idx" ON "packaging_movements"("type", "created_at");

-- AddForeignKey
ALTER TABLE "packaging_movements" ADD CONSTRAINT "packaging_movements_item_id_fkey" FOREIGN KEY ("item_id") REFERENCES "packaging_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packaging_movements" ADD CONSTRAINT "packaging_movements_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "packaging_movements" ADD CONSTRAINT "packaging_movements_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- =============================================================================================
-- Garantías escritas a mano (Prisma no las expresa en schema.prisma)
-- =============================================================================================

-- 1. Empaques: nombre único sin distinguir mayúsculas, stock y costo nunca negativos.
CREATE UNIQUE INDEX "packaging_items_name_lower_key" ON "packaging_items" (lower("name"));

ALTER TABLE "packaging_items"
  ADD CONSTRAINT "packaging_items_name_check" CHECK (length(btrim("name")) >= 2),
  ADD CONSTRAINT "packaging_items_stock_check" CHECK ("stock" >= 0),
  ADD CONSTRAINT "packaging_items_min_stock_check" CHECK ("min_stock" >= 0),
  ADD CONSTRAINT "packaging_items_unit_cost_check" CHECK ("unit_cost" >= 0);

-- 2. Movimientos: cantidad con el signo de su tipo, saldos coherentes y venta solo en SALE/SALE_ADDED.
ALTER TABLE "packaging_movements"
  ADD CONSTRAINT "packaging_movements_quantity_check" CHECK ("quantity" <> 0),
  ADD CONSTRAINT "packaging_movements_balance_check"
    CHECK ("balance_before" >= 0 AND "balance_after" >= 0
           AND "balance_after" = "balance_before" + "quantity"),
  ADD CONSTRAINT "packaging_movements_unit_cost_check" CHECK ("unit_cost" >= 0),
  ADD CONSTRAINT "packaging_movements_sign_check"
    CHECK (("type" = 'ENTRY' AND "quantity" > 0)
           OR "type" = 'CORRECTION'
           OR ("type" IN ('SALE', 'SALE_ADDED') AND "quantity" < 0)),
  ADD CONSTRAINT "packaging_movements_sale_check"
    CHECK (("type" IN ('SALE', 'SALE_ADDED')) = ("sale_id" IS NOT NULL)),
  ADD CONSTRAINT "packaging_movements_correction_note_check"
    CHECK ("type" <> 'CORRECTION' OR ("note" IS NOT NULL AND length(btrim("note")) >= 3));

-- Un solo movimiento SALE por (venta, empaque): lo entregado al confirmar. Lo agregado después
-- (SALE_ADDED) puede repetirse.
CREATE UNIQUE INDEX "packaging_movements_sale_item_key"
  ON "packaging_movements" ("sale_id", "item_id") WHERE "type" = 'SALE';

-- 3. El libro de empaques es de solo inserción (como inventory_movements y audit_logs).
CREATE TRIGGER "packaging_movements_append_only"
  BEFORE UPDATE OR DELETE ON "packaging_movements"
  FOR EACH ROW EXECUTE FUNCTION "prevent_append_only_change"();

-- 4. El stock de cada empaque coincide con su libro (mismo esquema que I-01 del inventario):
--    triggers DIFERIDOS, se comprueban al confirmar la transacción.
CREATE FUNCTION packaging_assert_stock_matches_ledger(p_item_id uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  saldo integer;
  libro integer;
BEGIN
  SELECT stock INTO saldo FROM packaging_items WHERE id = p_item_id;
  SELECT balance_after INTO libro FROM packaging_movements
   WHERE item_id = p_item_id ORDER BY id DESC LIMIT 1;
  IF saldo IS NOT NULL AND saldo <> COALESCE(libro, 0) THEN
    RAISE EXCEPTION 'El stock del empaque % (%) no coincide con su libro de movimientos (%)',
      p_item_id, saldo, COALESCE(libro, 0);
  END IF;
END $$;

CREATE FUNCTION packaging_items_match_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM packaging_assert_stock_matches_ledger(NEW.id);
  RETURN NULL;
END $$;

CREATE FUNCTION packaging_movements_match_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previo integer;
BEGIN
  SELECT balance_after INTO previo FROM packaging_movements
   WHERE item_id = NEW.item_id AND id < NEW.id ORDER BY id DESC LIMIT 1;
  IF NEW.balance_before <> COALESCE(previo, 0) THEN
    RAISE EXCEPTION 'El movimiento % del empaque % parte de % pero el libro estaba en %',
      NEW.id, NEW.item_id, NEW.balance_before, COALESCE(previo, 0);
  END IF;
  PERFORM packaging_assert_stock_matches_ledger(NEW.item_id);
  RETURN NULL;
END $$;

CREATE CONSTRAINT TRIGGER "packaging_items_match_ledger"
  AFTER INSERT OR UPDATE OF "stock" ON "packaging_items"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION packaging_items_match_ledger();

CREATE CONSTRAINT TRIGGER "packaging_movements_match_stock"
  AFTER INSERT ON "packaging_movements"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION packaging_movements_match_stock();

-- Un empaque con movimientos no se borra (se desactiva): la FK con ON DELETE RESTRICT lo impide.

-- =============================================================================================
-- Datos iniciales
-- =============================================================================================

-- Los cinco empaques acordados con el cliente y su costo de referencia (DEFAULT_PACKAGING_ITEMS de
-- @joyeria/shared). Stock en 0: la tienda registra lo que tiene con una entrada.
INSERT INTO "packaging_items" ("id", "name", "unit_cost", "sort_order", "updated_at") VALUES
  (uuidv7(), 'Caja Pandora', 20.00, 1, CURRENT_TIMESTAMP),
  (uuidv7(), 'Caja Solé', 5.50, 2, CURRENT_TIMESTAMP),
  (uuidv7(), 'Bolsa Pandora', 10.00, 3, CURRENT_TIMESTAMP),
  (uuidv7(), 'Bolsa café / de regalo', 1.00, 4, CURRENT_TIMESTAMP),
  (uuidv7(), 'Caja de envío', 5.50, 5, CURRENT_TIMESTAMP)
ON CONFLICT (lower("name")) DO NOTHING;

-- Permisos nuevos y su asignación a los roles de sistema que YA existan (Administrador y
-- Responsable de inventario), igual que haría el seed: así una base desplegada sin consola (p. ej.
-- la prueba en Render) los recibe sin volver a correr el seed. Solo agrega; nunca quita.
INSERT INTO "permissions" ("id", "code", "description") VALUES
  (uuidv7(), 'packaging:manage',
   'Registrar entradas y correcciones del stock de empaques y agregar empaques olvidados a una venta'),
  (uuidv7(), 'sales-reports:read', 'Ver el reporte de empaques y ganancia real (incluye costos)')
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
  FROM "roles" r
  CROSS JOIN "permissions" p
 WHERE r."code" IN ('ADMIN', 'INVENTORY_MANAGER')
   AND p."code" IN ('packaging:manage', 'sales-reports:read')
ON CONFLICT DO NOTHING;
