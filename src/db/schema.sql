-- =========================================================
-- Nanotap Loyalty — esquema de base de datos (Supabase / Postgres 15+)
--
-- Ejecutar completo en el SQL Editor de Supabase. Es re-ejecutable.
-- Base: sección 5 de la especificación técnica. Agregados (ver README,
-- "Supuestos y desviaciones"):
--   * clientes.acepto_terminos_en       evidencia legal del consentimiento (sec. 12)
--   * wallet_passes.auth_token          authenticationToken del protocolo de Apple
--   * wallet_sync_pendientes            cola de reintentos hacia los wallets (RNF-03)
--   * funciones sumar_sello / canjear_premio   cambios atómicos de sellos + auditoría
--   * vista negocios_resumen            panel del operador (RF-08)
--   * RLS activado sin políticas: solo la service_role (el backend) accede
-- =========================================================

-- =========================================================
-- NEGOCIOS (tenants)
-- =========================================================
create table if not exists negocios (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  slug text unique not null,                 -- usado en la URL pública de inscripción
  logo_url text,
  color_primario text default '#1a1a2e',
  color_secundario text default '#ffffff',
  sellos_para_premio integer not null default 10 check (sellos_para_premio between 1 and 30),
  descripcion_premio text not null default 'Producto gratis',
  activo boolean not null default true,
  creado_en timestamptz not null default now(),
  sello_url text,                            -- imagen de la estampa (si es null, se usa el logo)
  color_fondo_sellos text,                   -- fondo de la zona de estampas (si es null, el color de la tarjeta)
  reglas text,                               -- reglas del programa, una por línea (si es null, las sugeridas)
  estampas_urls jsonb not null default '[]', -- imagen propia de cada estampa, por posición (null = la general)
  estampa_final_url text,                    -- imagen de la última estampa (la del premio), sea cual sea la cantidad
  estampas_pendientes text not null default 'gris'
    check (estampas_pendientes in ('gris', 'ocultas')), -- gris: la imagen en gris; ocultas: círculo vacío
  ocultar_nombre boolean not null default false, -- no mostrar el nombre junto al logo (Apple), si el logo ya lo trae
  -- Niveles por temporada (ver services/niveles.service.js)
  niveles_activos boolean not null default false,
  niveles jsonb,                               -- [{clave, tarjetas, premio}] (null = valores por defecto)
  temporada_meses integer not null default 3 check (temporada_meses between 1 and 12),
  temporada_inicio date,                       -- inicio de la primera temporada; las siguientes se encadenan
  temporada_sincronizada text,                 -- última temporada enviada a las tarjetas (para refrescarlas al cambiar)
  -- Reinicio por inactividad: si pasan estos meses sin estampas ni canjes, las
  -- estampas del cliente vuelven a cero (null = nunca). Ver reiniciar_inactivos().
  inactividad_meses integer check (inactividad_meses between 1 and 36),
  -- Foto de fondo de la zona de estampas (en vez del color) y su efecto.
  fondo_estampas_url text,
  fondo_estampas_efecto text not null default 'nitida'
    check (fondo_estampas_efecto in ('nitida', 'borrosa', 'oscura', 'borrosa_oscura', 'clara', 'byn', 'color')),
  -- Suscripción del negocio a Nanotap (la anota el operador; vence 6 o 12 meses después del inicio).
  suscripcion_plan text check (suscripcion_plan in ('semestral', 'anual')),
  suscripcion_inicio date,
  -- Programa de puntos o de cashback (en vez de estampas). Ver services/puntos.service.js
  -- y services/cashback.service.js. Los dos guardan el saldo en clientes.puntos y usan
  -- las mismas reglas de compra (factura, tope y espera).
  tipo_programa text not null default 'estampas' check (tipo_programa in ('estampas', 'puntos', 'cashback', 'ruta')),
  colones_por_punto integer not null default 1000 check (colones_por_punto between 1 and 1000000),
  premios_puntos jsonb not null default '[]',     -- catálogo: [{id, nombre, puntos}]
  puntos_factura_obligatoria boolean not null default false,
  puntos_tope_compra integer check (puntos_tope_compra > 0), -- por encima, solo un administrador (null = sin tope)
  puntos_espera_minutos integer check (puntos_espera_minutos between 1 and 1440), -- entre compras del mismo cliente
  -- Cashback: el % de cada compra que vuelve como saldo en colones, y el saldo mínimo para usarlo (null = cualquiera).
  cashback_porcentaje numeric(4, 1) not null default 5 check (cashback_porcentaje between 0.5 and 50),
  cashback_minimo integer check (cashback_minimo > 0),
  -- La franja de cashback lleva escrito "5 % de cashback"; false = solo la foto (una portada propia).
  cashback_texto_franja boolean not null default true,
  -- Premios sorpresa (solo estampas): cada estampa tiene esta probabilidad (%) de traer uno de
  -- sorpresas_premios (lista de nombres; uno repetido sale más seguido). Máximo uno por tarjeta
  -- y, si hay tope, tantos al mes en todo el negocio.
  sorpresas_activas boolean not null default false,
  sorpresas_probabilidad numeric(4, 1) not null default 5 check (sorpresas_probabilidad between 0.5 and 50),
  sorpresas_premios jsonb not null default '[]',
  sorpresas_tope_mes integer check (sorpresas_tope_mes > 0),
  sorpresa_estampa_url text -- imagen de la estampa en la que salió la sorpresa (null = la normal)
);
-- Para bases creadas antes de que existieran estas columnas:
alter table negocios add column if not exists sello_url text;
alter table negocios add column if not exists color_fondo_sellos text;
alter table negocios add column if not exists reglas text;
alter table negocios add column if not exists estampas_urls jsonb not null default '[]';
alter table negocios add column if not exists estampa_final_url text;
alter table negocios add column if not exists estampas_pendientes text not null default 'gris'
  check (estampas_pendientes in ('gris', 'ocultas'));
alter table negocios add column if not exists ocultar_nombre boolean not null default false;
alter table negocios add column if not exists niveles_activos boolean not null default false;
alter table negocios add column if not exists niveles jsonb;
alter table negocios add column if not exists temporada_meses integer not null default 3
  check (temporada_meses between 1 and 12);
