-- Barra de puntos opcional en la tarjeta y código de cliente propio del negocio (2026-12-01).
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo,
-- y DESPUÉS de 2026-12-01-sin-limite-y-portada.sql.

-- Puntos: false = la franja de la tarjeta es solo la foto (o el color), sin la barra de avance encima.
alter table negocios add column if not exists puntos_barra boolean not null default true;
-- El formulario pide el código de cliente que el negocio ya usa en su sistema (ej. 1043); se guarda en
-- clientes.codigo_externo y sirve para buscar al cliente y para cargar compras.
alter table negocios add column if not exists pide_codigo_cliente boolean not null default false;

-- Código de cliente del sistema propio del negocio (ej. Celicsa: 1043). No se repite en el negocio.
alter table clientes add column if not exists codigo_externo text;
create unique index if not exists idx_clientes_codigo_externo on clientes(negocio_id, codigo_externo) where codigo_externo is not null;

-- La vista del panel del operador, con las columnas nuevas.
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
       n.notificaciones_sin_limite, n.puntos_barra, n.pide_codigo_cliente
from negocios n;

-- Importar clientes: con su código de cliente.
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
             identificacion text, nombre_comercial text, codigo_qr text, codigo_externo text) loop
    begin
      insert into clientes (negocio_id, nombre, primer_apellido, segundo_apellido, telefono, correo, identificacion,
                            nombre_comercial, codigo_qr, codigo_externo, acepto_terminos, importado_en)
      values (p_negocio_id, r.nombre, r.primer_apellido, r.segundo_apellido, r.telefono, r.correo, r.identificacion,
              r.nombre_comercial, r.codigo_qr, r.codigo_externo, false, now())
      on conflict (negocio_id, telefono) do update
        set correo = coalesce(clientes.correo, excluded.correo),
            identificacion = coalesce(clientes.identificacion, excluded.identificacion),
            nombre_comercial = coalesce(clientes.nombre_comercial, excluded.nombre_comercial),
            codigo_externo = coalesce(clientes.codigo_externo, excluded.codigo_externo),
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
