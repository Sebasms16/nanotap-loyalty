// /api/promos — página pública de promociones con pedido por WhatsApp (/p/:slug) y su
// administración (/admin/:id), que pueden usar el operador y el administrador del negocio.
const crypto = require('node:crypto');
const express = require('express');
const QRCode = require('qrcode');
const env = require('../config/env');
const supabase = require('../db/supabaseClient');
const promos = require('../services/promos.service');
const v = require('../utils/validacion');
const log = require('../utils/logger');
const { aCsv } = require('../utils/csv');
const { HttpError, errorDb } = require('../utils/errores');
const { requiereStaffUOperador } = require('../middlewares/auth.middleware');
const { limitePromos, limitePedidos } = require('../middlewares/limites.middleware');

const router = express.Router();

// El negocio completo: así, si se despliega antes de correr una migración, la página no se cae
// por una columna nueva que todavía no existe (solo ese ajuste queda sin efecto).
const CAMPOS_NEGOCIO = '*';
const CAMPOS_PROMO = 'id, titulo, descripcion, imagen_url, pdf_url, inicio, fin, activa, orden, mensaje, categoria_id, '
  + 'precio, precio_oferta, precio_unidad, creado_en, actualizado_en';
const CAMPOS_CATEGORIA = 'id, nombre, orden';
const CAMPOS_VENDEDOR = 'id, nombre, zona, telefono, codigo, activo, orden, creado_en';

async function negocioPorSlug(slug) {
  const { data, error } = await supabase.from('negocios').select(CAMPOS_NEGOCIO).eq('slug', String(slug).toLowerCase()).maybeSingle();
  if (error) throw errorDb(error, 'buscar negocio de promociones');
  if (!data || !data.activo || !data.promos_activas) throw new HttpError(404, 'Esta página de promociones no existe o no está disponible.');
  return data;
}

async function listar(tabla, campos, negocioId) {
  const { data, error } = await supabase.from(tabla).select(campos).eq('negocio_id', negocioId)
    .order('orden').order('creado_en');
  if (error) throw errorDb(error, `leer ${tabla}`);
  return data;
}

async function registrar(evento) {
  const { error } = await supabase.from('promos_eventos').insert(evento);
  // El análisis no debe impedir que el cliente vea la página o escriba: se anota y se sigue.
  if (error) log.error('no se pudo registrar el evento de promociones', { negocio_id: [evento].flat()[0]?.negocio_id, operacion: 'evento_promos', error });
}

const promoPublica = (p) => ({
  id: p.id, titulo: p.titulo, descripcion: p.descripcion, imagen_url: p.imagen_url, pdf_url: p.pdf_url,
  fin: p.fin, vigencia: promos.textoVigencia(p), categoria_id: p.categoria_id,
  precio: p.precio, precio_oferta: p.precio_oferta, precio_unidad: p.precio_unidad, descuento: promos.porcentajeDescuento(p),
});

