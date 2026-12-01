-- Promociones: categorías y búsquedas (2026-11-30). Se puede correr más de una vez.
-- Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo, y DESPUÉS de 2026-11-28-promociones.sql.

-- Categorías de promociones (ej. Cervezas, Refrescos, Combos): el cliente filtra por ellas.
create table if not exists promos_categorias (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  nombre text not null,
  orden integer not null default 0,
  creado_en timestamptz not null default now()
);
create unique index if not exists idx_promos_categorias_nombre on promos_categorias(negocio_id, lower(nombre));
-- Al borrar una categoría, sus promociones quedan sin categoría.
alter table promos add column if not exists categoria_id uuid references promos_categorias(id) on delete set null;
alter table promos_categorias enable row level security;

-- busqueda: lo que el cliente escribió en el buscador (termino), para ver qué buscan.
alter table promos_eventos drop constraint if exists promos_eventos_tipo_check;
alter table promos_eventos add constraint promos_eventos_tipo_check check (tipo in ('visita', 'vista', 'pedido', 'busqueda'));
alter table promos_eventos add column if not exists termino text;

-- El análisis, con lo más buscado.
create or replace function analisis_promos(p_negocio_id uuid, p_desde timestamptz, p_hasta timestamptz)
returns json
language sql
stable
set search_path = public
as $$
  with ev as (
    select e.*, (e.creado_en at time zone 'America/Costa_Rica')::date as dia
      from promos_eventos e
     where e.negocio_id = p_negocio_id and e.creado_en >= p_desde and e.creado_en < p_hasta
  ),
  dias as (
    select generate_series((p_desde at time zone 'America/Costa_Rica')::date,
                           ((p_hasta - interval '1 second') at time zone 'America/Costa_Rica')::date,
                           interval '1 day')::date as dia
  )
  select json_build_object(
    'visitas', (select count(*) from ev where tipo = 'visita'),
    'visitantes', (select count(distinct visitante) from ev where tipo = 'visita'),
    'vistas', (select count(*) from ev where tipo = 'vista'),
    'pedidos', (select count(*) from ev where tipo = 'pedido'),
    'pedidos_sin_vendedor', (select count(*) from ev where tipo = 'pedido' and vendedor_id is null and vendedor_nombre is null),
    'negocios', (select count(distinct lower(negocio_cliente)) from ev where tipo = 'pedido' and negocio_cliente is not null),
    'por_origen', json_build_object(
      'nfc', (select count(*) from ev where tipo = 'visita' and origen = 'nfc'),
      'qr', (select count(*) from ev where tipo = 'visita' and origen = 'qr'),
      'enlace', (select count(*) from ev where tipo = 'visita' and coalesce(origen, 'enlace') = 'enlace')),
    'por_dia', (select coalesce(json_agg(json_build_object(
                   'dia', d.dia,
                   'visitas', (select count(*) from ev where ev.dia = d.dia and tipo = 'visita'),
                   'pedidos', (select count(*) from ev where ev.dia = d.dia and tipo = 'pedido')) order by d.dia), '[]'::json)
                 from dias d),
    'por_promo', (select coalesce(json_agg(t order by t.pedidos desc, t.vistas desc), '[]'::json) from (
                   select promo_id, max(promo_titulo) as titulo,
                          count(*) filter (where tipo = 'vista') as vistas,
                          count(*) filter (where tipo = 'pedido') as pedidos
                     from ev where tipo in ('vista', 'pedido') and promo_titulo is not null
                    group by promo_id, case when promo_id is null then promo_titulo end) t),
    'busquedas', (select count(*) from ev where tipo = 'busqueda'),
    'mas_buscado', (select coalesce(json_agg(t order by t.veces desc, t.termino), '[]'::json) from (
                   select lower(termino) as termino, count(*) as veces
                     from ev where tipo = 'busqueda' and termino is not null
                    group by 1 order by 2 desc, 1 limit 15) t),
    'por_vendedor', (select coalesce(json_agg(t order by t.pedidos desc, t.visitas desc), '[]'::json) from (
                   select vendedor_id, max(vendedor_nombre) as nombre,
                          count(*) filter (where tipo = 'pedido') as pedidos,
                          count(*) filter (where tipo = 'visita') as visitas
                     from ev where vendedor_nombre is not null
                    group by vendedor_id, case when vendedor_id is null then vendedor_nombre end) t)
  );
$$;