alter table negocios add column if not exists temporada_inicio date;
alter table negocios add column if not exists temporada_sincronizada text;
alter table negocios add column if not exists inactividad_meses integer check (inactividad_meses between 1 and 36);
-- Al principio el plazo se medía en días: se pasa a meses (730 días → 24 meses) y se quita la columna vieja.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'negocios' and column_name = 'inactividad_dias') then
    update negocios set inactividad_meses = greatest(1, least(36, round(inactividad_dias / 30.4375)))::int
     where inactividad_dias is not null and inactividad_meses is null;
    drop view if exists negocios_resumen;
    alter table negocios drop column inactividad_dias;
  end if;
end;
$$;
alter table negocios add column if not exists fondo_estampas_url text;
alter table negocios add column if not exists fondo_estampas_efecto text not null default 'nitida'
  check (fondo_estampas_efecto in ('nitida', 'borrosa', 'oscura', 'borrosa_oscura', 'clara', 'byn', 'color'));
alter table negocios add column if not exists suscripcion_plan text check (suscripcion_plan in ('semestral', 'anual'));
alter table negocios add column if not exists suscripcion_inicio date;
alter table negocios add column if not exists tipo_programa text not null default 'estampas'
  check (tipo_programa in ('estampas', 'puntos'));
alter table negocios add column if not exists colones_por_punto integer not null default 1000
  check (colones_por_punto between 1 and 1000000);
alter table negocios add column if not exists premios_puntos jsonb not null default '[]';
alter table negocios add column if not exists puntos_factura_obligatoria boolean not null default false;
alter table negocios add column if not exists puntos_tope_compra integer check (puntos_tope_compra > 0);
alter table negocios add column if not exists puntos_espera_minutos integer check (puntos_espera_minutos between 1 and 1440);
alter table negocios drop constraint if exists negocios_tipo_programa_check;
alter table negocios add constraint negocios_tipo_programa_check check (tipo_programa in ('estampas', 'puntos', 'cashback', 'ruta'));
alter table negocios add column if not exists cashback_porcentaje numeric(4, 1) not null default 5
  check (cashback_porcentaje between 0.5 and 50);
alter table negocios add column if not exists cashback_minimo integer check (cashback_minimo > 0);
alter table negocios add column if not exists cashback_texto_franja boolean not null default true;
alter table negocios add column if not exists sorpresas_activas boolean not null default false;
alter table negocios add column if not exists sorpresas_probabilidad numeric(4, 1) not null default 5
  check (sorpresas_probabilidad between 0.5 and 50);
alter table negocios add column if not exists sorpresas_premios jsonb not null default '[]';
alter table negocios add column if not exists sorpresas_tope_mes integer check (sorpresas_tope_mes > 0);
alter table negocios add column if not exists sorpresa_estampa_url text;
-- Prueba gratuita: hasta cuándo. Al vencer, el worker desactiva el negocio (el valor se
-- conserva para mostrar «Prueba vencida»). null = sin prueba.
alter table negocios add column if not exists prueba_hasta timestamptz;
-- Temporada festiva: la festividad elegida y sus fechas (días en Costa Rica; sin fecha =
-- sin límite por ese lado). Mientras está vigente, la tarjeta usa la estampa y el fondo de
-- la festividad (y sus colores, si festivo_colores). festivos_marca: logo, estampa o fondo
-- propios del negocio para cada festividad ({"navidad": {"logo_url": …}}).
-- festivo_sincronizado: la festividad que ya tienen las tarjetas (el worker las refresca al cambiar).
alter table negocios add column if not exists festivo text
  check (festivo in ('navidad', 'san_valentin', 'madres', 'independencia', 'halloween'));
alter table negocios add column if not exists festivo_inicio date;
alter table negocios add column if not exists festivo_fin date;
alter table negocios add column if not exists festivo_colores boolean not null default false;
alter table negocios add column if not exists festivos_marca jsonb not null default '{}';
alter table negocios add column if not exists festivo_sincronizado text;
-- Mensajes a los clientes (notificaciones masivas): el operador los habilita por negocio y el
-- administrador del negocio los envía (hasta 4 al mes). mensaje_actual: el último enviado; va
-- en el reverso de la tarjeta de Apple, y al cambiar el iPhone muestra la notificación.
alter table negocios add column if not exists notificaciones_activas boolean not null default false;
alter table negocios add column if not exists mensaje_actual text;
alter table negocios add column if not exists mensaje_actual_en timestamptz;
-- Ruta de emprendedores (tipo_programa 'ruta', para eventos): una sola tarjeta con una estampa por
-- emprendimiento (parada). ruta_paradas: [{id, nombre, logo_url}], hasta 12. Cada parada tiene su
-- usuario de staff (staff.parada_id), que solo puede poner su estampa. Las estampas se acomodan en el
-- orden en que el cliente visita los puestos (clientes.ruta_visitas). Ver services/ruta.service.js.
alter table negocios add column if not exists ruta_paradas jsonb not null default '[]';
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
-- Clientes que son negocios: el formulario de inscripción pide el nombre comercial y la cédula jurídica.
alter table negocios add column if not exists clientes_empresa boolean not null default false;
-- Mensajes sin límite (ni 4 al mes ni uno por día) para un negocio en particular; lo activa el operador.
alter table negocios add column if not exists notificaciones_sin_limite boolean not null default false;
-- Portada de la página de promociones: false = solo la foto, sin el título ni la franja oscura encima.
alter table negocios add column if not exists promos_portada_texto boolean not null default true;
-- Horario de pedidos de la página de promociones: {activo, dias: {"1": {desde: "08:00", hasta: "17:00"}, …}}
-- (1 = lunes … 7 = domingo; el día que no está, no se reciben). Fuera de horario no se puede pedir.
alter table negocios add column if not exists promos_horario jsonb;
-- Puntos: false = la franja de la tarjeta es solo la foto (o el color), sin la barra de avance encima.
alter table negocios add column if not exists puntos_barra boolean not null default true;
-- El formulario pide el código de cliente que el negocio ya usa en su sistema (ej. 1043); se guarda en
-- clientes.codigo_externo y sirve para buscar al cliente y para cargar compras.
alter table negocios add column if not exists pide_codigo_cliente boolean not null default false;

