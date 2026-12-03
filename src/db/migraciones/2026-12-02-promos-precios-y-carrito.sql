-- Promociones: precios (normal y con descuento) y carrito con varias promociones en un pedido (2026-12-02).
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo,
-- y DESPUÉS de 2026-11-30-promos-categorias.sql.

-- Precios (colones): el normal y el de la oferta (el cliente ve el normal tachado). precio_unidad: "por caja".
alter table promos add column if not exists precio integer check (precio > 0);
alter table promos add column if not exists precio_oferta integer check (precio_oferta > 0);
alter table promos add column if not exists precio_unidad text;

-- Carrito: un pedido con varias promociones = un evento 'pedido' por promoción, con el mismo pedido_id
-- y su cantidad. Un pedido viejo (sin pedido_id) cuenta solo, con cantidad 1.
alter table promos_eventos add column if not exists pedido_id uuid;
alter table promos_eventos add column if not exists cantidad integer check (cantidad between 1 and 999);

-- El análisis cuenta cada pedido una vez, aunque traiga varias promociones.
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
    'pedidos', (select count(distinct coalesce(pedido_id::text, id::text)) from ev where tipo = 'pedido'),
    'unidades', (select coalesce(sum(coalesce(cantidad, 1)), 0) from ev where tipo = 'pedido'),
    'pedidos_sin_vendedor', (select count(distinct coalesce(pedido_id::text, id::text)) from ev where tipo = 'pedido' and vendedor_id is null and vendedor_nombre is null),
    'negocios', (select count(distinct lower(negocio_cliente)) from ev where tipo = 'pedido' and negocio_cliente is not null),
    'por_origen', json_build_object(
      'nfc', (select count(*) from ev where tipo = 'visita' and origen = 'nfc'),
      'qr', (select count(*) from ev where tipo = 'visita' and origen = 'qr'),
      'enlace', (select count(*) from ev where tipo = 'visita' and coalesce(origen, 'enlace') = 'enlace')),
    'por_dia', (select coalesce(json_agg(json_build_object(
                   'dia', d.dia,
                   'visitas', (select count(*) from ev where ev.dia = d.dia and tipo = 'visita'),
                   'pedidos', (select count(distinct coalesce(pedido_id::text, id::text)) from ev where ev.dia = d.dia and tipo = 'pedido')) order by d.dia), '[]'::json)
                 from dias d),
    'por_promo', (select coalesce(json_agg(t order by t.pedidos desc, t.vistas desc), '[]'::json) from (
                   select promo_id, max(promo_titulo) as titulo,
                          count(*) filter (where tipo = 'vista') as vistas,
                          count(*) filter (where tipo = 'pedido') as pedidos,
                          coalesce(sum(coalesce(cantidad, 1)) filter (where tipo = 'pedido'), 0) as unidades
                     from ev where tipo in ('vista', 'pedido') and promo_titulo is not null
                    group by promo_id, case when promo_id is null then promo_titulo end) t),
    'busquedas', (select count(*) from ev where tipo = 'busqueda'),
    'mas_buscado', (select coalesce(json_agg(t order by t.veces desc, t.termino), '[]'::json) from (
                   select lower(termino) as termino, count(*) as veces
                     from ev where tipo = 'busqueda' and termino is not null
                    group by 1 order by 2 desc, 1 limit 15) t),
    'por_vendedor', (select coalesce(json_agg(t order by t.pedidos desc, t.visitas desc), '[]'::json) from (
                   select vendedor_id, max(vendedor_nombre) as nombre,
                          count(distinct coalesce(pedido_id::text, id::text)) filter (where tipo = 'pedido') as pedidos,
                          count(*) filter (where tipo = 'visita') as visitas
                     from ev where vendedor_nombre is not null
                    group by vendedor_id, case when vendedor_id is null then vendedor_nombre end) t)
  );
$$;

-- Historial de pedidos de promociones, agrupado: un pedido (carrito) con todas sus promociones.
create or replace function pedidos_promos(p_negocio_id uuid, p_desde timestamptz, p_limite integer, p_salto integer default 0)
returns json
language sql
stable
set search_path = public
as $$
  with ev as (
    select *, coalesce(pedido_id::text, id::text) as clave
      from promos_eventos where negocio_id = p_negocio_id and tipo = 'pedido' and creado_en >= p_desde
  ),
  ped as (
    select clave, min(creado_en) as creado_en, max(negocio_cliente) as negocio_cliente,
           max(vendedor_nombre) as vendedor_nombre, max(origen) as origen,
           json_agg(json_build_object('titulo', promo_titulo, 'cantidad', coalesce(cantidad, 1)) order by id) as items
      from ev group by clave
  )
  select json_build_object(
    'total', (select count(*) from ped),
    'pedidos', (select coalesce(json_agg(p order by p.creado_en desc), '[]'::json)
                  from (select * from ped order by creado_en desc limit p_limite offset p_salto) p)
  );
$$;

revoke execute on function pedidos_promos(uuid, timestamptz, integer, integer) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function pedidos_promos(uuid, timestamptz, integer, integer) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function pedidos_promos(uuid, timestamptz, integer, integer) to service_role;
  end if;
end;
$$;
