-- ============================================================
-- Software de Bodegas · Esquema base (PostgreSQL / Supabase)
-- El stock NO se guarda como número editable: es la suma de
-- public.inventory_movements.
-- ============================================================

create extension if not exists pgcrypto;

-- ---------- Tipos ----------
do $$ begin
  create type public.user_role as enum ('admin', 'cajero');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.movement_type as enum ('entrada', 'venta', 'ajuste', 'merma', 'devolucion');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.payment_method as enum ('pago_movil', 'divisa', 'usdt', 'tarjeta', 'bolivares_eft');
exception when duplicate_object then null; end $$;

-- Bases existentes: agregar los métodos nuevos sin perder los históricos.
alter type public.payment_method add value if not exists 'usdt';
alter type public.payment_method add value if not exists 'tarjeta';
alter type public.payment_method add value if not exists 'bolivares_eft';

do $$ begin
  create type public.sale_status as enum ('completada', 'anulada', 'pendiente');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.receivable_status as enum ('pendiente', 'parcial', 'pagada', 'vencida');
exception when duplicate_object then null; end $$;

-- ---------- Perfiles y roles ----------
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  nombre text,
  rol public.user_role not null default 'cajero',
  activo boolean not null default true,
  created_at timestamptz not null default now()
);

-- Crea el perfil automáticamente al registrarse.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, nombre, rol)
  values (new.id, coalesce(new.raw_user_meta_data->>'nombre', new.email), 'cajero')
  on conflict (id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- Catálogo ----------
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  sku text unique,
  barcode text,
  nombre text not null,
  categoria text,
  unidad text not null default 'unidad' check (unidad in ('unidad', 'kg', 'litro', 'caja')),
  por_peso boolean not null default false,
  costo numeric(12,2) not null default 0 check (costo >= 0),
  inversion_inicial numeric(12,2) not null default 0 check (inversion_inicial >= 0),
  stock_inicial numeric(12,3) not null default 0 check (stock_inicial >= 0),
  precio numeric(12,2) not null check (precio >= 0),
  precio_moneda text not null default 'VES' check (precio_moneda in ('VES', 'USD')),
  stock_minimo numeric(12,3) not null default 0 check (stock_minimo >= 0),
  activo boolean not null default true,
  imagen text,                                  -- data URL comprimida (miniatura) u URL externa
  created_at timestamptz not null default now()
);
-- Migración para bases ya creadas: agrega la foto si aún no existe.
alter table public.products add column if not exists imagen text;
create index if not exists products_nombre_idx on public.products using gin (to_tsvector('spanish', nombre));
create index if not exists products_categoria_idx on public.products (categoria);

-- ---------- Movimientos (fuente de verdad del stock) ----------
create table if not exists public.inventory_movements (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete restrict,
  tipo public.movement_type not null,
  cantidad numeric(12,3) not null,          -- con signo: entrada +, venta/merma -
  motivo text,
  ref_type text,                             -- 'sale', 'adjustment', 'seed'
  ref_id uuid,
  usuario_id uuid references public.profiles (id),
  created_at timestamptz not null default now()
);
create index if not exists movements_product_idx on public.inventory_movements (product_id, created_at desc);
create index if not exists movements_ref_idx on public.inventory_movements (ref_type, ref_id);

-- ---------- Clientes y fiados ----------
create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  apellido text,
  cedula text,
  telefono text,
  direccion text,
  limite_credito numeric(12,2) not null default 0 check (limite_credito >= 0),
  activo boolean not null default true,
  created_at timestamptz not null default now()
);

-- ---------- Ventas ----------
create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(),
  fecha timestamptz not null default now(),
  usuario_id uuid references public.profiles (id),
  cliente_id uuid references public.customers (id),
  subtotal numeric(12,2) not null default 0,
  descuento numeric(12,2) not null default 0,
  total numeric(12,2) not null default 0,
  moneda text not null default 'VES',
  tasa_usd numeric(14,4),
  estado public.sale_status not null default 'completada',
  idempotency_key text unique not null,
  created_at timestamptz not null default now()
);
create index if not exists sales_fecha_idx on public.sales (fecha desc);

