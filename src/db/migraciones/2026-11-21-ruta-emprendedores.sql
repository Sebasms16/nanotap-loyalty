-- Ruta de emprendedores (tipo_programa 'ruta'): una tarjeta del organizador de un evento con una
-- estampa por emprendimiento, en el orden en que la persona los visita. Cada emprendimiento tiene
-- su usuario de staff, que solo puede poner su estampa.
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo.

alter table negocios drop constraint if exists negocios_tipo_programa_check;
alter table negocios add constraint negocios_tipo_programa_check check (tipo_programa in ('estampas', 'puntos', 'cashback', 'ruta'));
alter table negocios add column if not exists ruta_paradas jsonb not null default '[]';
alter table staff add column if not exists parada_id text;
alter table clientes add column if not exists ruta_visitas jsonb not null default '[]';
alter table sellos_eventos add column if not exists parada text; -- ruta: el puesto que puso la estampa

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
       n.festivos_marca, n.notificaciones_activas, n.ruta_paradas
from negocios n;

-- sumar_sello: en la ruta no se usa (cada puesto pone la suya con sumar_parada).
create or replace function sumar_sello(p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_negocio_id uuid;
  v_n negocios%rowtype;
  v_meta integer;
  v_sellos integer;
  v_premios integer;
  v_desde timestamptz;
  v_premio text;
  v_sorpresa_id uuid;
  v_sorpresa json;
begin
  select c.negocio_id into v_negocio_id from clientes c where c.id = p_cliente_id for update;
  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  select * into v_n from negocios where id = p_negocio_id;
  if not v_n.activo then raise exception 'negocio_inactivo'; end if;
  if v_n.tipo_programa = 'ruta' then raise exception 'programa_de_ruta'; end if; -- cada puesto pone la suya (sumar_parada)
  if v_n.tipo_programa <> 'estampas' then raise exception 'programa_de_puntos'; end if; -- puntos o cashback
  v_meta := v_n.sellos_para_premio;

  update clientes
     set sellos_actuales = sellos_actuales + 1, ultima_actividad = now()
   where id = p_cliente_id
   returning sellos_actuales, premios_canjeados into v_sellos, v_premios;

  insert into sellos_eventos (cliente_id, staff_id, tipo) values (p_cliente_id, p_staff_id, 'sello');

  -- Premio sorpresa: al azar, nunca en la estampa que completa la tarjeta (esa ya trae
  -- premio), máximo uno por tarjeta (desde el último canje o reinicio) y sin pasar el tope del mes.
  if v_n.sorpresas_activas and v_sellos < v_meta and jsonb_array_length(v_n.sorpresas_premios) > 0
     and random() * 100 < v_n.sorpresas_probabilidad then
    select max(creado_en) into v_desde
      from sellos_eventos where cliente_id = p_cliente_id and tipo in ('canje', 'reinicio');
    if not exists (select 1 from premios_sorpresa
                    where cliente_id = p_cliente_id and creado_en > coalesce(v_desde, '-infinity'::timestamptz)) then
      -- El tope es de todo el negocio: se bloquea su fila para que dos estampas a la vez no lo pasen.
      perform 1 from negocios where id = p_negocio_id for update;
      if v_n.sorpresas_tope_mes is null or (
           select count(*) from premios_sorpresa
            where negocio_id = p_negocio_id
              and creado_en >= date_trunc('month', now() at time zone 'America/Costa_Rica') at time zone 'America/Costa_Rica'
         ) < v_n.sorpresas_tope_mes then
        v_premio := v_n.sorpresas_premios ->> floor(random() * jsonb_array_length(v_n.sorpresas_premios))::int;
        insert into premios_sorpresa (negocio_id, cliente_id, premio, estampa)
        values (p_negocio_id, p_cliente_id, v_premio, v_sellos)
        returning id into v_sorpresa_id;
        update clientes set sorpresa_pendiente = v_premio, sorpresa_estampa = v_sellos where id = p_cliente_id;
        v_sorpresa := json_build_object('id', v_sorpresa_id, 'premio', v_premio, 'estampa', v_sellos);
      end if;
    end if;
  end if;

  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object(
    'sellos_actuales', v_sellos,
    'premios_canjeados', v_premios,
    'sellos_para_premio', v_meta,
    'premio_disponible', v_sellos >= v_meta,
    'sorpresa', v_sorpresa
  );
end;
$$;

-- canjear_premio: en la ruta, un solo premio por persona y sin restar estampas.
create or replace function canjear_premio(p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_negocio_id uuid;
  v_activo boolean;
  v_meta integer;
  v_sellos integer;
  v_premios integer;
  v_tipo text;
begin
  select c.negocio_id, n.activo, n.sellos_para_premio, c.sellos_actuales, n.tipo_programa
    into v_negocio_id, v_activo, v_meta, v_sellos, v_tipo
    from clientes c join negocios n on n.id = c.negocio_id
   where c.id = p_cliente_id
     for update of c;

  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  if not v_activo then raise exception 'negocio_inactivo'; end if;
  if v_tipo = 'ruta' then
    -- Ruta de emprendedores: un solo premio por persona y la tarjeta queda como está (completa).
    -- La meta nunca pasa de la cantidad de puestos.
    select least(v_meta, greatest(1, jsonb_array_length(ruta_paradas))) into v_meta from negocios where id = p_negocio_id;
    if v_sellos < v_meta then raise exception 'sellos_insuficientes'; end if;
    if (select premios_canjeados from clientes where id = p_cliente_id) > 0 then raise exception 'ruta_ya_canjeada'; end if;
    update clientes set premios_canjeados = premios_canjeados + 1, ultima_actividad = now()
     where id = p_cliente_id
     returning sellos_actuales, premios_canjeados into v_sellos, v_premios;
    insert into sellos_eventos (cliente_id, staff_id, tipo) values (p_cliente_id, p_staff_id, 'canje');
    update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;
    return json_build_object('sellos_actuales', v_sellos, 'premios_canjeados', v_premios,
                             'sellos_para_premio', v_meta, 'premio_disponible', false);
  end if;
  if v_tipo <> 'estampas' then raise exception 'programa_de_puntos'; end if; -- puntos o cashback
  if v_sellos < v_meta then raise exception 'sellos_insuficientes'; end if;

  update clientes
     set sellos_actuales = sellos_actuales - v_meta,
         sorpresa_estampa = null, -- tarjeta nueva: la estampa sorpresa era de la anterior
         premios_canjeados = premios_canjeados + 1,
         ultima_actividad = now()
   where id = p_cliente_id
   returning sellos_actuales, premios_canjeados into v_sellos, v_premios;

  insert into sellos_eventos (cliente_id, staff_id, tipo) values (p_cliente_id, p_staff_id, 'canje');
  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object(
    'sellos_actuales', v_sellos,
    'premios_canjeados', v_premios,
    'sellos_para_premio', v_meta,
    'premio_disponible', v_sellos >= v_meta
  );
end;
$$;

create or replace function sumar_parada(p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_negocio_id uuid;
  v_visitas jsonb;
  v_n negocios%rowtype;
  v_parada text;
  v_nombre text;
  v_total integer;
  v_meta integer;
  v_sellos integer;
  v_premios integer;
begin
  select c.negocio_id, c.ruta_visitas into v_negocio_id, v_visitas from clientes c where c.id = p_cliente_id for update;
  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  select * into v_n from negocios where id = p_negocio_id;
  if not v_n.activo then raise exception 'negocio_inactivo'; end if;
  if v_n.tipo_programa <> 'ruta' then raise exception 'programa_sin_ruta'; end if;

  select s.parada_id into v_parada from staff s where s.id = p_staff_id and s.negocio_id = p_negocio_id and s.activo;
  if v_parada is null then raise exception 'staff_sin_parada'; end if;
  select e ->> 'nombre' into v_nombre from jsonb_array_elements(v_n.ruta_paradas) e where e ->> 'id' = v_parada;
  if v_nombre is null then raise exception 'parada_no_encontrada'; end if;
  if v_visitas ? v_parada then raise exception 'parada_ya_visitada'; end if;

  v_total := greatest(1, jsonb_array_length(v_n.ruta_paradas));
  v_meta := least(v_n.sellos_para_premio, v_total);
  update clientes
     set ruta_visitas = ruta_visitas || jsonb_build_array(v_parada),
         sellos_actuales = sellos_actuales + 1,
         ultima_actividad = now()
   where id = p_cliente_id
   returning sellos_actuales, premios_canjeados into v_sellos, v_premios;

  insert into sellos_eventos (cliente_id, staff_id, tipo, parada) values (p_cliente_id, p_staff_id, 'sello', v_parada);
  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object(
    'sellos_actuales', v_sellos,
    'premios_canjeados', v_premios,
    'sellos_para_premio', v_meta,
    'total_paradas', v_total,
    'premio_disponible', v_sellos >= v_meta and v_premios = 0,
    'parada', json_build_object('id', v_parada, 'nombre', v_nombre)
  );
end;
$$;

create or replace function resumen_ruta(p_negocio_id uuid)
returns json
language sql
stable
set search_path = public
as $$
  select json_build_object(
    'inscritos', (select count(*) from clientes where negocio_id = p_negocio_id),
    'completaron', (select count(*) from clientes c, negocios n
                     where n.id = p_negocio_id and c.negocio_id = n.id
                       and c.sellos_actuales >= least(n.sellos_para_premio, greatest(1, jsonb_array_length(n.ruta_paradas)))),
    'premios_entregados', (select count(*) from clientes where negocio_id = p_negocio_id and premios_canjeados > 0),
    'visitas', coalesce((select json_object_agg(parada, total) from (
                 select v.parada, count(*) as total
                   from clientes c, jsonb_array_elements_text(c.ruta_visitas) as v(parada)
                  where c.negocio_id = p_negocio_id
                  group by v.parada) t), '{}'::json),
    'primeras', coalesce((select json_object_agg(parada, total) from (
                 select c.ruta_visitas ->> 0 as parada, count(*) as total
                   from clientes c
                  where c.negocio_id = p_negocio_id and jsonb_array_length(c.ruta_visitas) > 0
                  group by 1) t), '{}'::json)
  );
$$;

-- reiniciar_inactivos: la ruta (un evento) no se reinicia.
create or replace function reiniciar_inactivos()
returns integer
language plpgsql
set search_path = public
as $$
declare
  v_total integer;
begin
  with reiniciados as (
    update clientes c
       set sellos_actuales = 0, puntos = 0, sorpresa_estampa = null
      from negocios n
     where n.id = c.negocio_id
       and n.activo
       and n.inactividad_meses is not null
       and n.tipo_programa <> 'ruta' -- la ruta es de un evento: no se reinicia
       and (c.sellos_actuales > 0 or c.puntos > 0)
       and c.ultima_actividad < now() - make_interval(months => n.inactividad_meses)
    returning c.id
  ),
  eventos as (
    insert into sellos_eventos (cliente_id, tipo) select id, 'reinicio' from reiniciados
  ),
  passes as (
    update wallet_passes wp set ultima_actualizacion = now()
     where wp.cliente_id in (select id from reiniciados)
    returning wp.cliente_id, wp.plataforma
  ),
  cola as (
    insert into wallet_sync_pendientes (cliente_id, plataforma)
    select cliente_id, plataforma from passes
    on conflict (cliente_id, plataforma) do update set proximo_intento = now(), intentos = 0
  )
  select count(*) into v_total from reiniciados;
  return v_total;
end;
$$;

revoke execute on function sumar_parada(uuid, uuid, uuid) from public;
revoke execute on function resumen_ruta(uuid) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function sumar_parada(uuid, uuid, uuid) from anon, authenticated;
    revoke execute on function resumen_ruta(uuid) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function sumar_parada(uuid, uuid, uuid) to service_role;
    grant execute on function resumen_ruta(uuid) to service_role;
  end if;
end;
$$;
