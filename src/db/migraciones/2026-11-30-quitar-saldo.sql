-- Quitar estampas, puntos o saldo (ajuste manual del administrador), 2026-11-30.
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo,
-- y DESPUÉS de 2026-11-28-puntos-empresas.sql.

alter table sellos_eventos drop constraint if exists sellos_eventos_tipo_check;
alter table sellos_eventos add constraint sellos_eventos_tipo_check
  check (tipo in ('sello', 'canje', 'reinicio', 'puntos', 'canje_puntos', 'anulacion', 'ajuste'));

-- Los ajustes no cuentan como visitas ni canjes en el análisis.
create or replace function analisis_negocio(
  p_negocio_id uuid,
  p_desde timestamptz,
  p_hasta timestamptz,
  p_unidad text default 'day',
  p_temporada_desde timestamptz default null,
  p_temporada_hasta timestamptz default null
)
returns json
language sql
stable
set search_path = public
as $$
with
  cli as (select * from clientes where negocio_id = p_negocio_id),
  meta as (select sellos_para_premio as n from negocios where id = p_negocio_id),
  -- Con puntos, cada compra cuenta como visita ('sello') y cada canje como canje.
  ev as (select e.id, e.cliente_id, e.staff_id, e.creado_en, e.monto,
                case e.tipo when 'puntos' then 'sello' when 'canje_puntos' then 'canje' else e.tipo end as tipo
           from sellos_eventos e join cli c on c.id = e.cliente_id
          where e.tipo not in ('reinicio', 'anulacion', 'ajuste') and e.anulado_en is null),
  ev_p as (select * from ev where creado_en >= p_desde and creado_en < p_hasta),
  ev_a as (select * from ev where creado_en >= p_desde - (p_hasta - p_desde) and creado_en < p_desde),
  activos as (
    select cliente_id,
           count(*) filter (where tipo = 'sello') as sellos,
           count(*) filter (where tipo = 'canje') as canjes,
           max(creado_en) as ultima
      from ev_p group by cliente_id
  ),
  ultima as (select cliente_id, max(creado_en) as ultima from ev where tipo = 'sello' group by cliente_id),
  hoy as (select (now() at time zone 'America/Costa_Rica') as t)