create table if not exists public.sale_items (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.sales (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete restrict,
  cantidad numeric(12,3) not null check (cantidad > 0),
  precio_unitario numeric(12,2) not null,
  costo_unitario numeric(12,2) not null default 0,
  subtotal numeric(12,2) not null
);
create index if not exists sale_items_sale_idx on public.sale_items (sale_id);

create table if not exists public.sale_payments (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.sales (id) on delete cascade,
  metodo public.payment_method not null,
  monto numeric(12,2) not null check (monto > 0),
  moneda text not null default 'VES',
  referencia text,
  tasa_usd numeric(14,4)
);
create index if not exists sale_payments_sale_idx on public.sale_payments (sale_id);

-- ---------- Cuentas por cobrar y abonos ----------
create table if not exists public.receivables (
  id uuid primary key default gen_random_uuid(),
  cliente_id uuid not null references public.customers (id) on delete restrict,
  sale_id uuid references public.sales (id) on delete set null,
  monto numeric(12,2) not null check (monto > 0),
  saldo numeric(12,2) not null check (saldo >= 0),
  monto_bs numeric(12,2),
  moneda text not null default 'VES' check (moneda in ('VES', 'USD')),
  tasa_usd numeric(14,4),
  estado public.receivable_status not null default 'pendiente',
  vence_at date,
  created_at timestamptz not null default now()
);

create table if not exists public.abonos (
  id uuid primary key default gen_random_uuid(),
  receivable_id uuid not null references public.receivables (id) on delete cascade,
  monto numeric(12,2) not null check (monto > 0),
  moneda text not null default 'VES' check (moneda in ('VES', 'USD')),
  tasa_usd numeric(14,4),
  monto_pago numeric(12,2),
  moneda_pago text,
  monto_bs numeric(12,2),
  metodo public.payment_method not null default 'pago_movil',
  usuario_id uuid references public.profiles (id),
  created_at timestamptz not null default now()
);

-- Migración suave para instalaciones existentes.
alter table public.products add column if not exists por_peso boolean not null default false;
alter table public.customers add column if not exists apellido text;
alter table public.customers add column if not exists cedula text;
alter table public.customers add column if not exists direccion text;
alter table public.receivables add column if not exists moneda text not null default 'VES';
alter table public.receivables add column if not exists tasa_usd numeric(14,4);
alter table public.receivables add column if not exists monto_bs numeric(12,2);
alter table public.abonos add column if not exists moneda text not null default 'VES';
alter table public.abonos add column if not exists tasa_usd numeric(14,4);
alter table public.abonos add column if not exists monto_pago numeric(12,2);
alter table public.abonos add column if not exists moneda_pago text;
alter table public.abonos add column if not exists monto_bs numeric(12,2);

-- ---------- Caja ----------
create table if not exists public.cash_sessions (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid references public.profiles (id),
  apertura_at timestamptz not null default now(),
  cierre_at timestamptz,
  efectivo_esperado numeric(12,2),
  efectivo_real numeric(12,2),
  diferencia numeric(12,2),
  notas text
);

-- ---------- Auditoría ----------
create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  usuario_id uuid references public.profiles (id),
  accion text not null,
  entidad text,
  entidad_id uuid,
  detalle jsonb,
  created_at timestamptz not null default now()
);

-- ---------- Vista de stock ----------
create or replace view public.product_stock as
select
  p.id as product_id,
  p.sku,
  p.nombre,
  coalesce(sum(m.cantidad), 0) as stock,
  p.stock_minimo,
  (coalesce(sum(m.cantidad), 0) <= p.stock_minimo) as bajo_minimo
from public.products p
left join public.inventory_movements m on m.product_id = p.id
where p.activo
group by p.id;

-- ---------- Reglas de permisos ----------
create or replace function public.my_role()
returns public.user_role language sql stable security definer set search_path = public as $$
  select coalesce((select rol from public.profiles where id = auth.uid()), 'cajero'::public.user_role);
$$;

create or replace function public.is_admin()
returns boolean language sql stable as $$
  select public.my_role() = 'admin';
$$;

-- ---------- RLS ----------
alter table public.profiles enable row level security;
alter table public.products enable row level security;
alter table public.inventory_movements enable row level security;
alter table public.customers enable row level security;
alter table public.sales enable row level security;
alter table public.sale_items enable row level security;
alter table public.sale_payments enable row level security;
alter table public.receivables enable row level security;
alter table public.abonos enable row level security;
alter table public.cash_sessions enable row level security;
alter table public.audit_log enable row level security;