-- =========================================================
-- STAFF (usuarios del negocio que suman sellos)
-- =========================================================
create table if not exists staff (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  usuario text not null,
  password_hash text not null,                -- bcrypt, nunca texto plano
  nombre text,
  activo boolean not null default true,
  creado_en timestamptz not null default now(),
  rol text not null default 'staff' check (rol in ('staff', 'administrador')), -- administrador: ve el análisis
  unique (negocio_id, usuario)
);
alter table staff add column if not exists rol text not null default 'staff'
  check (rol in ('staff', 'administrador'));
-- Ruta de emprendedores: el puesto (id de negocios.ruta_paradas) cuya estampa pone este usuario.
alter table staff add column if not exists parada_id text;

-- =========================================================
-- CLIENTES FINALES
-- =========================================================
create table if not exists clientes (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  nombre text not null,
  primer_apellido text,
  segundo_apellido text,
  telefono text not null,                     -- normalizado: solo dígitos, sin prefijo 506
  correo text,                                -- obligatorio al inscribirse; los importados pueden no tenerlo
  fecha_nacimiento date,
  identificacion text,
  acepto_terminos boolean not null default false,
  acepto_terminos_en timestamptz,             -- fecha/hora del consentimiento (Ley 8968)
  codigo_qr text unique not null,             -- ej. "POD-2026-D5471AC9"
  sellos_actuales integer not null default 0 check (sellos_actuales >= 0),
  premios_canjeados integer not null default 0 check (premios_canjeados >= 0),
  creado_en timestamptz not null default now(),
  ultima_actividad timestamptz not null default now(), -- último sello o canje (o la inscripción)
  puntos integer not null default 0 check (puntos >= 0), -- saldo, en negocios con programa de puntos
  sorpresa_pendiente text, -- el premio sorpresa más reciente sin entregar (copia de premios_sorpresa, para las tarjetas)
  sorpresa_estampa integer, -- en qué estampa de la tarjeta actual salió la sorpresa (se dibuja con su imagen)
  unique (negocio_id, telefono)
);
alter table clientes add column if not exists puntos integer not null default 0 check (puntos >= 0);
alter table clientes add column if not exists sorpresa_pendiente text;
alter table clientes add column if not exists sorpresa_estampa integer;
-- Ruta de emprendedores: ids de las paradas visitadas, en el orden en que las visitó.
alter table clientes add column if not exists ruta_visitas jsonb not null default '[]';
-- Clientes que son negocios (ej. pulperías de una distribuidora): su nombre comercial; la cédula
-- jurídica va en identificacion. importado_en: vino de un archivo (importar_clientes); no ha aceptado
-- los términos hasta que llena el formulario para sacar su tarjeta.
alter table clientes add column if not exists nombre_comercial text;
alter table clientes add column if not exists importado_en timestamptz;
alter table clientes alter column correo drop not null;
-- Código de cliente del sistema propio del negocio (ej. Celicsa: 1043). No se repite en el negocio.
alter table clientes add column if not exists codigo_externo text;
create unique index if not exists idx_clientes_codigo_externo on clientes(negocio_id, codigo_externo) where codigo_externo is not null;

-- =========================================================
-- EVENTOS DE SELLOS Y CANJES (auditoría completa)
-- =========================================================
create table if not exists sellos_eventos (
  id uuid primary key default gen_random_uuid(),
  cliente_id uuid not null references clientes(id) on delete cascade,
  staff_id uuid references staff(id) on delete set null,
  -- reinicio: volvió a cero por inactividad; puntos / canje_puntos: programa de puntos
  tipo text not null check (tipo in ('sello', 'canje', 'reinicio', 'puntos', 'canje_puntos', 'anulacion', 'ajuste')),
  creado_en timestamptz not null default now(),
  cantidad integer,  -- puntos sumados (+) o gastados (-)
  monto integer,     -- monto de la compra en colones
  factura text,      -- número de factura (normalizado)
  premio text        -- premio canjeado con puntos
);
alter table sellos_eventos drop constraint if exists sellos_eventos_tipo_check;
alter table sellos_eventos add constraint sellos_eventos_tipo_check
  check (tipo in ('sello', 'canje', 'reinicio', 'puntos', 'canje_puntos', 'anulacion', 'ajuste'));
alter table sellos_eventos add column if not exists cantidad integer;
alter table sellos_eventos add column if not exists monto integer;
alter table sellos_eventos add column if not exists factura text;
alter table sellos_eventos add column if not exists premio text;
alter table sellos_eventos add column if not exists parada text; -- ruta: el puesto que puso la estampa
-- Anulaciones (devoluciones o errores): la compra queda marcada (anulado_en, anulado_por, motivo) y
-- se agrega un evento 'anulacion' que resta, con evento_anulado = la compra. lote: compras importadas
-- de un archivo (ver importaciones).
alter table sellos_eventos add column if not exists anulado_en timestamptz;
alter table sellos_eventos add column if not exists anulado_por uuid references staff(id) on delete set null;
alter table sellos_eventos add column if not exists motivo text;
alter table sellos_eventos add column if not exists evento_anulado uuid references sellos_eventos(id) on delete set null;
alter table sellos_eventos add column if not exists lote uuid;

-- clientes.ultima_actividad en bases creadas antes: se toma del historial, o de
-- la inscripción si nunca volvió.
alter table clientes add column if not exists ultima_actividad timestamptz;
update clientes c
   set ultima_actividad = coalesce((select max(e.creado_en) from sellos_eventos e
                                     where e.cliente_id = c.id and e.tipo in ('sello', 'canje')), c.creado_en)
 where c.ultima_actividad is null;
alter table clientes alter column ultima_actividad set default now();
alter table clientes alter column ultima_actividad set not null;

