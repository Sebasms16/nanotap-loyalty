-- Temporadas festivas y prueba gratuita.
-- Se puede correr más de una vez. Correr en el SQL Editor de Supabase ANTES de desplegar
-- el código nuevo (las imágenes de Google y el panel leen estas columnas).

-- Prueba gratuita: hasta cuándo. Al vencer, el worker desactiva el negocio.
alter table negocios add column if not exists prueba_hasta timestamptz;

-- Temporada festiva
alter table negocios add column if not exists festivo text
  check (festivo in ('navidad', 'san_valentin', 'madres', 'independencia', 'halloween'));
alter table negocios add column if not exists festivo_inicio date;
alter table negocios add column if not exists festivo_fin date;
alter table negocios add column if not exists festivo_colores boolean not null default false;
alter table negocios add column if not exists festivos_marca jsonb not null default '{}';
alter table negocios add column if not exists festivo_sincronizado text;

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
       n.festivos_marca
from negocios n;
