-- Horario de pedidos en la página de promociones (2026-12-07). Se puede correr más de una vez.
-- Correr en el SQL Editor de Supabase ANTES de desplegar el código nuevo.

-- Horario de pedidos de la página de promociones: {activo, dias: {"1": {desde: "08:00", hasta: "17:00"}, …}}
-- (1 = lunes … 7 = domingo; el día que no está, no se reciben). Fuera de horario no se puede pedir.
alter table negocios add column if not exists promos_horario jsonb;