-- =========================================================
-- PASSES EMITIDOS (uno por cliente por plataforma)
-- =========================================================
create table if not exists wallet_passes (
  id uuid primary key default gen_random_uuid(),
  cliente_id uuid not null references clientes(id) on delete cascade,
  plataforma text not null check (plataforma in ('apple', 'google')),
  serial_number text not null unique,         -- Apple: serialNumber propio; Google: objectId
  auth_token text,                            -- Apple: authenticationToken del pass
  ultima_actualizacion timestamptz not null default now(),  -- Apple: "versión" del pass
  unique (cliente_id, plataforma)
);

-- =========================================================
-- REGISTROS DE DISPOSITIVO (solo necesario para Apple Wallet)
-- =========================================================
create table if not exists apple_device_registrations (
  id uuid primary key default gen_random_uuid(),
  device_library_identifier text not null,
  pass_type_identifier text not null,
  serial_number text not null,
  push_token text not null,
  creado_en timestamptz not null default now(),
  unique (device_library_identifier, pass_type_identifier, serial_number)
);

-- =========================================================
-- COLA DE REINTENTOS HACIA LOS WALLETS (RNF-03)
-- Si Apple/Google fallan, el sello ya quedó guardado; aquí se anota
-- la notificación pendiente y un worker la reintenta con backoff.
-- =========================================================
create table if not exists wallet_sync_pendientes (
  id uuid primary key default gen_random_uuid(),
  cliente_id uuid not null references clientes(id) on delete cascade,
  plataforma text not null check (plataforma in ('apple', 'google')),
  intentos integer not null default 0,
  proximo_intento timestamptz not null default now(),
  ultimo_error text,
  creado_en timestamptz not null default now(),
  unique (cliente_id, plataforma)
);

-- =========================================================
-- FACTURAS YA USADAS PARA SUMAR PUNTOS
-- Una factura suma puntos una sola vez por negocio, aunque se borre el cliente.
-- =========================================================
create table if not exists facturas_puntos (
  negocio_id uuid not null references negocios(id) on delete cascade,
  factura text not null,
  cliente_id uuid references clientes(id) on delete set null,
  creado_en timestamptz not null default now(),
  primary key (negocio_id, factura)
);

-- Enlaces que se envían al correo del cliente cuando alguien intenta inscribirse con un
-- teléfono que ya tiene tarjeta: solo quien abre su correo ve la tarjeta. Se guarda el
-- hash del token, nunca el token. Valen 24 horas.
create table if not exists enlaces_tarjeta (
  id uuid primary key default gen_random_uuid(),
  cliente_id uuid not null references clientes(id) on delete cascade,
  token_hash text not null unique,
  creado_en timestamptz not null default now(),
  expira_en timestamptz not null
);
create index if not exists idx_enlaces_tarjeta_cliente on enlaces_tarjeta(cliente_id, creado_en);

-- Premios sorpresa que salieron al sumar una estampa (sumar_sello) y su entrega.
create table if not exists premios_sorpresa (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  cliente_id uuid not null references clientes(id) on delete cascade,
  premio text not null,
  estampa integer not null,                 -- en qué estampa salió (ej. la 3 de 10)
  creado_en timestamptz not null default now(),
  entregado_en timestamptz,                 -- null = pendiente
  entregado_por uuid references staff(id) on delete set null
);
create index if not exists idx_premios_sorpresa_negocio on premios_sorpresa(negocio_id, creado_en);
create index if not exists idx_premios_sorpresa_cliente on premios_sorpresa(cliente_id, creado_en);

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

-- Categorías de promociones (ej. Cervezas, Refrescos, Combos): el cliente filtra por ellas.
create table if not exists promos_categorias (
  id uuid primary key default gen_random_uuid(),
  negocio_id uuid not null references negocios(id) on delete cascade,
  nombre text not null,
  orden integer not null default 0,
  creado_en timestamptz not null default now()
);
create unique index if not exists idx_promos_categorias_nombre on promos_categorias(negocio_id, lower(nombre));
-- Al borrar una categoría, sus promociones quedan sin categoría.
alter table promos add column if not exists categoria_id uuid references promos_categorias(id) on delete set null;
-- Precios (colones): el normal y el de la oferta (el cliente ve el normal tachado). precio_unidad: "por caja".
alter table promos add column if not exists precio integer check (precio > 0);
alter table promos add column if not exists precio_oferta integer check (precio_oferta > 0);
alter table promos add column if not exists precio_unidad text;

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
  tipo text not null check (tipo in ('visita', 'vista', 'pedido', 'busqueda')),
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
-- busqueda: lo que el cliente escribió en el buscador (termino), para ver qué buscan.
alter table promos_eventos drop constraint if exists promos_eventos_tipo_check;
alter table promos_eventos add constraint promos_eventos_tipo_check check (tipo in ('visita', 'vista', 'pedido', 'busqueda'));
alter table promos_eventos add column if not exists termino text;
-- Carrito: un pedido con varias promociones = un evento 'pedido' por promoción, con el mismo pedido_id
-- y su cantidad. Un pedido viejo (sin pedido_id) cuenta solo, con cantidad 1.
alter table promos_eventos add column if not exists pedido_id uuid;
alter table promos_eventos add column if not exists cantidad integer check (cantidad between 1 and 999);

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

create index if not exists idx_clientes_negocio on clientes(negocio_id);
create index if not exists idx_sellos_eventos_cliente on sellos_eventos(cliente_id);
create index if not exists idx_apple_devices_serial on apple_device_registrations(serial_number);
create index if not exists idx_wallet_sync_proximo on wallet_sync_pendientes(proximo_intento);
create index if not exists idx_sellos_eventos_creado on sellos_eventos(creado_en);

-- =========================================================
-- VISTA PARA EL PANEL DEL OPERADOR (RF-08)
-- =========================================================
-- Se vuelve a crear entera: "create or replace view" no permite quitar ni reordenar columnas.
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

-- =========================================================
-- SUMAR SELLO (RF-05)
-- Atómico: incrementa, registra el evento y marca el pass Apple como
-- modificado en una sola transacción. Verifica el tenant (RF-04).
-- =========================================================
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

