-- Notificaciones sin límite por negocio y portada de promociones sin texto (2026-12-01).
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo,
-- y DESPUÉS de las del 2026-11-28 y 2026-11-30.

-- Mensajes sin límite (ni 4 al mes ni uno por día) para un negocio en particular; lo activa el operador.
alter table negocios add column if not exists notificaciones_sin_limite boolean not null default false;
-- Portada de la página de promociones: false = solo la foto, sin el título ni la franja oscura encima.
alter table negocios add column if not exists promos_portada_texto boolean not null default true;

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
       n.festivos_marca, n.notificaciones_activas, n.ruta_paradas, n.promos_activas, n.clientes_empresa,
       n.notificaciones_sin_limite
from negocios n;

-- p_tope null = sin límite (ni al mes ni por día).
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
  if p_tope is not null and v_usadas >= p_tope then
    return json_build_object('ok', false, 'error', 'tope_mes', 'usadas', v_usadas);
  end if;
  if p_tope is not null and exists (select 1 from notificaciones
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