// ---------------------------------------------------------------------------
// Página pública
// ---------------------------------------------------------------------------
// ?v=codigo: el enlace de la tarjeta de un vendedor (queda escogido). ?o=nfc|qr: de dónde llegó.
// ?visitante=: número al azar del teléfono, para contar visitantes únicos.
router.get('/p/:slug', limitePromos, async (req, res) => {
  const negocio = await negocioPorSlug(req.params.slug);
  const hoy = promos.hoyCR();
  const [lista, vendedores, categorias] = await Promise.all([
    listar('promos', CAMPOS_PROMO, negocio.id),
    listar('vendedores', CAMPOS_VENDEDOR, negocio.id),
    listar('promos_categorias', CAMPOS_CATEGORIA, negocio.id),
  ]);
  const activos = vendedores.filter((x) => x.activo);
  const deTarjeta = promos.codigoValido(req.query.v) ? activos.find((x) => x.codigo === req.query.v) : null;
  const quien = promos.visitante(req.query.visitante);

  // Una visita por visitante cada 30 minutos (recargar la página no cuenta de nuevo).
  let repetida = false;
  if (quien) {
    const { data } = await supabase.from('promos_eventos').select('id').eq('negocio_id', negocio.id)
      .eq('tipo', 'visita').eq('visitante', quien).gte('creado_en', new Date(Date.now() - 30 * 60000).toISOString()).limit(1);
    repetida = Boolean(data?.length);
  }
  if (!repetida) {
    await registrar({
      negocio_id: negocio.id, tipo: 'visita', origen: promos.origen(req.query.o), visitante: quien,
      vendedor_id: deTarjeta?.id || null, vendedor_nombre: deTarjeta?.nombre || null,
    });
  }

  res.json({
    negocio: {
      nombre: negocio.nombre, slug: negocio.slug, logo_url: negocio.logo_url,
      color_primario: negocio.color_primario, color_secundario: negocio.color_secundario,
      titulo: negocio.promos_titulo, subtitulo: negocio.promos_subtitulo, portada_url: negocio.promos_portada_url,
      portada_texto: negocio.promos_portada_texto !== false, // false = solo la foto
      // Con el enlace de un vendedor, solo él: ni los demás vendedores ni el número general.
      con_numero_general: Boolean(negocio.promos_whatsapp) && !deTarjeta,
      // Horario de pedidos (null = siempre): si está cerrado, se ve pero no se puede pedir.
      horario: promos.estadoHorario(negocio.promos_horario),
    },
    promos: lista.filter((p) => promos.visible(p, hoy)).map(promoPublica),
    // Solo las categorías que tienen alguna promoción visible.
    categorias: categorias.filter((c) => lista.some((p) => p.categoria_id === c.id && promos.visible(p, hoy))),
    // Sin el teléfono: el número se usa recién al pedir (y así cada pedido queda registrado).
    vendedores: (deTarjeta ? [deTarjeta] : activos).map((x) => ({ id: x.id, nombre: x.nombre, zona: x.zona })),
    vendedor_de_tarjeta: deTarjeta?.id || null,
  });
});

// El cliente abrió una promoción.
router.post('/p/:slug/vista', limitePromos, async (req, res) => {
  const negocio = await negocioPorSlug(req.params.slug);
  if (!v.esUuid(req.body.promo_id)) throw new HttpError(404, 'Promoción no encontrada.');
  const { data: promo, error } = await supabase.from('promos').select('id, titulo')
    .eq('id', req.body.promo_id).eq('negocio_id', negocio.id).maybeSingle();
  if (error) throw errorDb(error, 'leer promoción');
  if (!promo) throw new HttpError(404, 'Promoción no encontrada.');
  await registrar({ negocio_id: negocio.id, tipo: 'vista', promo_id: promo.id, promo_titulo: promo.titulo, visitante: promos.visitante(req.body.visitante) });
  res.json({ ok: true });
});

// Lo que el cliente buscó (sin datos personales): para ver qué buscan y no encuentran.
router.post('/p/:slug/busqueda', limitePromos, async (req, res) => {
  const negocio = await negocioPorSlug(req.params.slug);
  const termino = promos.terminoBusqueda(req.body.termino);
  if (termino) {
    await registrar({ negocio_id: negocio.id, tipo: 'busqueda', termino, visitante: promos.visitante(req.body.visitante) });
  }
  res.json({ ok: true });
});