-- El staff entrega un premio sorpresa pendiente.
create or replace function entregar_sorpresa(p_sorpresa_id uuid, p_negocio_id uuid, p_staff_id uuid)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_cliente_id uuid;
  v_s premios_sorpresa%rowtype;
begin
  -- Primero el cliente (mismo orden de bloqueo que sumar_sello), después el premio.
  select cliente_id into v_cliente_id from premios_sorpresa where id = p_sorpresa_id;
  if not found then raise exception 'sorpresa_no_encontrada'; end if;
  perform 1 from clientes where id = v_cliente_id for update;
  select * into v_s from premios_sorpresa where id = p_sorpresa_id for update;
  if v_s.negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  if not (select activo from negocios where id = p_negocio_id) then raise exception 'negocio_inactivo'; end if;
  if v_s.entregado_en is not null then raise exception 'sorpresa_ya_entregada'; end if;

  update premios_sorpresa set entregado_en = now(), entregado_por = p_staff_id where id = p_sorpresa_id;
  update clientes
     set sorpresa_pendiente = (select premio from premios_sorpresa
                                where cliente_id = v_cliente_id and entregado_en is null
                                order by creado_en desc limit 1),
         ultima_actividad = now()
   where id = v_cliente_id;
  update wallet_passes set ultima_actualizacion = now() where cliente_id = v_cliente_id;

  return json_build_object('premio', v_s.premio, 'cliente_id', v_cliente_id);
end;
$$;

-- =========================================================
-- CANJEAR PREMIO (RF-06)
-- Resta sellos_para_premio (no resetea a cero) para no perder sellos extra.
-- =========================================================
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

-- =========================================================
-- RUTA DE EMPRENDEDORES: el puesto pone SU estampa
-- El puesto sale del usuario de staff (staff.parada_id), nunca del navegador. Cada
-- puesto una sola vez por cliente; la estampa va al final de clientes.ruta_visitas,
-- así la tarjeta muestra los puestos en el orden en que los visitó.
-- =========================================================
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

-- Resumen de la ruta para el organizador: visitas de cada puesto, personas inscritas,
-- cuántas completaron la meta y cuántas ya retiraron el premio.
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

-- =========================================================
-- SUMAR PUNTOS (programa de puntos) o SALDO (programa de cashback)
-- Los puntos los calcula la base de datos a partir del monto: el navegador
-- nunca dice cuántos. Con cashback, lo que se suma es el % de la compra en
-- colones (hacia abajo). Todas las reglas del negocio se revisan aquí, dentro de la
-- misma transacción que suma: factura obligatoria y sin repetir, tope por
-- compra (p_sin_tope = el staff es administrador) y espera entre compras.
-- =========================================================
create or replace function sumar_puntos(
  p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid,
  p_monto integer, p_factura text default null, p_sin_tope boolean default false
)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_negocio_id uuid;
  v_n negocios%rowtype;
  v_puntos integer;
  v_saldo integer;
  -- Misma factura escrita con espacios o minúsculas = la misma factura.
  v_factura text := nullif(upper(regexp_replace(coalesce(p_factura, ''), '\s', '', 'g')), '');
begin
  select c.negocio_id into v_negocio_id from clientes c where c.id = p_cliente_id for update;
  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  select * into v_n from negocios where id = p_negocio_id;
  if not v_n.activo then raise exception 'negocio_inactivo'; end if;
  if v_n.tipo_programa not in ('puntos', 'cashback') then raise exception 'programa_de_estampas'; end if;
  if p_monto is null or p_monto <= 0 or p_monto > 100000000 then raise exception 'monto_invalido'; end if;
  if v_n.puntos_factura_obligatoria and v_factura is null then raise exception 'factura_requerida'; end if;
  if v_n.puntos_tope_compra is not null and p_monto > v_n.puntos_tope_compra and not coalesce(p_sin_tope, false) then
    raise exception 'monto_sobre_tope';
  end if;
  if v_n.puntos_espera_minutos is not null and exists (
       select 1 from sellos_eventos
        where cliente_id = p_cliente_id and tipo = 'puntos'
          and creado_en > now() - make_interval(mins => v_n.puntos_espera_minutos)) then
    raise exception 'compra_muy_seguida';
  end if;

  if v_n.tipo_programa = 'cashback' then
    v_puntos := floor(p_monto * v_n.cashback_porcentaje / 100)::integer;
    if v_puntos < 1 then raise exception 'monto_sin_cashback'; end if;
  else
    v_puntos := p_monto / v_n.colones_por_punto; -- división entera: se redondea hacia abajo
    if v_puntos < 1 then raise exception 'monto_insuficiente'; end if;
  end if;

  if v_factura is not null then
    begin
      insert into facturas_puntos (negocio_id, factura, cliente_id) values (p_negocio_id, v_factura, p_cliente_id);
    exception when unique_violation then
      raise exception 'factura_repetida';
    end;
  end if;

  update clientes set puntos = puntos + v_puntos, ultima_actividad = now()
   where id = p_cliente_id returning puntos into v_saldo;
  insert into sellos_eventos (cliente_id, staff_id, tipo, cantidad, monto, factura)
  values (p_cliente_id, p_staff_id, 'puntos', v_puntos, p_monto, v_factura);
  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object('puntos_actuales', v_saldo, 'puntos_sumados', v_puntos, 'monto', p_monto);
end;
$$;

-- =========================================================
-- CANJEAR PUNTOS por un premio del catálogo del negocio (premios_puntos)
-- =========================================================
create or replace function canjear_puntos(p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid, p_premio_id text)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_negocio_id uuid;
  v_n negocios%rowtype;
  v_premio jsonb;
  v_costo integer;
  v_saldo integer;
  v_premios integer;
