-- Puntos para empresas (2026-11-28): anular compras, importar compras y clientes desde un archivo,
-- clientes que son negocios (nombre comercial) y montos por usuario en el análisis.
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo,
-- y DESPUÉS de 2026-11-21-ruta-emprendedores.sql y 2026-11-28-promociones.sql.

alter table sellos_eventos drop constraint if exists sellos_eventos_tipo_check;
alter table sellos_eventos add constraint sellos_eventos_tipo_check
  check (tipo in ('sello', 'canje', 'reinicio', 'puntos', 'canje_puntos', 'anulacion'));
-- Anulaciones (devoluciones o errores): la compra queda marcada (anulado_en, anulado_por, motivo) y
-- se agrega un evento 'anulacion' que resta, con evento_anulado = la compra. lote: compras importadas
-- de un archivo (ver importaciones).
alter table sellos_eventos add column if not exists anulado_en timestamptz;
alter table sellos_eventos add column if not exists anulado_por uuid references staff(id) on delete set null;
alter table sellos_eventos add column if not exists motivo text;
alter table sellos_eventos add column if not exists evento_anulado uuid references sellos_eventos(id) on delete set null;
alter table sellos_eventos add column if not exists lote uuid;

-- Clientes que son negocios (ej. pulperías de una distribuidora): su nombre comercial; la cédula
-- jurídica va en identificacion. importado_en: vino de un archivo (importar_clientes); no ha aceptado
-- los términos hasta que llena el formulario para sacar su tarjeta.
alter table clientes add column if not exists nombre_comercial text;
alter table clientes add column if not exists importado_en timestamptz;
alter table clientes alter column correo drop not null;

alter table negocios add column if not exists clientes_empresa boolean not null default false;

-- Archivos importados (compras o clientes): quién, cuándo y qué pasó con cada fila.
create table if not exists importaciones (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  tipo text not null check (tipo in ('compras', 'clientes')),
  archivo text,
  filas integer not null default 0,
  aplicadas integer not null default 0,
  con_error integer not null default 0,
  puntos bigint not null default 0,
  detalle jsonb not null default '[]',   -- errores: [{fila, error}] (los primeros 500)
  hecho_por text,                        -- "Nanotap" o el usuario del administrador
  creado_en timestamptz not null default now()
);
create index if not exists idx_importaciones_negocio on importaciones(negocio_id, creado_en);

alter table importaciones enable row level security;

-- La vista del panel del operador, con la columna nueva.
drop view if exists negocios_resumen;
create view negocios_resumen with (security_invoker = on) as
select n.id, n.nombre, n.slug, n.logo_url, n.color_primario, n.color_secundario,
       n.sellos_para_premio, n.descripcion_premio, n.activo, n.creado_en,
       (select count(*) from clientes c where c.negocio_id = n.id)::int as total_clientes,
       (select count(*) from staff s where s.negocio_id = n.id and s.activo)::int as total_staff,
       n.sello_url, n.color_fondo_sellos, n.reglas, n.estampas_urls, n.estampas_pendientes,
       n.ocultar_nombre, n.niveles_activos, n.niveles, n.temporada_meses, n.temporada_inicio,
       n.inactividad_meses, n.fondo_estampas_url, n.fondo_estampas_efecto, n.suscripcion_plan, n.suscripcion_inicio,
       n.estampa_final_url, n.tipo_programa, n.colones_por_punto, n.premios_puntos, n.puntos_factura_obligatoria,
       n.puntos_tope_compra, n.puntos_espera_minutos, n.cashback_porcentaje, n.cashback_minimo, n.cashback_texto_franja,
       n.sorpresas_activas, n.sorpresas_probabilidad, n.sorpresas_premios, n.sorpresas_tope_mes,
       n.sorpresa_estampa_url, n.prueba_hasta, n.festivo, n.festivo_inicio, n.festivo_fin, n.festivo_colores,
       n.festivos_marca, n.notificaciones_activas, n.ruta_paradas, n.promos_activas, n.clientes_empresa
from negocios n;

-- Las compras anuladas no cuentan en los totales, los niveles ni el análisis.
create or replace function puntos_ganados(p_cliente_id uuid, p_desde timestamptz, p_hasta timestamptz)
returns integer
language sql
stable
set search_path = public
as $$
  select coalesce(sum(cantidad), 0)::integer
    from sellos_eventos
   where cliente_id = p_cliente_id and tipo = 'puntos' and anulado_en is null and creado_en >= p_desde and creado_en < p_hasta;