// Pedir por WhatsApp: arma el mensaje, registra el pedido y devuelve el enlace de WhatsApp.
// Una promoción (promo_id) o un carrito (items: [{promo_id, cantidad}]): todo en un solo mensaje.
// vendedor_id null = "no tengo vendedor": va al número general del negocio.
router.post('/p/:slug/pedido', limitePedidos, async (req, res) => {
  const negocio = await negocioPorSlug(req.params.slug);
  // Fuera del horario de pedidos no se envía nada (aunque la página haya quedado abierta).
  const horario = promos.estadoHorario(negocio.promos_horario);
  if (horario && !horario.abierto) {
    const punto = (t) => (t.endsWith('.') ? t : `${t}.`);
    throw new HttpError(409, `Los pedidos por WhatsApp se reciben ${punto(horario.texto)}${horario.proxima ? ` Puede enviarlo ${punto(horario.proxima)}` : ''}`);
  }
  const items = promos.itemsDelPedido(req.body);
  const { data: encontradas, error } = await supabase.from('promos').select(CAMPOS_PROMO)
    .in('id', items.map((it) => it.promo_id)).eq('negocio_id', negocio.id);
  if (error) throw errorDb(error, 'leer promociones del pedido');
  const hoy = promos.hoyCR();
  const porId = new Map(encontradas.filter((p) => promos.visible(p, hoy)).map((p) => [p.id, p]));
  const lineas = items.map((it) => ({ promo: porId.get(it.promo_id), cantidad: it.cantidad }));
  if (lineas.some((l) => !l.promo)) {
    throw new HttpError(404, items.length > 1 ? 'Una de las promociones del carrito ya no está disponible. Quítela e intente de nuevo.' : 'Esta promoción ya no está disponible.');
  }
  const promo = lineas[0].promo;

  let vendedor = null;
  if (req.body.vendedor_id) {
    if (!v.esUuid(req.body.vendedor_id)) throw new HttpError(404, 'Vendedor no encontrado.');
    const { data, error: e } = await supabase.from('vendedores').select(CAMPOS_VENDEDOR)
      .eq('id', req.body.vendedor_id).eq('negocio_id', negocio.id).eq('activo', true).maybeSingle();
    if (e) throw errorDb(e, 'leer vendedor');
    if (!data) throw new HttpError(404, 'Ese vendedor ya no está disponible. Elija otro.');
    vendedor = data;
  }
  const telefono = vendedor ? vendedor.telefono : negocio.promos_whatsapp;
  if (!telefono) throw new HttpError(409, `Elija a su vendedor de la lista. ${negocio.nombre} todavía no tiene un número general de ventas.`);

  const negocioCliente = v.texto(req.body.negocio_cliente, 'nombre de su negocio', { max: 80 });
  const nombreVendedor = vendedor?.nombre.split(' ')[0];
  // Una sola promoción (cantidad 1): el mensaje de siempre (o el propio). Varias: la lista con el total.
  const texto = lineas.length === 1 && lineas[0].cantidad === 1
    ? promos.armarMensaje(promo.mensaje || negocio.promos_mensaje, {
      vendedor: nombreVendedor,
      negocio: negocioCliente,
      promocion: promo.titulo,
      vigencia: promo.fin ? ` (vigente hasta el ${promos.fechaLarga(promo.fin)})` : '',
    })
    : promos.armarPedido(lineas, { vendedor: nombreVendedor, negocio: negocioCliente });
  // Un evento por promoción, con el mismo pedido_id: el análisis cuenta un pedido.
  const pedidoId = crypto.randomUUID();
  const comun = {
    negocio_id: negocio.id, tipo: 'pedido', pedido_id: pedidoId,
    vendedor_id: vendedor?.id || null, vendedor_nombre: vendedor?.nombre || null,
    origen: promos.origen(req.body.origen), visitante: promos.visitante(req.body.visitante), negocio_cliente: negocioCliente,
  };
  await registrar(lineas.map((l) => ({ ...comun, promo_id: l.promo.id, promo_titulo: l.promo.titulo, cantidad: l.cantidad })));
  res.json({ url: promos.urlWhatsapp(promos.numeroWhatsapp(telefono), texto), texto });
});