-- Perfiles: cada quien ve el suyo; admin ve todos.
drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_admin());
drop policy if exists profiles_admin on public.profiles;
create policy profiles_admin on public.profiles for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- Catálogo: todos leen; admin escribe.
drop policy if exists products_read on public.products;
create policy products_read on public.products for select to authenticated using (true);
drop policy if exists products_write on public.products;
create policy products_write on public.products for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- Movimientos: todos leen; cajero puede insertar ventas; admin todo.
drop policy if exists movements_read on public.inventory_movements;
create policy movements_read on public.inventory_movements for select to authenticated using (true);
drop policy if exists movements_insert on public.inventory_movements;
create policy movements_insert on public.inventory_movements for insert to authenticated
  with check (tipo = 'venta' or public.is_admin());
drop policy if exists movements_admin on public.inventory_movements;
create policy movements_admin on public.inventory_movements for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- Clientes: todos leen; cajero crea; admin edita/borra.
drop policy if exists customers_read on public.customers;
create policy customers_read on public.customers for select to authenticated using (true);
drop policy if exists customers_insert on public.customers;
create policy customers_insert on public.customers for insert to authenticated with check (true);
drop policy if exists customers_admin on public.customers;
create policy customers_admin on public.customers for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists customers_delete on public.customers;
create policy customers_delete on public.customers for delete to authenticated using (public.is_admin());

-- Ventas: todos insertan y leen; admin anula.
drop policy if exists sales_read on public.sales;
create policy sales_read on public.sales for select to authenticated using (true);
drop policy if exists sales_insert on public.sales;
create policy sales_insert on public.sales for insert to authenticated with check (true);
drop policy if exists sales_admin on public.sales;
create policy sales_admin on public.sales for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists sale_items_read on public.sale_items;
create policy sale_items_read on public.sale_items for select to authenticated using (true);
drop policy if exists sale_items_insert on public.sale_items;
create policy sale_items_insert on public.sale_items for insert to authenticated with check (true);

drop policy if exists sale_payments_read on public.sale_payments;
create policy sale_payments_read on public.sale_payments for select to authenticated using (true);
drop policy if exists sale_payments_insert on public.sale_payments;
create policy sale_payments_insert on public.sale_payments for insert to authenticated with check (true);

-- Fiados.
drop policy if exists receivables_read on public.receivables;
create policy receivables_read on public.receivables for select to authenticated using (true);
drop policy if exists receivables_write on public.receivables;
create policy receivables_write on public.receivables for insert to authenticated with check (true);
drop policy if exists receivables_admin on public.receivables;
create policy receivables_admin on public.receivables for update to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists abonos_read on public.abonos;
create policy abonos_read on public.abonos for select to authenticated using (true);
drop policy if exists abonos_insert on public.abonos;
create policy abonos_insert on public.abonos for insert to authenticated with check (true);

-- Caja y auditoría.
drop policy if exists cash_read on public.cash_sessions;
create policy cash_read on public.cash_sessions for select to authenticated
  using (usuario_id = auth.uid() or public.is_admin());
drop policy if exists cash_insert on public.cash_sessions;
create policy cash_insert on public.cash_sessions for insert to authenticated with check (true);
drop policy if exists audit_read on public.audit_log;
create policy audit_read on public.audit_log for select to authenticated using (public.is_admin());

-- ---------- RPC idempotente de sincronización ----------
-- Los clientes envían fechas como epoch en milisegundos (Date.now()).
create or replace function public.epoch_ms_to_ts(value text)
returns timestamptz language sql immutable as $$
  select case
    when value is null or value = '' then null
    else to_timestamp(value::double precision / 1000.0)
  end;
$$;

