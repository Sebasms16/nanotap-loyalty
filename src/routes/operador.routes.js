// /api/operador — panel del operador (RF-08): login, resumen de negocios,
// búsqueda de clientes (para solicitudes de la Ley 8968) y estado del sistema.
const express = require('express');
const supabase = require('../db/supabaseClient');
const env = require('../config/env');
const appleWallet = require('../services/appleWallet.service');
const marca = require('../services/marca.service');
const analisis = require('../services/analisis.service');
const niveles = require('../services/niveles.service');
const estampas = require('../services/estampas.service');
const insignias = require('../services/insignias.service');
const festivos = require('../services/festivos.service');
const { reglasDelNegocio } = require('../utils/reglas');
const log = require('../utils/logger');
const v = require('../utils/validacion');
const { HttpError, errorDb } = require('../utils/errores');
const { firmarOperador, passwordOperadorValida, requiereOperador } = require('../middlewares/auth.middleware');
const { limiteLogin } = require('../middlewares/limites.middleware');

const router = express.Router();

router.post('/login', limiteLogin, (req, res) => {
  if (!passwordOperadorValida(req.body.password)) {
    log.warn('login de operador fallido', { operacion: 'login_operador' });
    throw new HttpError(401, 'Contraseña incorrecta.');
  }
  log.info('login de operador', { operacion: 'login_operador' });
  res.json({ token: firmarOperador() });
});

// La suscripción vence 6 o 12 meses después del inicio (el 31 de agosto + 6 meses es el 28 de febrero).
const MESES_DEL_PLAN = { semestral: 6, anual: 12 };
function vencimientoSuscripcion(n) {
  const inicio = niveles.leerFecha(n.suscripcion_inicio);
  if (!inicio || !MESES_DEL_PLAN[n.suscripcion_plan]) return null;
  return niveles.aTexto(niveles.sumarMeses(inicio, MESES_DEL_PLAN[n.suscripcion_plan]));
}

router.get('/negocios', requiereOperador, async (req, res) => {
  const { data, error } = await supabase.from('negocios_resumen').select('*').order('creado_en');
  if (error) throw errorDb(error, 'listar negocios');
  res.json({
    negocios: data.map((n) => ({ ...n, reglas_lista: reglasDelNegocio(n), suscripcion_vence: vencimientoSuscripcion(n) })),
    base_url: env.baseUrl,
  });
});

// Busca clientes de un negocio por teléfono, correo o nombre.
router.get('/clientes', requiereOperador, async (req, res) => {
  if (!v.esUuid(req.query.negocio_id)) throw new HttpError(400, 'Indique el negocio.');
  const q = String(req.query.q || '').trim().replace(/[,()%*\\]/g, ' ').trim();
  if (q.length < 3) throw new HttpError(400, 'Escriba al menos 3 caracteres para buscar.');
  const telefono = v.normalizarTelefono(q);
  const filtros = [`correo.ilike.%${q}%`, `nombre.ilike.%${q}%`, `primer_apellido.ilike.%${q}%`, `nombre_comercial.ilike.%${q}%`, `identificacion.ilike.%${q}%`, `codigo_externo.ilike.%${q}%`];
  if (telefono.length >= 4) filtros.push(`telefono.like.%${telefono}%`);
  const { data, error } = await supabase
    .from('clientes')
    .select('id, nombre, primer_apellido, segundo_apellido, telefono, correo, codigo_qr, sellos_actuales, premios_canjeados, acepto_terminos_en, creado_en')
    .eq('negocio_id', req.query.negocio_id)
    .or(filtros.join(','))
    .order('creado_en', { ascending: false })
    .limit(25);
  if (error) throw errorDb(error, 'buscar clientes');
  res.json({ clientes: data });
});

// Análisis de todos los negocios (?periodo=7d|30d|90d|12m).
router.get('/analisis', requiereOperador, async (req, res) => {
  res.json(await analisis.delOperador(req.query.periodo));
});