// ---------------------------------------------------------------------------
// Administración: el operador (cualquier negocio) o el administrador del negocio (si se le activó).
// ---------------------------------------------------------------------------
async function acceso(req, res, next) {
  if (!v.esUuid(req.params.id)) return next(new HttpError(404, 'Negocio no encontrado.'));
  if (req.staff) {
    if (req.staff.negocio_id !== req.params.id) return next(new HttpError(403, 'No tiene acceso a este negocio.'));
    if (req.staff.rol !== 'administrador') return next(new HttpError(403, 'Solo el administrador del negocio puede editar las promociones.'));
  }
  const { data, error } = await supabase.from('negocios').select(CAMPOS_NEGOCIO).eq('id', req.params.id).maybeSingle();
  if (error) return next(errorDb(error, 'leer negocio'));
  if (!data) return next(new HttpError(404, 'Negocio no encontrado.'));
  if (req.staff && !data.promos_activas) return next(new HttpError(403, 'Las promociones no están activadas para su negocio. Escríbale a Nanotap.'));
  req.negocio = data;
  next();
}
const admin = [requiereStaffUOperador, acceso];
const crudo = express.raw({ type: ['image/*', 'application/pdf', 'application/octet-stream'], limit: '16mb' });

function ajustesDe(n) {
  return {
    promos_activas: n.promos_activas, promos_titulo: n.promos_titulo, promos_subtitulo: n.promos_subtitulo,
    promos_whatsapp: n.promos_whatsapp, promos_mensaje: n.promos_mensaje, promos_portada_url: n.promos_portada_url,
    promos_portada_texto: n.promos_portada_texto !== false,
    promos_horario: n.promos_horario || null,
  };
}

// Todo lo que muestra el panel: ajustes, promociones (con su estado y sus números de 30 días) y vendedores.
router.get('/admin/:id', admin, async (req, res) => {
  const n = req.negocio;
  const [lista, vendedores, categorias, numeros] = await Promise.all([
    listar('promos', CAMPOS_PROMO, n.id),
    listar('vendedores', CAMPOS_VENDEDOR, n.id),
    listar('promos_categorias', CAMPOS_CATEGORIA, n.id),
    promos.analisis(n.id, '30d'),
  ]);
  const hoy = promos.hoyCR();
  const dePromo = new Map(numeros.por_promo.filter((x) => x.promo_id).map((x) => [x.promo_id, x]));
  const deVendedor = new Map(numeros.por_vendedor.filter((x) => x.vendedor_id).map((x) => [x.vendedor_id, x]));
  res.json({
    negocio: { id: n.id, slug: n.slug, nombre: n.nombre, logo_url: n.logo_url, color_primario: n.color_primario, color_secundario: n.color_secundario },
    ajustes: ajustesDe(n),
    mensaje_predeterminado: promos.MENSAJE_PREDETERMINADO,
    etiquetas: promos.ETIQUETAS,
    promos: lista.map((p) => ({ ...p, estado: promos.estado(p, hoy), vistas_30d: dePromo.get(p.id)?.vistas || 0, pedidos_30d: dePromo.get(p.id)?.pedidos || 0 })),
    vendedores: vendedores.map((x) => ({ ...x, pedidos_30d: deVendedor.get(x.id)?.pedidos || 0, visitas_30d: deVendedor.get(x.id)?.visitas || 0 })),
    categorias: categorias.map((c) => ({ ...c, promos: lista.filter((p) => p.categoria_id === c.id).length })),
  });
});

router.patch('/admin/:id/ajustes', admin, async (req, res) => {
  const datos = promos.datosAjustes(req.body, { operador: Boolean(req.operador) });
  if (!Object.keys(datos).length) throw new HttpError(400, 'No hay cambios para guardar.');
  const { data, error } = await supabase.from('negocios').update(datos).eq('id', req.negocio.id).select(CAMPOS_NEGOCIO).single();
  if (error) throw errorDb(error, 'guardar ajustes de promociones');
  log.info('ajustes de promociones guardados', { negocio_id: req.negocio.id, operacion: 'ajustes_promos', campos: Object.keys(datos) });
  res.json({ ajustes: ajustesDe(data) });
});

