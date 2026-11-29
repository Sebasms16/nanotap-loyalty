-- Tarjetas NFC con enlace redirigible (2026-11-28). Se puede correr más de una vez.
-- Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo.

-- =========================================================
-- TARJETAS NFC CON ENLACE REDIRIGIBLE
-- Cada tarjeta física lleva grabado un enlace corto (/t/{codigo}) que pasa por el sistema:
-- a dónde lleva se cambia desde el panel, sin tocar la tarjeta. Cada toque queda contado.
-- contrasena: la que se le pone a la tarjeta con una app (NFC Tools) para que nadie la reescriba;
-- se guarda para no perderla. La ve solo el operador.
-- =========================================================
create table if not exists tarjetas_nfc (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  codigo text not null unique,
  nombre text not null,                 -- dónde está: "Mostrador", "Mesa 3", "Pulpería La Esquina"
  destino_tipo text not null default 'resenas'
    check (destino_tipo in ('resenas', 'instagram', 'promos', 'lealtad', 'whatsapp', 'url')),
  destino text,                         -- URL, usuario de Instagram o teléfono, según el tipo
  destino_extra text,                   -- WhatsApp: el mensaje; promos: el código del vendedor
  activa boolean not null default true,
  contrasena text,
  notas text,
  creado_en timestamptz not null default now(),
  actualizado_en timestamptz not null default now()
);
create index if not exists idx_tarjetas_nfc_negocio on tarjetas_nfc(negocio_id, creado_en);

create table if not exists tarjetas_nfc_toques (
  id bigint generated always as identity primary key,
  tarjeta_id uuid not null references tarjetas_nfc(id) on delete cascade,
  negocio_id uuid not null references negocios(id) on delete cascade,
  destino_tipo text,                    -- a dónde llevó ese toque (el destino puede cambiar después)
  creado_en timestamptz not null default now()
);
create index if not exists idx_tarjetas_nfc_toques on tarjetas_nfc_toques(negocio_id, creado_en);
create index if not exists idx_tarjetas_nfc_toques_tarjeta on tarjetas_nfc_toques(tarjeta_id, creado_en);

alter table tarjetas_nfc enable row level security;
alter table tarjetas_nfc_toques enable row level security;

-- Toques de las tarjetas NFC de un negocio desde p_desde: por día (hora de Costa Rica), por
-- tarjeta (con su total histórico y el último toque) y por destino.
create or replace function resumen_tarjetas_nfc(p_negocio_id uuid, p_desde timestamptz)
returns json
language sql
stable
set search_path = public
as $$
  with t as (
    select *, (creado_en at time zone 'America/Costa_Rica')::date as dia
      from tarjetas_nfc_toques where negocio_id = p_negocio_id and creado_en >= p_desde
  )
  select json_build_object(
    'toques', (select count(*) from t),
    'por_dia', (select coalesce(json_agg(json_build_object('dia', g::date, 'toques',
                   (select count(*) from t where t.dia = g::date)) order by g), '[]'::json)
                  from generate_series((p_desde at time zone 'America/Costa_Rica')::date,
                                       (now() at time zone 'America/Costa_Rica')::date, interval '1 day') g),
    'por_tarjeta', (select coalesce(json_agg(json_build_object(
                       'tarjeta_id', x.id, 'periodo', x.periodo, 'total', x.total, 'ultimo', x.ultimo)), '[]'::json)
                      from (select tn.id,
                                   (select count(*) from t where t.tarjeta_id = tn.id) periodo,
                                   (select count(*) from tarjetas_nfc_toques q where q.tarjeta_id = tn.id) total,
                                   (select max(creado_en) from tarjetas_nfc_toques q where q.tarjeta_id = tn.id) ultimo
                              from tarjetas_nfc tn where tn.negocio_id = p_negocio_id) x),
    'por_destino', (select coalesce(json_object_agg(destino_tipo, n), '{}'::json)
                      from (select coalesce(destino_tipo, 'url') destino_tipo, count(*) n from t group by 1) d)
  );
$$;

revoke execute on function resumen_tarjetas_nfc(uuid, timestamptz) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function resumen_tarjetas_nfc(uuid, timestamptz) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function resumen_tarjetas_nfc(uuid, timestamptz) to service_role;
  end if;
end;
$$;