// Análisis de un negocio: el mismo que ve su administrador.
router.get('/negocios/:id/analisis', requiereOperador, async (req, res) => {
  if (!v.esUuid(req.params.id)) throw new HttpError(404, 'Negocio no encontrado.');
  const { data: negocio, error } = await supabase.from('negocios').select('*').eq('id', req.params.id).maybeSingle();
  if (error) throw errorDb(error, 'leer negocio para análisis');
  if (!negocio) throw new HttpError(404, 'Negocio no encontrado.');
  res.json(await analisis.delNegocio(negocio, req.query.periodo));
});

// Festividades disponibles, con sus fechas sugeridas (la próxima temporada) y sus colores.
router.get('/festivos', requiereOperador, (req, res) => {
  res.json({ festivos: festivos.catalogo(), hoy: festivos.hoyCR() });
});

router.get('/estado', requiereOperador, async (req, res) => {
  const { count, error } = await supabase
    .from('wallet_sync_pendientes').select('id', { count: 'exact', head: true });
  if (error) throw errorDb(error, 'contar pendientes');
  res.json({
    apple: { habilitado: env.apple.habilitado, certificados: appleWallet.estadoCertificados() },
    google: { habilitado: env.google.habilitado },
    sincronizaciones_pendientes: count,
  });
});