begin
  select c.negocio_id, c.puntos into v_negocio_id, v_saldo from clientes c where c.id = p_cliente_id for update;
  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  select * into v_n from negocios where id = p_negocio_id;
  if not v_n.activo then raise exception 'negocio_inactivo'; end if;
  if v_n.tipo_programa <> 'puntos' then raise exception 'programa_sin_catalogo'; end if;

  select e.valor into v_premio
    from jsonb_array_elements(v_n.premios_puntos) as e(valor)
   where e.valor->>'id' = p_premio_id
   limit 1;
  if v_premio is null then raise exception 'premio_no_encontrado'; end if;
  v_costo := (v_premio->>'puntos')::integer;
  if v_saldo < v_costo then raise exception 'puntos_insuficientes'; end if;

  update clientes
     set puntos = puntos - v_costo, premios_canjeados = premios_canjeados + 1, ultima_actividad = now()
   where id = p_cliente_id
   returning puntos, premios_canjeados into v_saldo, v_premios;
  insert into sellos_eventos (cliente_id, staff_id, tipo, cantidad, premio)
  values (p_cliente_id, p_staff_id, 'canje_puntos', -v_costo, v_premio->>'nombre');
  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object('puntos_actuales', v_saldo, 'premios_canjeados', v_premios,
                           'premio', v_premio->>'nombre', 'puntos_usados', v_costo);
end;
$$;

-- Puntos ganados por un cliente en un rango (para los niveles por temporada).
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

-- =========================================================
-- USAR SALDO (programa de cashback)
-- El cliente paga parte de su compra con el saldo: se resta lo que el staff
-- digita, nunca más de lo que tiene. Si el negocio fija un saldo mínimo, el
-- cliente tiene que haberlo alcanzado para usarlo.
-- =========================================================
create or replace function usar_cashback(p_cliente_id uuid, p_negocio_id uuid, p_staff_id uuid, p_monto integer)
returns json
language plpgsql
set search_path = public
as $$
declare
  v_negocio_id uuid;
  v_n negocios%rowtype;
  v_saldo integer;
  v_usos integer;
begin
  select c.negocio_id, c.puntos into v_negocio_id, v_saldo from clientes c where c.id = p_cliente_id for update;
  if not found then raise exception 'cliente_no_encontrado'; end if;
  if v_negocio_id <> p_negocio_id then raise exception 'cliente_de_otro_negocio'; end if;
  select * into v_n from negocios where id = p_negocio_id;
  if not v_n.activo then raise exception 'negocio_inactivo'; end if;
  if v_n.tipo_programa <> 'cashback' then raise exception 'programa_sin_cashback'; end if;
  if p_monto is null or p_monto <= 0 or p_monto > 100000000 then raise exception 'monto_invalido'; end if;
  if v_n.cashback_minimo is not null and v_saldo < v_n.cashback_minimo then raise exception 'saldo_bajo_minimo'; end if;
  if p_monto > v_saldo then raise exception 'saldo_insuficiente'; end if;

  update clientes
     set puntos = puntos - p_monto, premios_canjeados = premios_canjeados + 1, ultima_actividad = now()
   where id = p_cliente_id
   returning puntos, premios_canjeados into v_saldo, v_usos;
  insert into sellos_eventos (cliente_id, staff_id, tipo, cantidad, monto, premio)
  values (p_cliente_id, p_staff_id, 'canje_puntos', -p_monto, p_monto, 'Saldo de cashback');
  update wallet_passes set ultima_actualizacion = now() where cliente_id = p_cliente_id;

  return json_build_object('puntos_actuales', v_saldo, 'premios_canjeados', v_usos, 'usado', p_monto);
end;
$$;

-- Colones comprados por un cliente en un rango (niveles por temporada con cashback).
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

-- =========================================================
-- REFRESCAR TODAS LAS TARJETAS DE UN NEGOCIO
-- Se usa cuando cambia la marca o la regla del premio: marca los passes
-- Apple como modificados y los encola para enviarles push.
-- (Google se actualiza de una vez parcheando la clase del negocio.)
-- =========================================================
create or replace function encolar_sync_negocio(p_negocio_id uuid)
returns integer
language plpgsql
set search_path = public
as $$
declare
  v_total integer;
begin
  update wallet_passes wp
     set ultima_actualizacion = now()
    from clientes c
   where c.id = wp.cliente_id and c.negocio_id = p_negocio_id;

  insert into wallet_sync_pendientes (cliente_id, plataforma)
  select wp.cliente_id, wp.plataforma
    from wallet_passes wp join clientes c on c.id = wp.cliente_id
   where c.negocio_id = p_negocio_id
  on conflict (cliente_id, plataforma)
  do update set proximo_intento = now(), intentos = 0;

  get diagnostics v_total = row_count;
  return v_total;
end;
$$;

-- =========================================================
-- REINICIO POR INACTIVIDAD
-- En los negocios que lo usan, deja en cero las estampas de quien lleva más de
-- inactividad_meses sin sello ni canje (también un premio sin canjear), lo anota
-- en el historial y encola sus tarjetas. Si a la vez el staff le suma un sello,
-- el update espera ese bloqueo y vuelve a evaluar la fecha: ya no lo reinicia.
-- Devuelve cuántos clientes se reiniciaron.
-- =========================================================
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

-- =========================================================
-- ANÁLISIS (panel del dueño del negocio y del operador)
-- Todo se agrupa en hora de Costa Rica. p_unidad: 'day', 'week' o 'month'.
-- El período anterior (para comparar) es uno de igual duración justo antes.
-- =========================================================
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

