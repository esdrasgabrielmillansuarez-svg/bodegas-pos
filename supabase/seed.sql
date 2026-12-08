-- ============================================================
-- Datos demo · Software de Bodegas
-- Ejecutar DESPUÉS de schema.sql.
-- El stock inicial se registra como movimiento de entrada.
-- ============================================================

-- Costos en Bs; precios anotados en USD (se cobran a la tasa del día).
insert into public.products (sku, barcode, nombre, categoria, unidad, por_peso, costo, precio, precio_moneda, stock_minimo, activo)
values
  ('ARROZ-1K', '7591001000011', 'Arroz blanco 1 kg',        'Granos',      'unidad', false,  780, 1.30, 'USD', 10, true),
  ('HARINA-PA', '7591001000028', 'Harina de maíz 1 kg',     'Granos',      'unidad', false,  640, 1.10, 'USD', 12, true),
  ('ACEITE-1L', '7591001000035', 'Aceite vegetal 1 L',      'Aceites',     'unidad', false, 1780, 2.60, 'USD', 6,  true),
  ('AZUCAR-1K', '7591001000042', 'Azúcar refinada 1 kg',    'Granos',      'unidad', false,  690, 1.15, 'USD', 8,  true),
  ('CAFE-250',  '7591001000059', 'Café molido 250 g',       'Bebidas',     'unidad', false, 1290, 2.10, 'USD', 5,  true),
  ('LECHE-1L',  '7591001000066', 'Leche en polvo 1 L',      'Lácteos',     'unidad', false, 1880, 2.95, 'USD', 4,  true),
  ('PAN-001',   '7591001000073', 'Pan canilla',             'Panadería',   'unidad', false,  230, 0.50, 'USD', 15, true),
  ('QUESO-KG',  '7591001000080', 'Queso blanco al detal',   'Lácteos',     'kg',     true,  2880, 4.50, 'USD', 2,  true),
  ('JAMON-KG',  '7591001000097', 'Jamón de pierna',         'Charcutería', 'kg',     true,  3480, 5.20, 'USD', 1,  true),
  ('MORTADELA-KG', '7591001000110', 'Mortadela al detal',   'Charcutería', 'kg',     true,  2100, 3.20, 'USD', 1,  true),
  ('REFRESCO',  '7591001000103', 'Refresco 2 L',            'Bebidas',     'unidad', false, 1000, 1.75, 'USD', 6,  true)
on conflict (sku) do nothing;

-- La inversión inicial de la demo es costo × cantidad cargada.
update public.products p
set inversion_inicial = p.costo * v.qty,
    stock_inicial = v.qty
from (values
  ('ARROZ-1K', 40),
  ('HARINA-PA', 50),
  ('ACEITE-1L', 24),
  ('AZUCAR-1K', 30),
  ('CAFE-250',  18),
  ('LECHE-1L',  16),
  ('PAN-001',   60),
  ('QUESO-KG',   8),
  ('JAMON-KG',   5),
  ('MORTADELA-KG', 4),
  ('REFRESCO',  20)
) as v(sku, qty)
where p.sku = v.sku
  and p.inversion_inicial = 0
  and p.stock_inicial = 0;

-- Entrada inicial de stock (append-only)
insert into public.inventory_movements (product_id, tipo, cantidad, motivo, ref_type)
select p.id, 'entrada', v.qty, 'Carga inicial', 'seed'
from public.products p
join (values
  ('ARROZ-1K', 40),
  ('HARINA-PA', 50),
  ('ACEITE-1L', 24),
  ('AZUCAR-1K', 30),
  ('CAFE-250',  18),
  ('LECHE-1L',  16),
  ('PAN-001',   60),
  ('QUESO-KG',   8),
  ('JAMON-KG',   5),
  ('MORTADELA-KG', 4),
  ('REFRESCO',  20)
) as v(sku, qty) on v.sku = p.sku
where not exists (
  select 1 from public.inventory_movements m
  where m.product_id = p.id and m.ref_type = 'seed'
);

-- Clientes demo para fiados
insert into public.customers (nombre, apellido, cedula, telefono, direccion, limite_credito)
select v.nombre, v.apellido, v.cedula, v.telefono, v.direccion, v.limite
from (values
  ('María',  'Pérez',     'V-12345678', '0414-1111111', 'Av. Principal, casa 12', 3000.00),
  ('José',   'Rodríguez', 'V-23456789', '0424-2222222', 'Calle 4, casa 8', 1500.00),
  ('Carmen', 'Díaz',      'V-34567890', '0416-3333333', 'Calle 7, casa 3', 2000.00)
) as v(nombre, apellido, cedula, telefono, direccion, limite)
where not exists (select 1 from public.customers c where c.cedula = v.cedula);