$$;

create or replace function compras_en_rango(p_cliente_id uuid, p_desde timestamptz, p_hasta timestamptz)
returns bigint
language sql
stable
set search_path = public
as $$
  select coalesce(sum(monto), 0)::bigint
    from sellos_eventos
   where cliente_id = p_cliente_id and tipo = 'puntos' and anulado_en is null and creado_en >= p_desde and creado_en < p_hasta;
$$;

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
          where e.tipo not in ('reinicio', 'anulacion') and e.anulado_en is null),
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
          where e.tipo not in ('reinicio', 'anulacion') and e.anulado_en is null),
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

create or replace function anular_compra(p_evento_id uuid, p_negocio_id uuid, p_staff_id uuid, p_motivo text)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_ev sellos_eventos%rowtype;
  v_negocio_id uuid;
  v_saldo integer;
  v_motivo text := nullif(trim(coalesce(p_motivo, '')), '');
begin
  if v_motivo is null then raise exception 'motivo_requerido'; end if;
  select * into v_ev from sellos_eventos where id = p_evento_id;
  if not found then raise exception 'compra_no_encontrada'; end if;
  select negocio_id, puntos into v_negocio_id, v_saldo from clientes where id = v_ev.cliente_id for update;
  if v_negocio_id <> p_negocio_id then raise exception 'compra_no_encontrada'; end if;
  if v_ev.tipo <> 'puntos' then raise exception 'compra_no_encontrada'; end if;
  -- Se vuelve a leer con el cliente bloqueado: dos anulaciones a la vez no restan dos veces.
  select * into v_ev from sellos_eventos where id = p_evento_id;
  if v_ev.anulado_en is not null then raise exception 'compra_ya_anulada'; end if;
  if v_saldo < v_ev.cantidad then raise exception 'puntos_ya_usados'; end if;

  update clientes set puntos = puntos - v_ev.cantidad where id = v_ev.cliente_id returning puntos into v_saldo;
  update sellos_eventos set anulado_en = now(), anulado_por = p_staff_id, motivo = v_motivo where id = v_ev.id;
  insert into sellos_eventos (cliente_id, staff_id, tipo, cantidad, monto, factura, motivo, evento_anulado)
  values (v_ev.cliente_id, p_staff_id, 'anulacion', -v_ev.cantidad, v_ev.monto, v_ev.factura, v_motivo, v_ev.id);
  if v_ev.factura is not null then
    delete from facturas_puntos where negocio_id = p_negocio_id and factura = v_ev.factura;
  end if;
  update wallet_passes set ultima_actualizacion = now() where cliente_id = v_ev.cliente_id;

  return json_build_object('puntos_actuales', v_saldo, 'puntos_restados', v_ev.cantidad, 'monto', v_ev.monto, 'factura', v_ev.factura);
end;
$$;

create or replace function importar_compras(p_negocio_id uuid, p_filas jsonb, p_lote uuid)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_n negocios%rowtype;
  r record;
  v_negocio_id uuid;
  v_puntos integer;
  v_factura text;
  v_resultados jsonb := '[]'::jsonb;
  v_aplicadas integer := 0;
  v_total_puntos bigint := 0;