-- =========================================================
-- MENSAJES A LOS CLIENTES (notificaciones masivas)
-- El administrador del negocio crea el mensaje (ya o programado); el worker lo envía a
-- todas las tarjetas. Máximo p_tope al mes (mes de Costa Rica) y uno por día; los
-- cancelados no cuentan. El bloqueo del negocio evita pasarse con dos envíos a la vez.
-- =========================================================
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
    'pedidos', (select count(distinct coalesce(pedido_id::text, id::text)) from ev where tipo = 'pedido'),
    'unidades', (select coalesce(sum(coalesce(cantidad, 1)), 0) from ev where tipo = 'pedido'),
    'pedidos_sin_vendedor', (select count(distinct coalesce(pedido_id::text, id::text)) from ev where tipo = 'pedido' and vendedor_id is null and vendedor_nombre is null),
    'negocios', (select count(distinct lower(negocio_cliente)) from ev where tipo = 'pedido' and negocio_cliente is not null),
    'por_origen', json_build_object(
      'nfc', (select count(*) from ev where tipo = 'visita' and origen = 'nfc'),
      'qr', (select count(*) from ev where tipo = 'visita' and origen = 'qr'),
      'enlace', (select count(*) from ev where tipo = 'visita' and coalesce(origen, 'enlace') = 'enlace')),
    'por_dia', (select coalesce(json_agg(json_build_object(
                   'dia', d.dia,
                   'visitas', (select count(*) from ev where ev.dia = d.dia and tipo = 'visita'),
                   'pedidos', (select count(distinct coalesce(pedido_id::text, id::text)) from ev where ev.dia = d.dia and tipo = 'pedido')) order by d.dia), '[]'::json)
                 from dias d),
    'por_promo', (select coalesce(json_agg(t order by t.pedidos desc, t.vistas desc), '[]'::json) from (
                   select promo_id, max(promo_titulo) as titulo,
                          count(*) filter (where tipo = 'vista') as vistas,
                          count(*) filter (where tipo = 'pedido') as pedidos,
                          coalesce(sum(coalesce(cantidad, 1)) filter (where tipo = 'pedido'), 0) as unidades
                     from ev where tipo in ('vista', 'pedido') and promo_titulo is not null
                    group by promo_id, case when promo_id is null then promo_titulo end) t),
    'busquedas', (select count(*) from ev where tipo = 'busqueda'),
    'mas_buscado', (select coalesce(json_agg(t order by t.veces desc, t.termino), '[]'::json) from (
                   select lower(termino) as termino, count(*) as veces
                     from ev where tipo = 'busqueda' and termino is not null
                    group by 1 order by 2 desc, 1 limit 15) t),
    'por_vendedor', (select coalesce(json_agg(t order by t.pedidos desc, t.visitas desc), '[]'::json) from (
                   select vendedor_id, max(vendedor_nombre) as nombre,
                          count(distinct coalesce(pedido_id::text, id::text)) filter (where tipo = 'pedido') as pedidos,
                          count(*) filter (where tipo = 'visita') as visitas
                     from ev where vendedor_nombre is not null
                    group by vendedor_id, case when vendedor_id is null then vendedor_nombre end) t)
  );
$$;

-- =========================================================
-- ANULAR UNA COMPRA (devolución o error al digitar)
-- Resta los puntos (o el saldo de cashback) que dio la compra, la marca como anulada
-- con el motivo y quién lo hizo, y libera la factura para registrarla de nuevo bien.
-- Si el cliente ya usó esos puntos no se puede: quedaría con saldo negativo.
-- =========================================================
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

-- =========================================================
-- IMPORTAR COMPRAS (archivo del sistema de facturación)
-- p_filas: [{fila, cliente_id, monto, factura}], ya validadas por el backend. Cada fila
-- suma como sumar_puntos, pero sin tope ni espera (es un lote) y con factura obligatoria,
-- que no se repite: volver a subir el mismo archivo no suma dos veces. Una fila con error
-- no detiene las demás; devuelve el resultado de cada una.
-- =========================================================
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

-- =========================================================
-- IMPORTAR CLIENTES (lista de la empresa)
-- p_filas: [{fila, nombre, primer_apellido, segundo_apellido, telefono, correo, identificacion,
-- nombre_comercial, codigo_qr}], ya validadas. Si el teléfono ya existe en el negocio no se
-- duplica: solo se completan los datos que le faltaban. Los importados no han aceptado los
-- términos (acepto_terminos = false) hasta que llenan el formulario para sacar su tarjeta.
-- =========================================================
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

-- =========================================================
-- QUITAR ESTAMPAS, PUNTOS O SALDO (ajuste manual del administrador)
-- Para corregir un error (ej. se sumó de más). Con estampas, puntos o cashback se quita una
-- cantidad; en la ruta, la estampa de un puesto (p_parada). Nunca deja el saldo en negativo.
-- Queda un evento 'ajuste' con la cantidad restada, el motivo y quién lo hizo.
-- =========================================================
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

-- Historial de pedidos de promociones, agrupado: un pedido (carrito) con todas sus promociones.
create or replace function pedidos_promos(p_negocio_id uuid, p_desde timestamptz, p_limite integer, p_salto integer default 0)
returns json
language sql
stable
set search_path = public
as $$
  with ev as (
    select *, coalesce(pedido_id::text, id::text) as clave
      from promos_eventos where negocio_id = p_negocio_id and tipo = 'pedido' and creado_en >= p_desde
  ),
  ped as (
    select clave, min(creado_en) as creado_en, max(negocio_cliente) as negocio_cliente,
           max(vendedor_nombre) as vendedor_nombre, max(origen) as origen,
           json_agg(json_build_object('titulo', promo_titulo, 'cantidad', coalesce(cantidad, 1)) order by id) as items
      from ev group by clave
  )
  select json_build_object(
    'total', (select count(*) from ped),
    'pedidos', (select coalesce(json_agg(p order by p.creado_en desc), '[]'::json)
                  from (select * from ped order by creado_en desc limit p_limite offset p_salto) p)
  );
$$;

-- =========================================================
-- SEGURIDAD
-- RLS sin políticas = la anon/authenticated key de Supabase no puede leer ni
-- escribir nada. El backend usa la service_role, que ignora RLS.
-- =========================================================
alter table negocios enable row level security;
alter table staff enable row level security;
alter table clientes enable row level security;
alter table sellos_eventos enable row level security;
alter table wallet_passes enable row level security;
alter table apple_device_registrations enable row level security;
alter table wallet_sync_pendientes enable row level security;
alter table facturas_puntos enable row level security;
alter table enlaces_tarjeta enable row level security;
alter table premios_sorpresa enable row level security;
alter table notificaciones enable row level security;
alter table promos enable row level security;
alter table vendedores enable row level security;
alter table promos_eventos enable row level security;
alter table promos_categorias enable row level security;
alter table importaciones enable row level security;
alter table tarjetas_nfc enable row level security;
alter table tarjetas_nfc_toques enable row level security;