// Foto de portada de la página (arriba de las promociones). DELETE la quita.
router.post('/admin/:id/portada', admin, crudo, async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(415, 'Suba una imagen JPG, PNG o WebP.');
  const url = await promos.guardarArchivo(req.negocio.id, 'portada', req.body, 'imagen');
  const { data, error } = await supabase.from('negocios').update({ promos_portada_url: url }).eq('id', req.negocio.id).select(CAMPOS_NEGOCIO).single();
  if (error) throw errorDb(error, 'guardar portada');
  res.json({ ajustes: ajustesDe(data) });
});
router.delete('/admin/:id/portada', admin, async (req, res) => {
  const { data, error } = await supabase.from('negocios').update({ promos_portada_url: null }).eq('id', req.negocio.id).select(CAMPOS_NEGOCIO).single();
  if (error) throw errorDb(error, 'quitar portada');
  res.json({ ajustes: ajustesDe(data) });
});

// --- Promociones ---------------------------------------------------------------
async function promoDelNegocio(req) {
  if (!v.esUuid(req.params.promo)) throw new HttpError(404, 'Promoción no encontrada.');
  const { data, error } = await supabase.from('promos').select(CAMPOS_PROMO).eq('id', req.params.promo).eq('negocio_id', req.negocio.id).maybeSingle();
  if (error) throw errorDb(error, 'leer promoción');
  if (!data) throw new HttpError(404, 'Promoción no encontrada.');
  return data;
}
const conEstado = (p) => ({ ...p, estado: promos.estado(p) });

async function revisarCategoria(negocioId, categoriaId) {
  if (!categoriaId) return;
  const { data, error } = await supabase.from('promos_categorias').select('id').eq('id', categoriaId).eq('negocio_id', negocioId).maybeSingle();
  if (error) throw errorDb(error, 'leer categoría');
  if (!data) throw new HttpError(400, 'Esa categoría ya no existe. Recargue la página.');
}

router.post('/admin/:id/promos', admin, async (req, res) => {
  const datos = promos.datosPromo(req.body);
  promos.revisarFechas(datos);
  await revisarCategoria(req.negocio.id, datos.categoria_id);
  const lista = await listar('promos', 'id, orden', req.negocio.id);
  if (lista.length >= promos.MAX_PROMOS) throw new HttpError(409, `Puede tener hasta ${promos.MAX_PROMOS} promociones. Borre las que ya vencieron.`);
  // Las nuevas van primero.
  const orden = lista.length ? Math.min(...lista.map((p) => p.orden)) - 1 : 0;
  const { data, error } = await supabase.from('promos').insert({ ...datos, negocio_id: req.negocio.id, orden }).select(CAMPOS_PROMO).single();
  if (error) throw errorDb(error, 'crear promoción');
  log.info('promoción creada', { negocio_id: req.negocio.id, operacion: 'crear_promo', promo_id: data.id });
  res.status(201).json({ promo: conEstado(data) });
});

router.patch('/admin/:id/promos/:promo', admin, async (req, res) => {
  const actual = await promoDelNegocio(req);
  const datos = promos.datosPromo(req.body, { parcial: true });
  if (!Object.keys(datos).length) throw new HttpError(400, 'No hay cambios para guardar.');
  promos.revisarFechas({ ...actual, ...datos });
  if ('categoria_id' in datos) await revisarCategoria(req.negocio.id, datos.categoria_id);
  const { data, error } = await supabase.from('promos').update({ ...datos, actualizado_en: new Date().toISOString() })
    .eq('id', actual.id).select(CAMPOS_PROMO).single();
  if (error) throw errorDb(error, 'editar promoción');
  res.json({ promo: conEstado(data) });
});

// Borra la promoción. El historial conserva su título (promos_eventos.promo_titulo).
router.delete('/admin/:id/promos/:promo', admin, async (req, res) => {
  const actual = await promoDelNegocio(req);
  const { error } = await supabase.from('promos').delete().eq('id', actual.id);
  if (error) throw errorDb(error, 'borrar promoción');
  log.info('promoción borrada', { negocio_id: req.negocio.id, operacion: 'borrar_promo', promo_id: actual.id });
  res.json({ ok: true });
});