select json_build_object(
  'resumen', json_build_object(
    'clientes_total', (select count(*) from cli),
    'clientes_nuevos', (select count(*) from cli where creado_en >= p_desde and creado_en < p_hasta),
    'clientes_activos', (select count(*) from activos where sellos > 0),
    'recurrentes', (select count(*) from activos where sellos >= 2),
    'sellos', (select count(*) from ev_p where tipo = 'sello'),
    'canjes', (select count(*) from ev_p where tipo = 'canje'),
    'premios_pendientes', (select count(*) from cli, meta where cli.sellos_actuales >= meta.n),
    'sin_volver', (select count(*) from cli where not exists (select 1 from ev where ev.cliente_id = cli.id)),
    'iphone', (select count(distinct wp.cliente_id) from wallet_passes wp
                 join cli on cli.id = wp.cliente_id
                 join apple_device_registrations r on r.serial_number = wp.serial_number
                where wp.plataforma = 'apple')
  ),
  'anterior', json_build_object(
    'clientes_nuevos', (select count(*) from cli
                         where creado_en >= p_desde - (p_hasta - p_desde) and creado_en < p_desde),
    'clientes_activos', (select count(distinct cliente_id) from ev_a where tipo = 'sello'),
    'sellos', (select count(*) from ev_a where tipo = 'sello'),
    'canjes', (select count(*) from ev_a where tipo = 'canje')
  ),
  'serie', (
    select coalesce(json_agg(json_build_object(
             'periodo', to_char(g, 'YYYY-MM-DD'),
             'sellos', coalesce(s.sellos, 0), 'canjes', coalesce(s.canjes, 0), 'nuevos', coalesce(n.nuevos, 0)
           ) order by g), '[]'::json)
      from generate_series(
             date_trunc(p_unidad, p_desde at time zone 'America/Costa_Rica'),
             date_trunc(p_unidad, (p_hasta - interval '1 second') at time zone 'America/Costa_Rica'),
             ('1 ' || p_unidad)::interval) g
      left join (select date_trunc(p_unidad, creado_en at time zone 'America/Costa_Rica') b,
                        count(*) filter (where tipo = 'sello') sellos,
                        count(*) filter (where tipo = 'canje') canjes
                   from ev_p group by 1) s on s.b = g
      left join (select date_trunc(p_unidad, creado_en at time zone 'America/Costa_Rica') b, count(*) nuevos
                   from cli where creado_en >= p_desde and creado_en < p_hasta group by 1) n on n.b = g
  ),
  'horario', (
    select coalesce(json_agg(json_build_object('dia', d, 'hora', h, 'sellos', n)), '[]'::json)
      from (select extract(isodow from creado_en at time zone 'America/Costa_Rica')::int d,
                   extract(hour from creado_en at time zone 'America/Costa_Rica')::int h,
                   count(*) n
              from ev_p where tipo = 'sello' group by 1, 2) x
  ),
  'progreso', (
    select coalesce(json_agg(json_build_object('sellos', s, 'clientes', n) order by s), '[]'::json)
      from (select least(cli.sellos_actuales, meta.n) s, count(*) n from cli, meta group by 1) x
  ),
  'staff', (
    select coalesce(json_agg(json_build_object(
             'nombre', coalesce(st.nombre, st.usuario), 'usuario', st.usuario, 'sellos', x.sellos, 'canjes', x.canjes,
             'monto', x.monto
           ) order by x.sellos desc, x.canjes desc), '[]'::json)
      from (select staff_id, count(*) filter (where tipo = 'sello') sellos, count(*) filter (where tipo = 'canje') canjes,
                   coalesce(sum(monto) filter (where tipo = 'sello'), 0) monto
              from ev_p where staff_id is not null group by staff_id) x
      join staff st on st.id = x.staff_id
  ),
  'mejores', (
    select coalesce(json_agg(json_build_object(
             'nombre', trim(c.nombre || ' ' || coalesce(c.primer_apellido, '')), 'telefono', c.telefono,
             'sellos', a.sellos, 'canjes', a.canjes, 'ultima', a.ultima
           ) order by a.sellos desc, a.ultima desc), '[]'::json)
      from (select * from activos where sellos > 0 order by sellos desc, ultima desc limit 10) a
      join cli c on c.id = a.cliente_id
  ),
  -- Volvieron alguna vez pero no en los últimos 30 días; primero los que más estampas llevan.
  'en_riesgo', (
    select coalesce(json_agg(json_build_object(
             'nombre', x.nombre, 'telefono', x.telefono, 'sellos_actuales', x.sellos_actuales, 'ultima', x.ultima
           ) order by x.sellos_actuales desc, x.ultima desc), '[]'::json)
      from (select trim(c.nombre || ' ' || coalesce(c.primer_apellido, '')) nombre, c.telefono, c.sellos_actuales, u.ultima
              from ultima u join cli c on c.id = u.cliente_id
             where u.ultima < now() - interval '30 days'
             order by c.sellos_actuales desc, u.ultima desc
             limit 15) x
  ),
  'cumpleanos', (
    select coalesce(json_agg(json_build_object(
             'nombre', trim(c.nombre || ' ' || coalesce(c.primer_apellido, '')), 'telefono', c.telefono,
             'dia', extract(day from c.fecha_nacimiento)::int
           ) order by extract(day from c.fecha_nacimiento)), '[]'::json)
      from cli c, hoy
     where c.fecha_nacimiento is not null
       and extract(month from c.fecha_nacimiento) = extract(month from hoy.t)
  ),
  -- Avance de nivel en la temporada: tarjetas canjeadas, puntos ganados o, con cashback, colones comprados
  -- (se devuelve como 'canjes' para no cambiar el formato).
  'niveles', case when p_temporada_desde is null then null else (
    select coalesce(json_agg(json_build_object('canjes', k, 'clientes', n) order by k), '[]'::json)
      from (select coalesce(t.valor, 0) k, count(*) n
              from cli
              left join (select e.cliente_id,
                                case (select tipo_programa from negocios where id = p_negocio_id)
                                     when 'puntos' then coalesce(sum(e.cantidad) filter (where e.tipo = 'puntos'), 0)
                                     when 'cashback' then coalesce(sum(e.monto) filter (where e.tipo = 'puntos'), 0)
                                     else count(*) filter (where e.tipo = 'canje') end as valor
                           from sellos_eventos e join cli c2 on c2.id = e.cliente_id
                          where e.creado_en >= p_temporada_desde and e.creado_en < p_temporada_hasta
                            and e.anulado_en is null
                          group by e.cliente_id) t on t.cliente_id = cli.id
             group by 1) x
  ) end
);
$$;