-- Las funciones no deben poder llamarse vía /rpc con la anon key.
revoke execute on function crear_notificacion(uuid, uuid, text, text, timestamptz, integer) from public;
revoke execute on function tomar_notificaciones_pendientes(integer) from public;
revoke execute on function analisis_promos(uuid, timestamptz, timestamptz) from public;
revoke execute on function anular_compra(uuid, uuid, uuid, text) from public;
revoke execute on function importar_compras(uuid, jsonb, uuid) from public;
revoke execute on function importar_clientes(uuid, jsonb) from public;
revoke execute on function resumen_tarjetas_nfc(uuid, timestamptz) from public;
revoke execute on function quitar_saldo(uuid, uuid, uuid, integer, text, text) from public;
revoke execute on function pedidos_promos(uuid, timestamptz, integer, integer) from public;
revoke execute on function sumar_sello(uuid, uuid, uuid) from public;
revoke execute on function sumar_parada(uuid, uuid, uuid) from public;
revoke execute on function resumen_ruta(uuid) from public;
revoke execute on function canjear_premio(uuid, uuid, uuid) from public;
revoke execute on function encolar_sync_negocio(uuid) from public;
revoke execute on function reiniciar_inactivos() from public;
revoke execute on function sumar_puntos(uuid, uuid, uuid, integer, text, boolean) from public;
revoke execute on function canjear_puntos(uuid, uuid, uuid, text) from public;
revoke execute on function puntos_ganados(uuid, timestamptz, timestamptz) from public;
revoke execute on function usar_cashback(uuid, uuid, uuid, integer) from public;
revoke execute on function compras_en_rango(uuid, timestamptz, timestamptz) from public;
revoke execute on function entregar_sorpresa(uuid, uuid, uuid) from public;
revoke execute on function analisis_negocio(uuid, timestamptz, timestamptz, text, timestamptz, timestamptz) from public;
revoke execute on function analisis_operador(timestamptz, timestamptz, text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function sumar_sello(uuid, uuid, uuid) from anon, authenticated;
    revoke execute on function sumar_parada(uuid, uuid, uuid) from anon, authenticated;
    revoke execute on function resumen_ruta(uuid) from anon, authenticated;
    revoke execute on function canjear_premio(uuid, uuid, uuid) from anon, authenticated;
    revoke execute on function encolar_sync_negocio(uuid) from anon, authenticated;
    revoke execute on function reiniciar_inactivos() from anon, authenticated;
    revoke execute on function sumar_puntos(uuid, uuid, uuid, integer, text, boolean) from anon, authenticated;
    revoke execute on function canjear_puntos(uuid, uuid, uuid, text) from anon, authenticated;
    revoke execute on function puntos_ganados(uuid, timestamptz, timestamptz) from anon, authenticated;
    revoke execute on function usar_cashback(uuid, uuid, uuid, integer) from anon, authenticated;
    revoke execute on function compras_en_rango(uuid, timestamptz, timestamptz) from anon, authenticated;
    revoke execute on function entregar_sorpresa(uuid, uuid, uuid) from anon, authenticated;
    revoke execute on function analisis_negocio(uuid, timestamptz, timestamptz, text, timestamptz, timestamptz) from anon, authenticated;
    revoke execute on function analisis_operador(timestamptz, timestamptz, text) from anon, authenticated;
    revoke execute on function crear_notificacion(uuid, uuid, text, text, timestamptz, integer) from anon, authenticated;
    revoke execute on function tomar_notificaciones_pendientes(integer) from anon, authenticated;
    revoke execute on function analisis_promos(uuid, timestamptz, timestamptz) from anon, authenticated;
    revoke execute on function anular_compra(uuid, uuid, uuid, text) from anon, authenticated;
    revoke execute on function importar_compras(uuid, jsonb, uuid) from anon, authenticated;
    revoke execute on function importar_clientes(uuid, jsonb) from anon, authenticated;
    revoke execute on function resumen_tarjetas_nfc(uuid, timestamptz) from anon, authenticated;
    revoke execute on function quitar_saldo(uuid, uuid, uuid, integer, text, text) from anon, authenticated;
    revoke execute on function pedidos_promos(uuid, timestamptz, integer, integer) from anon, authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function sumar_sello(uuid, uuid, uuid) to service_role;
    grant execute on function sumar_parada(uuid, uuid, uuid) to service_role;
    grant execute on function resumen_ruta(uuid) to service_role;
    grant execute on function canjear_premio(uuid, uuid, uuid) to service_role;
    grant execute on function encolar_sync_negocio(uuid) to service_role;
    grant execute on function reiniciar_inactivos() to service_role;
    grant execute on function sumar_puntos(uuid, uuid, uuid, integer, text, boolean) to service_role;
    grant execute on function canjear_puntos(uuid, uuid, uuid, text) to service_role;
    grant execute on function puntos_ganados(uuid, timestamptz, timestamptz) to service_role;
    grant execute on function usar_cashback(uuid, uuid, uuid, integer) to service_role;
    grant execute on function compras_en_rango(uuid, timestamptz, timestamptz) to service_role;
    grant execute on function entregar_sorpresa(uuid, uuid, uuid) to service_role;
    grant execute on function analisis_negocio(uuid, timestamptz, timestamptz, text, timestamptz, timestamptz) to service_role;
    grant execute on function analisis_operador(timestamptz, timestamptz, text) to service_role;
    grant execute on function crear_notificacion(uuid, uuid, text, text, timestamptz, integer) to service_role;
    grant execute on function tomar_notificaciones_pendientes(integer) to service_role;
    grant execute on function analisis_promos(uuid, timestamptz, timestamptz) to service_role;
    grant execute on function anular_compra(uuid, uuid, uuid, text) to service_role;
    grant execute on function importar_compras(uuid, jsonb, uuid) to service_role;
    grant execute on function importar_clientes(uuid, jsonb) to service_role;
    grant execute on function resumen_tarjetas_nfc(uuid, timestamptz) to service_role;
    grant execute on function quitar_saldo(uuid, uuid, uuid, integer, text, text) to service_role;
    grant execute on function pedidos_promos(uuid, timestamptz, integer, integer) to service_role;
  end if;
end;
$$;