// Foto (?tipo=imagen) o PDF (?tipo=pdf) de la promoción; el cuerpo es el archivo tal cual.
router.post('/admin/:id/promos/:promo/archivo', admin, crudo, async (req, res) => {
  const actual = await promoDelNegocio(req);
  const tipo = req.query.tipo === 'pdf' ? 'pdf' : 'imagen';
  if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(415, tipo === 'pdf' ? 'Suba un archivo PDF.' : 'Suba una imagen JPG, PNG o WebP.');
  const url = await promos.guardarArchivo(req.negocio.id, `promo-${actual.id.slice(0, 8)}-${tipo}`, req.body, tipo);
  const campo = tipo === 'pdf' ? 'pdf_url' : 'imagen_url';
  const { data, error } = await supabase.from('promos').update({ [campo]: url, actualizado_en: new Date().toISOString() })
    .eq('id', actual.id).select(CAMPOS_PROMO).single();
  if (error) throw errorDb(error, 'guardar archivo de promoción');
  res.json({ promo: conEstado(data) });
});
router.delete('/admin/:id/promos/:promo/archivo', admin, async (req, res) => {
  const actual = await promoDelNegocio(req);
  const campo = req.query.tipo === 'pdf' ? 'pdf_url' : 'imagen_url';
  const { data, error } = await supabase.from('promos').update({ [campo]: null }).eq('id', actual.id).select(CAMPOS_PROMO).single();
  if (error) throw errorDb(error, 'quitar archivo de promoción');
  res.json({ promo: conEstado(data) });
});

// Nuevo orden: { ids: [...] } con todas las promociones, de la primera a la última.
router.post('/admin/:id/promos-orden', admin, async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const lista = await listar('promos', 'id', req.negocio.id);
  const propias = new Set(lista.map((p) => p.id));
  if (ids.length !== propias.size || new Set(ids).size !== ids.length || !ids.every((id) => propias.has(id))) {
    throw new HttpError(400, 'La lista de promociones cambió. Recargue la página e intente de nuevo.');
  }
  for (const [i, id] of ids.entries()) {
    const { error } = await supabase.from('promos').update({ orden: i }).eq('id', id).eq('negocio_id', req.negocio.id);
    if (error) throw errorDb(error, 'ordenar promociones');
  }
  res.json({ ok: true });
});

// --- Categorías -----------------------------------------------------------------
const nombreRepetido = (error) => error.code === '23505';

router.post('/admin/:id/categorias', admin, async (req, res) => {
  const nombre = promos.nombreCategoria(req.body.nombre);
  const lista = await listar('promos_categorias', 'id, orden', req.negocio.id);
  if (lista.length >= promos.MAX_CATEGORIAS) throw new HttpError(409, `Puede tener hasta ${promos.MAX_CATEGORIAS} categorías.`);
  const orden = lista.length ? Math.max(...lista.map((c) => c.orden)) + 1 : 0;
  const { data, error } = await supabase.from('promos_categorias').insert({ negocio_id: req.negocio.id, nombre, orden }).select(CAMPOS_CATEGORIA).single();
  if (error) {
    if (nombreRepetido(error)) throw new HttpError(409, `Ya existe la categoría «${nombre}».`);
    throw errorDb(error, 'crear categoría');
  }
  res.status(201).json({ categoria: data });
});

async function categoriaDelNegocio(req) {
  if (!v.esUuid(req.params.categoria)) throw new HttpError(404, 'Categoría no encontrada.');
  const { data, error } = await supabase.from('promos_categorias').select(CAMPOS_CATEGORIA).eq('id', req.params.categoria).eq('negocio_id', req.negocio.id).maybeSingle();
  if (error) throw errorDb(error, 'leer categoría');
  if (!data) throw new HttpError(404, 'Categoría no encontrada.');
  return data;
}