create or replace function analisis_operador(p_desde timestamptz, p_hasta timestamptz, p_unidad text default 'day')
returns json
language sql
stable
set search_path = public
as $$
with
  ev as (select e.id, e.cliente_id, e.staff_id, e.creado_en, c.negocio_id,
                case e.tipo when 'puntos' then 'sello' when 'canje_puntos' then 'canje' else e.tipo end as tipo
           from sellos_eventos e join clientes c on c.id = e.cliente_id
          where e.tipo not in ('reinicio', 'anulacion', 'ajuste') and e.anulado_en is null),
  ev_p as (select * from ev where creado_en >= p_desde and creado_en < p_hasta),
  ev_a as (select * from ev where creado_en >= p_desde - (p_hasta - p_desde) and creado_en < p_desde)
select json_build_object(
  'resumen', json_build_object(
    'negocios', (select count(*) from negocios),
    'negocios_activos', (select count(*) from negocios where activo),
    'clientes_total', (select count(*) from clientes),
    'clientes_nuevos', (select count(*) from clientes where creado_en >= p_desde and creado_en < p_hasta),
    'clientes_activos', (select count(distinct cliente_id) from ev_p where tipo = 'sello'),
    'sellos', (select count(*) from ev_p where tipo = 'sello'),
    'canjes', (select count(*) from ev_p where tipo = 'canje'),
    'iphone', (select count(distinct wp.cliente_id) from wallet_passes wp
                 join apple_device_registrations r on r.serial_number = wp.serial_number
                where wp.plataforma = 'apple')
  ),
  'anterior', json_build_object(
    'clientes_nuevos', (select count(*) from clientes
                         where creado_en >= p_desde - (p_hasta - p_desde) and creado_en < p_desde),
    'clientes_activos', (select count(distinct cliente_id) from ev_a where tipo = 'sello'),
    'sellos', (select count(*) from ev_a where tipo = 'sello'),
    'canjes', (select count(*) from ev_a where tipo = 'canje')
  ),
  'serie', (
    select coalesce(json_agg(json_build_object(
             'periodo', to_char(g, 'YYYY-MM-DD'),
             'sellos', coalesce(s.sellos, 0), 'canjes', coalesce(s.canjes, 0), 'nuevos', coalesce(n.nuevos, 0)
           ) order by g), '[]'::json)
      from generate_series(
             date_trunc(p_unidad, p_desde at time zone 'America/Costa_Rica'),
             date_trunc(p_unidad, (p_hasta - interval '1 second') at time zone 'America/Costa_Rica'),
             ('1 ' || p_unidad)::interval) g
      left join (select date_trunc(p_unidad, creado_en at time zone 'America/Costa_Rica') b,
                        count(*) filter (where tipo = 'sello') sellos,
                        count(*) filter (where tipo = 'canje') canjes
                   from ev_p group by 1) s on s.b = g
      left join (select date_trunc(p_unidad, creado_en at time zone 'America/Costa_Rica') b, count(*) nuevos
                   from clientes where creado_en >= p_desde and creado_en < p_hasta group by 1) n on n.b = g
  ),
  'negocios', (
    select coalesce(json_agg(json_build_object(
             'id', n.id, 'nombre', n.nombre, 'slug', n.slug, 'activo', n.activo, 'creado_en', n.creado_en,
             'clientes', (select count(*) from clientes c where c.negocio_id = n.id),
             'nuevos', (select count(*) from clientes c
                         where c.negocio_id = n.id and c.creado_en >= p_desde and c.creado_en < p_hasta),
             'activos', (select count(distinct cliente_id) from ev_p where ev_p.negocio_id = n.id and tipo = 'sello'),
             'sellos', (select count(*) from ev_p where ev_p.negocio_id = n.id and tipo = 'sello'),
             'canjes', (select count(*) from ev_p where ev_p.negocio_id = n.id and tipo = 'canje'),
             'ultima', (select max(creado_en) from ev where ev.negocio_id = n.id)
           ) order by n.nombre), '[]'::json)
      from negocios n
  )
);
$$;