create or replace function public.sync_sale(payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v_sale jsonb := payload->'sale';
  v_id uuid := (v_sale->>'id')::uuid;
begin
  if exists (select 1 from public.sales where id = v_id) then
    return v_id;
  end if;

  insert into public.sales (id, fecha, usuario_id, cliente_id, subtotal, descuento, total, moneda, tasa_usd, estado, idempotency_key)
  values (
    v_id,
    coalesce(public.epoch_ms_to_ts(v_sale->>'fecha'), now()),
    auth.uid(),
    nullif(v_sale->>'cliente_id', '')::uuid,
    (v_sale->>'subtotal')::numeric,
    coalesce((v_sale->>'descuento')::numeric, 0),
    (v_sale->>'total')::numeric,
    coalesce(v_sale->>'moneda', 'VES'),
    (v_sale->>'tasa_usd')::numeric,
    'completada',
    v_sale->>'idempotency_key'
  );

  insert into public.sale_items (id, sale_id, product_id, cantidad, precio_unitario, costo_unitario, subtotal)
  select (i->>'id')::uuid, v_id, (i->>'product_id')::uuid, (i->>'cantidad')::numeric,
         (i->>'precio_unitario')::numeric, (i->>'costo_unitario')::numeric, (i->>'subtotal')::numeric
  from jsonb_array_elements(payload->'items') i;

  insert into public.sale_payments (id, sale_id, metodo, monto, moneda, referencia, tasa_usd)
  select (p->>'id')::uuid, v_id, (p->>'metodo')::public.payment_method, (p->>'monto')::numeric,
         coalesce(p->>'moneda', 'VES'), p->>'referencia', (p->>'tasa_usd')::numeric
  from jsonb_array_elements(payload->'payments') p;

  insert into public.inventory_movements (id, product_id, tipo, cantidad, motivo, ref_type, ref_id, usuario_id)
  select (m->>'id')::uuid, (m->>'product_id')::uuid, (m->>'tipo')::public.movement_type,
         (m->>'cantidad')::numeric, m->>'motivo', m->>'ref_type', v_id, auth.uid()
  from jsonb_array_elements(payload->'movements') m;

  return v_id;
end $$;

-- ---------- Sincronización del catálogo y clientes ----------
create or replace function public.sync_product(payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v jsonb := payload->'product';
  v_id uuid := (v->>'id')::uuid;
begin
  insert into public.products (id, sku, barcode, nombre, categoria, unidad, por_peso, costo, inversion_inicial, stock_inicial, precio, precio_moneda, stock_minimo, activo, imagen, created_at)
  values (
    v_id,
    nullif(v->>'sku', ''),
    nullif(v->>'barcode', ''),
    v->>'nombre',
    nullif(v->>'categoria', ''),
    coalesce(v->>'unidad', 'unidad'),
    coalesce((v->>'por_peso')::boolean, false),
    coalesce((v->>'costo')::numeric, 0),
    coalesce((v->>'inversion_inicial')::numeric, 0),
    coalesce((v->>'stock_inicial')::numeric, 0),
    coalesce((v->>'precio')::numeric, 0),
    coalesce(v->>'precio_moneda', 'VES'),
    coalesce((v->>'stock_minimo')::numeric, 0),
    coalesce((v->>'activo')::boolean, true),
    nullif(v->>'imagen', ''),
    coalesce(public.epoch_ms_to_ts(v->>'created_at'), now())
  )
  on conflict (id) do update set
    sku = excluded.sku,
    barcode = excluded.barcode,
    nombre = excluded.nombre,
    categoria = excluded.categoria,
    unidad = excluded.unidad,
    por_peso = excluded.por_peso,
    costo = excluded.costo,
    inversion_inicial = excluded.inversion_inicial,
    stock_inicial = excluded.stock_inicial,
    precio = excluded.precio,
    precio_moneda = excluded.precio_moneda,
    stock_minimo = excluded.stock_minimo,
    activo = excluded.activo,
    imagen = excluded.imagen;
  return v_id;
end $$;

create or replace function public.sync_customer(payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v jsonb := payload->'customer';
  v_id uuid := (v->>'id')::uuid;
begin
  insert into public.customers (id, nombre, apellido, cedula, telefono, direccion, limite_credito, activo, created_at)
  values (
    v_id,
    v->>'nombre',
    nullif(v->>'apellido', ''),
    nullif(v->>'cedula', ''),
    nullif(v->>'telefono', ''),
    nullif(v->>'direccion', ''),
    coalesce((v->>'limite_credito')::numeric, 0),
    coalesce((v->>'activo')::boolean, true),
    coalesce(public.epoch_ms_to_ts(v->>'created_at'), now())
  )
  on conflict (id) do update set
    nombre = excluded.nombre,
    apellido = excluded.apellido,
    cedula = excluded.cedula,
    telefono = excluded.telefono,
    direccion = excluded.direccion,
    limite_credito = excluded.limite_credito,
    activo = excluded.activo;
  return v_id;
end $$;

-- ---------- Sincronización de fiados ----------
create or replace function public.sync_receivable(payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v jsonb := payload->'receivable';
  v_id uuid := (v->>'id')::uuid;
begin
  if exists (select 1 from public.receivables where id = v_id) then
    return v_id;
  end if;

  insert into public.receivables (id, cliente_id, sale_id, monto, saldo, monto_bs, moneda, tasa_usd, estado, vence_at, created_at)
  values (
    v_id,
    (v->>'cliente_id')::uuid,
    nullif(v->>'sale_id', '')::uuid,
    (v->>'monto')::numeric,
    (v->>'saldo')::numeric,
    nullif(v->>'monto_bs', '')::numeric,
    coalesce(v->>'moneda', 'VES'),
    nullif(v->>'tasa_usd', '')::numeric,
    coalesce(v->>'estado', 'pendiente')::public.receivable_status,
    nullif(v->>'vence_at', '')::date,
    coalesce(public.epoch_ms_to_ts(v->>'created_at'), now())
  );
  return v_id;
end $$;

create or replace function public.sync_abono(payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v jsonb := payload->'abono';
  v_id uuid := (v->>'id')::uuid;
  v_receivable uuid := (v->>'receivable_id')::uuid;
  v_monto numeric := (v->>'monto')::numeric;
begin
  if exists (select 1 from public.abonos where id = v_id) then
    return v_id;
  end if;

  insert into public.abonos (id, receivable_id, monto, moneda, tasa_usd, monto_pago, moneda_pago, monto_bs, metodo, usuario_id, created_at)
  values (
    v_id,
    v_receivable,
    v_monto,
    coalesce(v->>'moneda', 'VES'),
    nullif(v->>'tasa_usd', '')::numeric,
    nullif(v->>'monto_pago', '')::numeric,
    nullif(v->>'moneda_pago', ''),
    nullif(v->>'monto_bs', '')::numeric,
    coalesce(v->>'metodo', 'pago_movil')::public.payment_method,
    auth.uid(),
    coalesce(public.epoch_ms_to_ts(v->>'ts'), now())
  );

  update public.receivables
  set saldo = greatest(0, saldo - v_monto),
      estado = case
        when saldo - v_monto <= 0 then 'pagada'::public.receivable_status
        else 'parcial'::public.receivable_status
      end
  where id = v_receivable;

  return v_id;
end $$;

-- ---------- Sincronización de movimientos (ajustes y mermas) ----------
create or replace function public.sync_movement(payload jsonb)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  v jsonb := payload->'movement';
  v_id uuid := (v->>'id')::uuid;
begin
  -- El movimiento puede traer la ficha del producto para crearlo si aún no existe.
  if payload ? 'product' then
    perform public.sync_product(jsonb_build_object('product', payload->'product'));
  end if;

  if exists (select 1 from public.inventory_movements where id = v_id) then
    return v_id;
  end if;

  insert into public.inventory_movements (id, product_id, tipo, cantidad, motivo, ref_type, ref_id, usuario_id, created_at)
  values (
    v_id,
    (v->>'product_id')::uuid,
    (v->>'tipo')::public.movement_type,
    (v->>'cantidad')::numeric,
    v->>'motivo',
    v->>'ref_type',
    nullif(v->>'ref_id', '')::uuid,
    auth.uid(),
    coalesce(public.epoch_ms_to_ts(v->>'ts'), now())
  );
  return v_id;
end $$;

grant execute on function public.sync_sale(jsonb) to authenticated;
grant execute on function public.sync_product(jsonb) to authenticated;
grant execute on function public.sync_customer(jsonb) to authenticated;
grant execute on function public.sync_receivable(jsonb) to authenticated;
grant execute on function public.sync_abono(jsonb) to authenticated;
grant execute on function public.sync_movement(jsonb) to authenticated;
grant select on public.product_stock to authenticated;