router.patch('/admin/:id/categorias/:categoria', admin, async (req, res) => {
  const actual = await categoriaDelNegocio(req);
  const nombre = promos.nombreCategoria(req.body.nombre);
  const { data, error } = await supabase.from('promos_categorias').update({ nombre }).eq('id', actual.id).select(CAMPOS_CATEGORIA).single();
  if (error) {
    if (nombreRepetido(error)) throw new HttpError(409, `Ya existe la categoría «${nombre}».`);
    throw errorDb(error, 'renombrar categoría');
  }
  res.json({ categoria: data });
});

// Borra la categoría; sus promociones quedan sin categoría (no se borran).
router.delete('/admin/:id/categorias/:categoria', admin, async (req, res) => {
  const actual = await categoriaDelNegocio(req);
  const { error } = await supabase.from('promos_categorias').delete().eq('id', actual.id);
  if (error) throw errorDb(error, 'borrar categoría');
  res.json({ ok: true });
});

router.post('/admin/:id/categorias-orden', admin, async (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids : [];
  const propias = new Set((await listar('promos_categorias', 'id', req.negocio.id)).map((c) => c.id));
  if (ids.length !== propias.size || new Set(ids).size !== ids.length || !ids.every((id) => propias.has(id))) {
    throw new HttpError(400, 'La lista de categorías cambió. Recargue la página e intente de nuevo.');
  }
  for (const [i, id] of ids.entries()) {
    const { error } = await supabase.from('promos_categorias').update({ orden: i }).eq('id', id).eq('negocio_id', req.negocio.id);
    if (error) throw errorDb(error, 'ordenar categorías');
  }
  res.json({ ok: true });
});

// --- Vendedores ----------------------------------------------------------------
async function vendedorDelNegocio(req) {
  if (!v.esUuid(req.params.vendedor)) throw new HttpError(404, 'Vendedor no encontrado.');
  const { data, error } = await supabase.from('vendedores').select(CAMPOS_VENDEDOR).eq('id', req.params.vendedor).eq('negocio_id', req.negocio.id).maybeSingle();
  if (error) throw errorDb(error, 'leer vendedor');
  if (!data) throw new HttpError(404, 'Vendedor no encontrado.');
  return data;
}

router.post('/admin/:id/vendedores', admin, async (req, res) => {
  const datos = promos.datosVendedor(req.body);
  const lista = await listar('vendedores', 'id, orden', req.negocio.id);
  if (lista.length >= promos.MAX_VENDEDORES) throw new HttpError(409, `Puede tener hasta ${promos.MAX_VENDEDORES} vendedores.`);
  const orden = lista.length ? Math.max(...lista.map((x) => x.orden)) + 1 : 0;
  for (let intento = 0; intento < 3; intento++) {
    const { data, error } = await supabase.from('vendedores')
      .insert({ ...datos, negocio_id: req.negocio.id, codigo: promos.nuevoCodigo(), orden }).select(CAMPOS_VENDEDOR).single();
    if (!error) {
      log.info('vendedor creado', { negocio_id: req.negocio.id, operacion: 'crear_vendedor', vendedor_id: data.id });
      return res.status(201).json({ vendedor: data });
    }
    if (error.code !== '23505') throw errorDb(error, 'crear vendedor'); // si choca el código, se intenta con otro
  }
  throw new Error('no se pudo generar un código único de vendedor');
});

router.patch('/admin/:id/vendedores/:vendedor', admin, async (req, res) => {
  const actual = await vendedorDelNegocio(req);
  const datos = promos.datosVendedor(req.body, { parcial: true });
  if (!Object.keys(datos).length) throw new HttpError(400, 'No hay cambios para guardar.');
  const { data, error } = await supabase.from('vendedores').update(datos).eq('id', actual.id).select(CAMPOS_VENDEDOR).single();
  if (error) throw errorDb(error, 'editar vendedor');
  res.json({ vendedor: data });
});