// Vista previa de la zona de estampas mientras se edita un negocio, antes de guardar.
// Parte de las imágenes guardadas del negocio (?negocio_id) y les aplica los cambios
// sin guardar: ?quitar=sello,3 (quitadas) y los archivos elegidos, que vienen
// seguidos en el cuerpo con sus tamaños en ?partes=logo:1200,sello:800,3:950
// (logo, sello, final, fondo o la posición de la estampa) y ?efecto= el de la foto de fondo.
// ?fondo= es el color de la zona de estampas y ?tarjeta= el de la tarjeta.
// Mismo dibujo que en las tarjetas.
router.post('/vista-previa/estampas', requiereOperador, express.raw({ type: 'application/octet-stream', limit: '20mb' }), async (req, res) => {
  const color = (valor, porDefecto) => (/^[0-9a-f]{6}$/i.test(valor || '') ? `#${valor}` : porDefecto);
  const total = Math.min(30, Math.max(1, Number.parseInt(req.query.total, 10) || 10));
  const negocio = {
    id: req.query.negocio_id,
    sellos_para_premio: total,
    color_fondo_sellos: color(req.query.fondo, '#1a1a2e'),
    color_primario: color(req.query.tarjeta, color(req.query.fondo, '#1a1a2e')),
    color_secundario: color(req.query.color, '#ffffff'),
    estampas_pendientes: req.query.pendientes === 'ocultas' ? 'ocultas' : 'gris',
    logo_url: null,
    sello_url: null,
    estampas_urls: [],
    estampa_final_url: null,
    fondo_estampas_url: null,
    fondo_estampas_efecto: estampas.EFECTOS_FONDO.includes(req.query.efecto) ? req.query.efecto : 'nitida',
    // Programa de puntos: ?tipo=puntos, ?metas=50,120,300 (costo de cada premio) y ?llenos= es el saldo.
    // Cashback: ?tipo=cashback, ?porcentaje= (el que va escrito en la franja) y ?texto=0 (solo la foto).
    // Ruta: ?tipo=ruta; los puestos salen del negocio guardado y ?llenos= es cuántos visitó (los primeros).
    tipo_programa: ['puntos', 'cashback', 'ruta'].includes(req.query.tipo) ? req.query.tipo : 'estampas',
    ruta_paradas: [],
    cashback_porcentaje: Math.min(50, Math.max(0.5, Math.round((Number(req.query.porcentaje) || 5) * 10) / 10)),
    cashback_texto_franja: req.query.texto !== '0',
    puntos_barra: req.query.barra !== '0', // ?barra=0: puntos sin la barra (solo la foto)
    premios_puntos: String(req.query.metas || '').split(',').map(Number)
      .filter((n) => Number.isInteger(n) && n > 0).slice(0, 12)
      .map((puntos, i) => ({ id: String(i), nombre: String(i), puntos })),
  };
  // ?festivo=navidad: la tarjeta con esa festividad encima (aunque todavía no esté vigente).
  const festivo = festivos.CLAVES.includes(req.query.festivo) ? req.query.festivo : null;
  let propiasFestivo = {};
  if (v.esUuid(req.query.negocio_id)) {
    const { data, error } = await supabase
      .from('negocios').select('logo_url, sello_url, estampas_urls, estampa_final_url, fondo_estampas_url, sorpresa_estampa_url, festivos_marca, ruta_paradas')
      .eq('id', req.query.negocio_id).maybeSingle();
    if (error) throw errorDb(error, 'leer imágenes para vista previa');
    if (data) {
      const { festivos_marca: marcaFestiva, ...imagenes } = data;
      Object.assign(negocio, { ...imagenes, estampas_urls: [...(imagenes.estampas_urls || [])] });
      if (festivo) propiasFestivo = { ...((marcaFestiva || {})[festivo] || {}) };
    }
  }

  // Cada imagen se nombra "logo", "sello", "fondo", "final", "sorpresa", el número de la
  // posición (1 a 30) o, las propias de la festividad, "festivo_logo", "festivo_sello" y "festivo_fondo".
  const poner = (nombre, valor) => {
    const [, propia] = /^festivo_(logo|sello|fondo)$/.exec(nombre) || [];
    if (propia) propiasFestivo[`${propia}_url`] = valor;
    else if (nombre === 'logo' || nombre === 'sello') negocio[`${nombre}_url`] = valor;
    else if (nombre === 'fondo') negocio.fondo_estampas_url = valor;
    else if (nombre === 'final') negocio.estampa_final_url = valor;
    else if (nombre === 'sorpresa') negocio.sorpresa_estampa_url = valor;
    else if (/^\d+$/.test(nombre) && nombre >= 1 && nombre <= 30) negocio.estampas_urls[nombre - 1] = valor;
  };
  for (const nombre of String(req.query.quitar || '').split(',')) poner(nombre, null);
  const cuerpo = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  let desde = 0;
  for (const parte of String(req.query.partes || '').split(',').filter(Boolean)) {
    const [nombre, largo] = parte.split(':');
    const hasta = desde + Number(largo);
    if (!Number.isInteger(hasta) || hasta <= desde || hasta > cuerpo.length) throw new HttpError(400, 'Imágenes de la vista previa incompletas.');
    poner(nombre, cuerpo.subarray(desde, hasta));
    desde = hasta;
  }

  const pedido = Math.max(0, Number.parseInt(req.query.llenos, 10) || 0);
  const llenos = negocio.tipo_programa !== 'estampas' ? Math.min(pedido, 100000000) : Math.min(total, pedido);
  const visitas = (Array.isArray(negocio.ruta_paradas) ? negocio.ruta_paradas : []).slice(0, pedido).map((p) => p.id);
  // ?sorpresa=N: muestra la estampa N con la imagen de la estampa sorpresa.
  const sorpresa = Number.parseInt(req.query.sorpresa, 10) || null;
  // ?nivel=bronce: con niveles activos, la insignia en la esquina.
  const nivel = insignias.CLAVES.includes(req.query.nivel) ? req.query.nivel : null;
  const conFestivo = festivo
    ? festivos.aplicar({ ...negocio, festivo_colores: req.query.festivo_colores === '1', festivos_marca: { [festivo]: propiasFestivo } },
      new Date(), { forzar: festivo })
    : negocio;
  // En la proporción del iPhone (375 × 144), que es la tarjeta que se ve primero en el panel.
  const png = await marca.tiraDelNegocio(conFestivo, llenos, { sorpresa, nivel, visitas, ancho: 750, alto: 288 });
  res.set({ 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).send(png);
});

module.exports = router;
