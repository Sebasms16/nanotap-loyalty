-- Promociones con pedido por WhatsApp (2026-11-28). Se puede correr más de una vez.
-- Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo, y DESPUÉS de
-- 2026-11-21-ruta-emprendedores.sql (la vista usa la columna ruta_paradas).

-- Promociones con pedido por WhatsApp (módulo aparte de la tarjeta, ej. para las tarjetas NFC):
-- página pública /{slug}/promos con fotos o PDF; el cliente elige a su vendedor y se abre WhatsApp
-- con el mensaje listo. El operador lo activa por negocio; lo administran él y el administrador.
-- Ver services/promos.service.js. promos_whatsapp: número general (quien no tiene vendedor).
alter table negocios add column if not exists promos_activas boolean not null default false;
alter table negocios add column if not exists promos_titulo text;
alter table negocios add column if not exists promos_subtitulo text;
alter table negocios add column if not exists promos_whatsapp text;
alter table negocios add column if not exists promos_mensaje text;
alter table negocios add column if not exists promos_portada_url text;

-- =========================================================
-- PROMOCIONES (página /{slug}/promos), VENDEDORES Y SUS EVENTOS
-- =========================================================
create table if not exists promos (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  titulo text not null,
  descripcion text,
  imagen_url text,                 -- foto (o portada del PDF)
  pdf_url text,                    -- PDF opcional (catálogo, volante)
  inicio date,                     -- desde qué día se ve (hora de Costa Rica); null = ya
  fin date,                        -- hasta qué día se ve; null = sin fecha de fin
  activa boolean not null default true,
  orden integer not null default 0,
  mensaje text,                    -- mensaje de WhatsApp propio (null = el del negocio)
  creado_en timestamptz not null default now(),
  actualizado_en timestamptz not null default now()
);
create index if not exists idx_promos_negocio on promos(negocio_id, orden);

-- Vendedores: cada uno con su WhatsApp. codigo: va en el enlace de sus tarjetas NFC
-- (/{slug}/promos?v=codigo), para que su cliente lo tenga ya escogido.
create table if not exists vendedores (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  nombre text not null,
  zona text,
  telefono text not null,          -- solo dígitos; 8 = Costa Rica (se le antepone 506)
  codigo text not null,
  activo boolean not null default true,
  orden integer not null default 0,
  creado_en timestamptz not null default now(),
  unique (negocio_id, codigo)
);

-- visita: abrió la página (origen nfc/qr/enlace; vendedor_id si vino de la tarjeta de un vendedor).
-- vista: abrió una promoción. pedido: tocó WhatsApp (promoción, vendedor y, si lo escribió, su negocio).
-- Se guardan el título y el nombre para que el historial no cambie si se borran o se editan.
-- visitante: número al azar del teléfono (localStorage) para contar visitantes únicos; no identifica a nadie.
create table if not exists promos_eventos (
  id bigint generated always as identity primary key,
  negocio_id uuid not null references negocios(id) on delete cascade,
  tipo text not null check (tipo in ('visita', 'vista', 'pedido')),
  promo_id uuid references promos(id) on delete set null,
  promo_titulo text,
  vendedor_id uuid references vendedores(id) on delete set null,
  vendedor_nombre text,
  origen text check (origen in ('nfc', 'qr', 'enlace')),
  visitante text,
  negocio_cliente text,
  creado_en timestamptz not null default now()
);
create index if not exists idx_promos_eventos_negocio on promos_eventos(negocio_id, creado_en);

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
       n.festivos_marca, n.notificaciones_activas, n.ruta_paradas, n.promos_activas
from negocios n;

-- Análisis de la página de promociones en un rango: totales, por día (hora de Costa Rica),
-- por promoción y por vendedor.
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
    'por_vendedor', (select coalesce(json_agg(t order by t.pedidos desc, t.visitas desc), '[]'::json) from (
                   select vendedor_id, max(vendedor_nombre) as nombre,
                          count(*) filter (where tipo = 'pedido') as pedidos,
                          count(*) filter (where tipo = 'visita') as visitas
                     from ev where vendedor_nombre is not null
                    group by vendedor_id, case when vendedor_id is null then vendedor_nombre end) t)
  );
$$;

alter table promos enable row level security;
alter table vendedores enable row level security;
alter table promos_eventos enable row level security;

revoke execute on function analisis_promos(uuid, timestamptz, timestamptz) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function analisis_promos(uuid, timestamptz, timestamptz) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function analisis_promos(uuid, timestamptz, timestamptz) to service_role;
  end if;
end;
$$;