// Borra al vendedor. El historial conserva su nombre; sus tarjetas NFC pasan a mostrar la lista.
router.delete('/admin/:id/vendedores/:vendedor', admin, async (req, res) => {
  const actual = await vendedorDelNegocio(req);
  const { error } = await supabase.from('vendedores').delete().eq('id', actual.id);
  if (error) throw errorDb(error, 'borrar vendedor');
  log.info('vendedor borrado', { negocio_id: req.negocio.id, operacion: 'borrar_vendedor', vendedor_id: actual.id });
  res.json({ ok: true });
});

// Enlace y QR para imprimir o grabar en tarjetas NFC. ?o=nfc|qr (de dónde llegan) y ?v=codigo
// (tarjeta de un vendedor). El QR va en alta resolución para imprimirlo.
router.get('/admin/:id/enlace', admin, async (req, res) => {
  const consulta = new URLSearchParams({ o: req.query.o === 'nfc' ? 'nfc' : 'qr' });
  if (req.query.v !== undefined) {
    if (!promos.codigoValido(req.query.v)) throw new HttpError(404, 'Vendedor no encontrado.');
    consulta.set('v', req.query.v);
  }
  const url = `${env.baseUrl}/${req.negocio.slug}/promos?${consulta}`;
  res.json({ url, qr: await QRCode.toDataURL(url, { margin: 2, width: 1024, errorCorrectionLevel: 'M' }) });
});

// --- Análisis e historial ------------------------------------------------------------
const periodo = (q) => (promos.PERIODOS[q] ? q : '30d');

router.get('/admin/:id/analisis', admin, async (req, res) => {
  res.json(await promos.analisis(req.negocio.id, periodo(req.query.periodo)));
});

// Pedidos agrupados: cada carrito es un pedido con su lista de promociones (items).
async function pedidos(negocioId, desde, { limite, desdeFila = 0 }) {
  const { data, error } = await supabase.rpc('pedidos_promos', {
    p_negocio_id: negocioId, p_desde: desde.toISOString(), p_limite: limite, p_salto: desdeFila,
  });
  if (error) throw errorDb(error, 'leer historial de pedidos');
  return { filas: data.pedidos, total: data.total };
}
const listaItems = (items) => items.map((i) => `${i.cantidad} × ${i.titulo}`).join('; ');

router.get('/admin/:id/pedidos', admin, async (req, res) => {
  const r = promos.rango(periodo(req.query.periodo));
  const pagina = Math.max(1, Math.min(1000, Number.parseInt(req.query.pagina, 10) || 1));
  const POR_PAGINA = 50;
  const { filas, total } = await pedidos(req.negocio.id, r.desde, { limite: POR_PAGINA, desdeFila: (pagina - 1) * POR_PAGINA });
  res.json({ pedidos: filas, total, pagina, paginas: Math.max(1, Math.ceil(total / POR_PAGINA)) });
});

router.get('/admin/:id/pedidos.csv', admin, async (req, res) => {
  const r = promos.rango(periodo(req.query.periodo));
  const { filas } = await pedidos(req.negocio.id, r.desde, { limite: 10000 });
  const fecha = (iso) => new Intl.DateTimeFormat('es-CR', { timeZone: 'America/Costa_Rica', dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  const csv = aCsv([
    { titulo: 'fecha', valor: (f) => fecha(f.creado_en) },
    { titulo: 'negocio del cliente', valor: (f) => f.negocio_cliente },
    { titulo: 'promociones', valor: (f) => listaItems(f.items) },
    { titulo: 'cantidad total', valor: (f) => f.items.reduce((s, i) => s + i.cantidad, 0) },
    { titulo: 'vendedor', valor: (f) => f.vendedor_nombre || 'Sin vendedor (número general)' },
    { titulo: 'llegó por', valor: (f) => ({ nfc: 'Tarjeta NFC', qr: 'QR', enlace: 'Enlace' }[f.origen] || 'Enlace') },
  ], filas);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="pedidos-${req.negocio.slug}-${promos.hoyCR()}.csv"`);
  res.send(csv);
});

module.exports = router;