create or replace function quitar_saldo(
  p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid, p_cantidad integer, p_motivo text, p_parada text default null
)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_c clientes%rowtype;
  v_tipo text;
  v_motivo text := nullif(trim(coalesce(p_motivo, '')), '');
begin
  if v_motivo is null then raise exception 'motivo_requerido'; end if;
  select * into v_c from clientes where id = p_cliente_id for update;
  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_c.negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  select tipo_programa into v_tipo from negocios where id = p_negocio_id;

  if v_tipo = 'ruta' then
    if p_parada is null or not (v_c.ruta_visitas ? p_parada) then raise exception 'parada_no_visitada'; end if;
    update clientes
       set ruta_visitas = (select coalesce(jsonb_agg(x order by o), '[]'::jsonb)
                             from jsonb_array_elements_text(v_c.ruta_visitas) with ordinality as e(x, o) where x <> p_parada),
           sellos_actuales = greatest(sellos_actuales - 1, 0)
     where id = p_cliente_id returning * into v_c;
    insert into sellos_eventos (cliente_id, staff_id, tipo, cantidad, motivo, parada)
    values (p_cliente_id, p_staff_id, 'ajuste', -1, v_motivo, p_parada);
  else
    if p_cantidad is null or p_cantidad < 1 or p_cantidad > 100000000 then raise exception 'cantidad_invalida'; end if;
    if v_tipo in ('puntos', 'cashback') then
      if v_c.puntos < p_cantidad then raise exception 'saldo_insuficiente_para_quitar'; end if;
      update clientes set puntos = puntos - p_cantidad where id = p_cliente_id returning * into v_c;
    else
      if v_c.sellos_actuales < p_cantidad then raise exception 'saldo_insuficiente_para_quitar'; end if;
      -- Si la estampa sorpresa queda fuera de la tarjeta, deja de dibujarse.
      update clientes
         set sellos_actuales = sellos_actuales - p_cantidad,
             sorpresa_estampa = case when sorpresa_estampa > sellos_actuales - p_cantidad then null else sorpresa_estampa end
       where id = p_cliente_id returning * into v_c;
    end if;
    insert into sellos_eventos (cliente_id, staff_id, tipo, cantidad, motivo)
    values (p_cliente_id, p_staff_id, 'ajuste', -p_cantidad, v_motivo);
  end if;
  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object('sellos_actuales', v_c.sellos_actuales, 'puntos_actuales', v_c.puntos,
                           'premios_canjeados', v_c.premios_canjeados, 'quitado', coalesce(p_cantidad, 1));
end;
$$;

revoke execute on function quitar_saldo(uuid, uuid, uuid, integer, text, text) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function quitar_saldo(uuid, uuid, uuid, integer, text, text) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function quitar_saldo(uuid, uuid, uuid, integer, text, text) to service_role;
  end if;
end;
$$;