begin
  select * into v_n from negocios where id = p_negocio_id;
  if not found or not v_n.activo then raise exception 'negocio_inactivo'; end if;
  if v_n.tipo_programa not in ('puntos', 'cashback') then raise exception 'programa_de_estampas'; end if;

  for r in select * from jsonb_to_recordset(p_filas) as x(fila integer, cliente_id uuid, monto integer, factura text) loop
    begin
      v_factura := nullif(upper(regexp_replace(coalesce(r.factura, ''), '\s', '', 'g')), '');
      if v_factura is null then raise exception 'factura_requerida'; end if;
      if r.monto is null or r.monto <= 0 or r.monto > 100000000 then raise exception 'monto_invalido'; end if;
      select negocio_id into v_negocio_id from clientes where id = r.cliente_id for update;
      if not found or v_negocio_id <> p_negocio_id then raise exception 'cliente_no_encontrado'; end if;
      if v_n.tipo_programa = 'cashback' then
        v_puntos := floor(r.monto * v_n.cashback_porcentaje / 100)::integer;
        if v_puntos < 1 then raise exception 'monto_sin_cashback'; end if;
      else
        v_puntos := r.monto / v_n.colones_por_punto;
        if v_puntos < 1 then raise exception 'monto_insuficiente'; end if;
      end if;
      begin
        insert into facturas_puntos (negocio_id, factura, cliente_id) values (p_negocio_id, v_factura, r.cliente_id);
      exception when unique_violation then
        raise exception 'factura_repetida';
      end;
      update clientes set puntos = puntos + v_puntos, ultima_actividad = now() where id = r.cliente_id;
      insert into sellos_eventos (cliente_id, tipo, cantidad, monto, factura, lote)
      values (r.cliente_id, 'puntos', v_puntos, r.monto, v_factura, p_lote);
      update wallet_passes set ultima_actualizacion = now() where cliente_id = r.cliente_id;
      -- Las tarjetas se actualizan con el worker (con reintentos), no todas a la vez.
      insert into wallet_sync_pendientes (cliente_id, plataforma)
      select cliente_id, plataforma from wallet_passes where cliente_id = r.cliente_id
      on conflict (cliente_id, plataforma) do update set proximo_intento = now(), intentos = 0;
      v_aplicadas := v_aplicadas + 1;
      v_total_puntos := v_total_puntos + v_puntos;
      v_resultados := v_resultados || jsonb_build_object('fila', r.fila, 'ok', true, 'puntos', v_puntos);
    exception when others then
      v_resultados := v_resultados || jsonb_build_object('fila', r.fila, 'ok', false, 'error', sqlerrm);
    end;
  end loop;

  return json_build_object('aplicadas', v_aplicadas, 'puntos', v_total_puntos, 'resultados', v_resultados);
end;
$$;

create or replace function importar_clientes(p_negocio_id uuid, p_filas jsonb)
returns json
language plpgsql
set search_path = public
as $$
declare
  r record;
  v_nuevo boolean;
  v_resultados jsonb := '[]'::jsonb;
  v_creados integer := 0;
  v_actualizados integer := 0;
begin
  if not exists (select 1 from negocios where id = p_negocio_id and activo) then raise exception 'negocio_inactivo'; end if;
  for r in select * from jsonb_to_recordset(p_filas) as x(
             fila integer, nombre text, primer_apellido text, segundo_apellido text, telefono text, correo text,
             identificacion text, nombre_comercial text, codigo_qr text) loop
    begin
      insert into clientes (negocio_id, nombre, primer_apellido, segundo_apellido, telefono, correo, identificacion,
                            nombre_comercial, codigo_qr, acepto_terminos, importado_en)
      values (p_negocio_id, r.nombre, r.primer_apellido, r.segundo_apellido, r.telefono, r.correo, r.identificacion,
              r.nombre_comercial, r.codigo_qr, false, now())
      on conflict (negocio_id, telefono) do update
        set correo = coalesce(clientes.correo, excluded.correo),
            identificacion = coalesce(clientes.identificacion, excluded.identificacion),
            nombre_comercial = coalesce(clientes.nombre_comercial, excluded.nombre_comercial),
            primer_apellido = coalesce(clientes.primer_apellido, excluded.primer_apellido)
      returning (xmax = 0) into v_nuevo;
      if v_nuevo then v_creados := v_creados + 1; else v_actualizados := v_actualizados + 1; end if;
      v_resultados := v_resultados || jsonb_build_object('fila', r.fila, 'ok', true, 'nuevo', v_nuevo);
    exception when others then
      v_resultados := v_resultados || jsonb_build_object('fila', r.fila, 'ok', false, 'error', sqlerrm);
    end;
  end loop;
  return json_build_object('creados', v_creados, 'actualizados', v_actualizados, 'resultados', v_resultados);
end;
$$;

revoke execute on function anular_compra(uuid, uuid, uuid, text) from public;
revoke execute on function importar_compras(uuid, jsonb, uuid) from public;
revoke execute on function importar_clientes(uuid, jsonb) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function anular_compra(uuid, uuid, uuid, text) from anon, authenticated;
    revoke execute on function importar_compras(uuid, jsonb, uuid) from anon, authenticated;
    revoke execute on function importar_clientes(uuid, jsonb) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function anular_compra(uuid, uuid, uuid, text) to service_role;
    grant execute on function importar_compras(uuid, jsonb, uuid) to service_role;
    grant execute on function importar_clientes(uuid, jsonb) to service_role;
  end if;
end;
$$;
