-- Mensajes a los clientes (notificaciones masivas).
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase DESPUÉS de
-- 2026-11-18-festivos-y-prueba.sql y ANTES de desplegar el código nuevo.

-- Mensajes a los clientes (notificaciones masivas): el operador los habilita por negocio y el
-- administrador del negocio los envía (hasta 4 al mes). mensaje_actual: el último enviado; va
-- en el reverso de la tarjeta de Apple, y al cambiar el iPhone muestra la notificación.
alter table negocios add column if not exists notificaciones_activas boolean not null default false;
alter table negocios add column if not exists mensaje_actual text;
alter table negocios add column if not exists mensaje_actual_en timestamptz;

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
       n.festivos_marca, n.notificaciones_activas
from negocios n;

create table if not exists notificaciones (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  titulo text check (char_length(titulo) <= 40),
  mensaje text not null check (char_length(mensaje) between 1 and 150),
  programada_para timestamptz not null default now(),
  estado text not null default 'programada'
    check (estado in ('programada', 'enviando', 'enviada', 'cancelada', 'fallida')),
  creada_por uuid references staff(id) on delete set null,
  creado_en timestamptz not null default now(),
  enviada_en timestamptz,
  destinatarios integer,
  errores integer
);
create index if not exists notificaciones_pendientes on notificaciones (estado, programada_para);
create index if not exists notificaciones_negocio on notificaciones (negocio_id, programada_para desc);

create or replace function crear_notificacion(p_negocio_id uuid, p_staff_id uuid, p_titulo text, p_mensaje text,
  p_programada timestamptz, p_tope integer)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_activas boolean;
  v_local timestamp := p_programada at time zone 'America/Costa_Rica';
  v_mes_desde timestamptz := date_trunc('month', v_local) at time zone 'America/Costa_Rica';
  v_mes_hasta timestamptz := (date_trunc('month', v_local) + interval '1 month') at time zone 'America/Costa_Rica';
  v_dia_desde timestamptz := date_trunc('day', v_local) at time zone 'America/Costa_Rica';
  v_usadas integer;
  v_id uuid;
begin
  select notificaciones_activas into v_activas from negocios where id = p_negocio_id for update;
  if not found then return json_build_object('ok', false, 'error', 'negocio_no_encontrado'); end if;
  if not v_activas then return json_build_object('ok', false, 'error', 'no_activas'); end if;
  select count(*) into v_usadas from notificaciones
   where negocio_id = p_negocio_id and estado in ('programada', 'enviando', 'enviada')
     and programada_para >= v_mes_desde and programada_para < v_mes_hasta;
  if v_usadas >= p_tope then
    return json_build_object('ok', false, 'error', 'tope_mes', 'usadas', v_usadas);
  end if;
  if exists (select 1 from notificaciones
              where negocio_id = p_negocio_id and estado in ('programada', 'enviando', 'enviada')
                and programada_para >= v_dia_desde and programada_para < v_dia_desde + interval '1 day') then
    return json_build_object('ok', false, 'error', 'mismo_dia');
  end if;
  insert into notificaciones (negocio_id, titulo, mensaje, programada_para, creada_por)
  values (p_negocio_id, nullif(btrim(p_titulo), ''), p_mensaje, p_programada, p_staff_id)
  returning id into v_id;
  return json_build_object('ok', true, 'id', v_id, 'usadas', v_usadas + 1);
end;
$$;

-- El worker toma los mensajes que ya toca enviar (varias instancias no toman el mismo).
create or replace function tomar_notificaciones_pendientes(p_limite integer default 5)
returns setof notificaciones
language sql
set search_path = public
as $$
  update notificaciones set estado = 'enviando'
   where id in (select id from notificaciones
                 where estado = 'programada' and programada_para <= now()
                 order by programada_para limit p_limite
                 for update skip locked)
  returning *;
$$;

alter table notificaciones enable row level security;
revoke execute on function crear_notificacion(uuid, uuid, text, text, timestamptz, integer) from public;
revoke execute on function tomar_notificaciones_pendientes(integer) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function crear_notificacion(uuid, uuid, text, text, timestamptz, integer) from anon, authenticated;
    revoke execute on function tomar_notificaciones_pendientes(integer) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function crear_notificacion(uuid, uuid, text, text, timestamptz, integer) to service_role;
    grant execute on function tomar_notificaciones_pendientes(integer) to service_role;
  end if;
end;
$$;
