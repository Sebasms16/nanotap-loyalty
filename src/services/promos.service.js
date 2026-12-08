// Promociones con pedido por WhatsApp (página /{slug}/promos, ej. para las tarjetas NFC).
//  - El negocio sube sus promociones (foto y/o PDF) con fechas de vigencia y registra a sus
//    vendedores con su WhatsApp. El cliente elige una promoción y a su vendedor (o "no tengo")
//    y se abre WhatsApp con el mensaje armado aquí.
//  - Cada vendedor tiene un código para el enlace de sus tarjetas (?v=codigo): quien toca su
//    tarjeta lo tiene ya escogido, y sus visitas cuentan para él.
//  - Eventos (promos_eventos): visita, vista y pedido; con ellos se arma el análisis y el historial.
const crypto = require('node:crypto');
const supabase = require('../db/supabaseClient');
const estampas = require('./estampas.service');
const v = require('../utils/validacion');
const log = require('../utils/logger');
const { HttpError, errorDb } = require('../utils/errores');

const BUCKET = 'promos';
const MAX_PROMOS = 60;
const MAX_VENDEDORES = 100;
const MAX_CATEGORIAS = 30;
const MAX_PDF = 15 * 1024 * 1024;
const ORIGENES = ['nfc', 'qr', 'enlace'];
const CODIGO_RE = /^[0-9a-f]{8}$/;
const VISITANTE_RE = /^[A-Za-z0-9_-]{8,40}$/;
const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

// Mensaje de WhatsApp si el negocio no escribe uno propio. Cada oración con un dato que falta
// (ej. no escribió su negocio) se quita entera.
const MENSAJE_PREDETERMINADO = 'Hola {vendedor}. Le escribo de {negocio}. Me interesa la promoción «{promocion}»{vigencia}. ¿Me ayuda con el pedido?';
const ETIQUETAS = ['{vendedor}', '{negocio}', '{promocion}', '{vigencia}'];

// --- Fechas (Costa Rica) -------------------------------------------------------
const hoyCR = (fecha = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Costa_Rica' }).format(fecha);

function fechaLarga(iso) {
  if (!iso || !FECHA_RE.test(iso)) return '';
  const [, m, d] = iso.split('-').map(Number);
  return `${d} de ${MESES[m - 1]}`;
}

// visible | programada (empieza después) | vencida | oculta (la apagaron)
function estado(promo, hoy = hoyCR()) {
  if (!promo.activa) return 'oculta';
  if (promo.inicio && promo.inicio > hoy) return 'programada';
  if (promo.fin && promo.fin < hoy) return 'vencida';
  return 'visible';
}
const visible = (promo, hoy) => estado(promo, hoy) === 'visible';

const textoVigencia = (promo) => (promo.fin ? `Vigente hasta el ${fechaLarga(promo.fin)}` : '');

// --- WhatsApp -------------------------------------------------------------------
// 8 dígitos = Costa Rica (se le antepone 506); si no, se toma como número internacional completo.
function numeroWhatsapp(telefono) {
  const t = v.normalizarTelefono(telefono);
  return t.length === 8 ? `506${t}` : t;
}

function armarMensaje(plantilla, { vendedor, negocio, promocion, vigencia }) {
  const valores = { '{vendedor}': vendedor || '', '{negocio}': negocio || '', '{promocion}': promocion || '', '{vigencia}': vigencia || '' };
  const base = String(plantilla || MENSAJE_PREDETERMINADO);
  // Oraciones con {negocio} o {promocion} vacíos se quitan (ej. "Le escribo de ." no tiene sentido).
  const oraciones = base.split(/(?<=[.!?])\s+/).filter((o) => !['{negocio}', '{promocion}'].some((e) => o.includes(e) && !valores[e]));
  let texto = oraciones.join(' ');
  for (const e of ETIQUETAS) texto = texto.split(e).join(valores[e]);
  return texto.replace(/\s+([.,!?»)])/g, '$1').replace(/\s{2,}/g, ' ').trim();
}

const urlWhatsapp = (numero, texto) => `https://wa.me/${numero}?text=${encodeURIComponent(texto)}`;

// --- Validación -----------------------------------------------------------------
function fechaPromo(valor, campo) {
  if (valor === null || valor === '' || valor === undefined) return null;
  const f = String(valor).trim();
  const d = new Date(`${f}T00:00:00Z`);
  if (!FECHA_RE.test(f) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== f) {
    throw new HttpError(400, `La fecha "${campo}" no es válida.`);
  }
  return f;
}

function booleano(valor, campo) {
  if (typeof valor !== 'boolean') throw new HttpError(400, `"${campo}" debe ser sí o no.`);
  return valor;
}

// Plantilla de mensaje: solo se aceptan las etiquetas conocidas, para que no salga "{algo}" al cliente.
function plantilla(valor, campo) {
  const t = v.texto(valor, campo, { max: 500 });
  if (!t) return null;
  const desconocida = (t.match(/\{[^}]*\}/g) || []).find((e) => !ETIQUETAS.includes(e));
  if (desconocida) throw new HttpError(400, `"${desconocida}" no se reconoce. Use ${ETIQUETAS.join(', ')}.`);
  return t;
}

// Datos de una promoción del cuerpo de la petición. parcial = edición (solo lo que vino).
function datosPromo(cuerpo, { parcial = false } = {}) {
  const d = {};
  const vino = (k) => k in cuerpo;
  if (!parcial || vino('titulo')) d.titulo = v.texto(cuerpo.titulo, 'título', { requerido: true, max: 80 });
  if (!parcial || vino('descripcion')) d.descripcion = v.texto(cuerpo.descripcion, 'descripción', { max: 800 });
  if (!parcial || vino('inicio')) d.inicio = fechaPromo(cuerpo.inicio, 'desde');
  if (!parcial || vino('fin')) d.fin = fechaPromo(cuerpo.fin, 'hasta');
  if (vino('activa')) d.activa = booleano(cuerpo.activa, 'visible');
  if (!parcial || vino('mensaje')) d.mensaje = plantilla(cuerpo.mensaje, 'mensaje de WhatsApp');
  if (!parcial || vino('precio')) d.precio = colones(cuerpo.precio, 'precio');
  if (!parcial || vino('precio_oferta')) d.precio_oferta = colones(cuerpo.precio_oferta, 'precio con descuento');
  if (!parcial || vino('precio_unidad')) d.precio_unidad = v.texto(cuerpo.precio_unidad, 'unidad del precio', { max: 20 });
  if (!parcial || vino('categoria_id')) {
    const c = cuerpo.categoria_id;
    if (c !== null && c !== undefined && c !== '' && !v.esUuid(c)) throw new HttpError(400, 'Esa categoría no es válida.');
    d.categoria_id = c || null; // que sea de este negocio lo revisa la ruta
  }
  return d;
}

const nombreCategoria = (valor) => v.texto(valor, 'nombre de la categoría', { requerido: true, max: 30 });

// Lo que el cliente escribió en el buscador (se guarda para ver qué buscan). null = no se anota.
function terminoBusqueda(valor) {
  const t = typeof valor === 'string' ? valor.trim().replace(/\s+/g, ' ') : '';
  return t.length >= 2 && t.length <= 60 ? t : null;
}

// Revisa la promoción ya armada (lo nuevo sobre lo que tenía): fechas en orden y la oferta más barata.
function revisarFechas(promo) {
  if (promo.inicio && promo.fin && promo.fin < promo.inicio) {
    throw new HttpError(400, 'La fecha "hasta" no puede ser antes de la fecha "desde".');
  }
  if (promo.precio && promo.precio_oferta && promo.precio_oferta >= promo.precio) {
    throw new HttpError(400, 'El precio con descuento tiene que ser menor que el precio normal.');
  }
}

// --- Horario de pedidos (hora de Costa Rica) ---------------------------------------------
// {activo, dias: {"1": {desde: "08:00", hasta: "17:00"}, …}}; 1 = lunes … 7 = domingo. El día que no está, cerrado.
const DIAS_CORTOS = ['', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const DIAS_LARGOS = ['', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const HORA_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function horarioPromos(valor) {
  if (valor === null) return null;
  if (typeof valor !== 'object' || Array.isArray(valor)) throw new HttpError(400, 'El horario no es válido.');
  const dias = {};
  for (let d = 1; d <= 7; d++) {
    const x = valor.dias?.[d] ?? valor.dias?.[String(d)];
    if (!x) continue;
    if (!HORA_RE.test(x.desde) || !HORA_RE.test(x.hasta) || x.desde >= x.hasta) {
      throw new HttpError(400, `Revise el horario del ${DIAS_LARGOS[d]}: la hora de cierre tiene que ser después de la de apertura.`);
    }
    dias[d] = { desde: x.desde, hasta: x.hasta };
  }
  const activo = valor.activo === true;
  if (activo && !Object.keys(dias).length) throw new HttpError(400, 'Marque al menos un día en el horario de pedidos.');
  return { activo, dias };
}

// "08:00" → "8:00 a. m."; "17:30" → "5:30 p. m."
function horaBonita(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'a. m.' : 'p. m.'}`;
}

// Días seguidos con el mismo horario se juntan: "Lun a vie, 8:00 a. m. a 5:00 p. m. · Sáb, 8:00 a. m. a 12:00 p. m."
function resumenHorario(horario) {
  const tramos = [];
  for (let d = 1; d <= 7; d++) {
    const x = horario.dias[d];
    if (!x) continue;
    const ultimo = tramos.at(-1);
    if (ultimo && ultimo.hasta === d - 1 && ultimo.desdeH === x.desde && ultimo.hastaH === x.hasta) ultimo.hasta = d;
    else tramos.push({ desde: d, hasta: d, desdeH: x.desde, hastaH: x.hasta });
  }
  return tramos.map((t) => `${t.desde === t.hasta ? DIAS_CORTOS[t.desde] : `${DIAS_CORTOS[t.desde]} a ${DIAS_CORTOS[t.hasta].toLowerCase()}`}, `
    + `${horaBonita(t.desdeH)} a ${horaBonita(t.hastaH)}`).join(' · ');
}

function ahoraCR(fecha) {
  const partes = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Costa_Rica', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(fecha).map((p) => [p.type, p.value]));
  const dia = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(partes.weekday) + 1;
  return { dia, hora: `${partes.hour}:${partes.minute}` };
}

// ¿Se reciben pedidos ahora? null = sin horario (siempre). Si está cerrado, cuándo abre.
function estadoHorario(horario, fecha = new Date()) {
  if (!horario?.activo) return null;
  const { dia, hora } = ahoraCR(fecha);
  const hoy = horario.dias[dia];
  const abierto = Boolean(hoy && hora >= hoy.desde && hora < hoy.hasta);
  let proxima = null;
  if (!abierto) {
    if (hoy && hora < hoy.desde) proxima = `hoy a las ${horaBonita(hoy.desde)}`;
    else {
      for (let i = 1; i <= 7; i++) {
        const d = ((dia - 1 + i) % 7) + 1;
        if (horario.dias[d]) {
          proxima = `${i === 1 ? 'mañana' : `el ${DIAS_LARGOS[d]}`} a las ${horaBonita(horario.dias[d].desde)}`;
          break;
        }
      }
    }
  }
  return { abierto, texto: resumenHorario(horario), proxima };
}

// --- Precios (colones enteros) -------------------------------------------------------
// "12 500", "₡12.500" o 12500 → 12500. Vacío = sin precio.
function colones(valor, campo) {
  if (valor === null || valor === undefined || valor === '') return null;
  const n = typeof valor === 'number' ? valor : Number(String(valor).replace(/[₡\s.,]/g, ''));
  if (!Number.isInteger(n) || n < 1 || n > 100000000) throw new HttpError(400, `El ${campo} no es válido: escríbalo en colones (ej. 12500).`);
  return n;
}
const formatoColones = (n) => `₡${new Intl.NumberFormat('es-CR').format(n)}`;
// Lo que paga el cliente: el de la oferta, o el normal si no hay oferta.
const precioFinal = (p) => p.precio_oferta || p.precio || null;
const porcentajeDescuento = (p) => (p.precio && p.precio_oferta ? Math.round((1 - p.precio_oferta / p.precio) * 100) : null);

// --- Carrito -----------------------------------------------------------------------
const MAX_ITEMS = 30;
// [{promo_id, cantidad}] del cuerpo; la misma promoción dos veces se suma.
function itemsDelPedido(cuerpo) {
  const crudos = Array.isArray(cuerpo.items) ? cuerpo.items : (cuerpo.promo_id ? [{ promo_id: cuerpo.promo_id, cantidad: 1 }] : []);
  if (!crudos.length) throw new HttpError(400, 'Elija al menos una promoción.');
  if (crudos.length > MAX_ITEMS) throw new HttpError(400, `Puede pedir hasta ${MAX_ITEMS} promociones a la vez.`);
  const suma = new Map();
  for (const it of crudos) {
    if (!v.esUuid(it?.promo_id)) throw new HttpError(404, 'Una de las promociones no se encontró.');
    const cantidad = it.cantidad === undefined ? 1 : Number(it.cantidad);
    if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 99) throw new HttpError(400, 'La cantidad de cada promoción va de 1 a 99.');
    suma.set(it.promo_id, Math.min(99, (suma.get(it.promo_id) || 0) + cantidad));
  }
  return [...suma].map(([promoId, cantidad]) => ({ promo_id: promoId, cantidad }));
}

// Mensaje con varias promociones (o una con cantidad): la lista, sus precios y el total si todas tienen precio.
function armarPedido(lineas, { vendedor, negocio }) {
  const lista = lineas.map(({ promo, cantidad }) => {
    const precio = precioFinal(promo);
    const detalle = precio ? ` (${formatoColones(precio)}${promo.precio_unidad ? ` ${promo.precio_unidad}` : cantidad > 1 ? ' c/u' : ''})` : '';
    return `• ${cantidad} × ${promo.titulo}${detalle}`;
  });
  const conPrecio = lineas.every(({ promo }) => precioFinal(promo));
  const total = conPrecio ? lineas.reduce((s, { promo, cantidad }) => s + precioFinal(promo) * cantidad, 0) : null;
  return [
    `Hola${vendedor ? ` ${vendedor}` : ''}.${negocio ? ` Le escribo de ${negocio}.` : ''} Quiero pedir:`,
    ...lista,
    ...(total ? [`Total aproximado: ${formatoColones(total)}`] : []),
    '¿Me ayuda con el pedido?',
  ].join('\n');
}

function datosVendedor(cuerpo, { parcial = false } = {}) {
  const d = {};
  const vino = (k) => k in cuerpo;
  if (!parcial || vino('nombre')) d.nombre = v.texto(cuerpo.nombre, 'nombre', { requerido: true, max: 60 });
  if (!parcial || vino('zona')) d.zona = v.texto(cuerpo.zona, 'zona o ruta', { max: 40 });
  if (!parcial || vino('telefono')) d.telefono = v.telefono(cuerpo.telefono);
  if (vino('activo')) d.activo = booleano(cuerpo.activo, 'activo');
  return d;
}

// Ajustes de la página. promos_activas solo lo cambia el operador (lo decide quien llama).
function datosAjustes(cuerpo, { operador = false } = {}) {
  const d = {};
  const vino = (k) => k in cuerpo;
  if (vino('promos_titulo')) d.promos_titulo = v.texto(cuerpo.promos_titulo, 'título de la página', { max: 60 });
  if (vino('promos_subtitulo')) d.promos_subtitulo = v.texto(cuerpo.promos_subtitulo, 'subtítulo', { max: 120 });
  if (vino('promos_whatsapp')) {
    d.promos_whatsapp = cuerpo.promos_whatsapp === null || cuerpo.promos_whatsapp === '' ? null : v.telefono(cuerpo.promos_whatsapp);
  }
  if (vino('promos_mensaje')) d.promos_mensaje = plantilla(cuerpo.promos_mensaje, 'mensaje de WhatsApp');
  if (vino('promos_portada_texto')) d.promos_portada_texto = booleano(cuerpo.promos_portada_texto, 'texto sobre la portada');
  if (vino('promos_horario')) d.promos_horario = horarioPromos(cuerpo.promos_horario);
  if (vino('promos_activas')) {
    if (!operador) throw new HttpError(403, 'Solo Nanotap puede activar o desactivar las promociones.');
    d.promos_activas = booleano(cuerpo.promos_activas, 'promociones activas');
  }
  return d;
}

const origen = (valor) => (ORIGENES.includes(valor) ? valor : 'enlace');
const visitante = (valor) => (typeof valor === 'string' && VISITANTE_RE.test(valor) ? valor : null);
const codigoValido = (valor) => typeof valor === 'string' && CODIGO_RE.test(valor);
const nuevoCodigo = () => crypto.randomBytes(4).toString('hex');

// --- Archivos (Supabase Storage, bucket público "promos") ---------------------------
let bucketListo = false;
async function asegurarBucket() {
  if (bucketListo) return;
  const { error } = await supabase.storage.createBucket(BUCKET, { public: true, fileSizeLimit: '20MB' });
  if (error && !/already exists|duplicate/i.test(error.message)) throw errorDb(error, 'crear bucket de promociones');
  bucketListo = true;
}

const esPdf = (buffer) => Buffer.isBuffer(buffer) && buffer.subarray(0, 5).toString('latin1') === '%PDF-';

// Guarda una foto (se achica a 1600 px y pasa a JPG) o un PDF tal cual, y devuelve su URL pública.
// Cada subida usa un nombre nuevo para que nadie vea la versión anterior desde su caché.
async function guardarArchivo(negocioId, nombre, buffer, tipo) {
  let archivo = buffer;
  let contentType = 'application/pdf';
  let extension = 'pdf';
  if (tipo === 'pdf') {
    if (!esPdf(buffer)) throw new HttpError(415, 'El archivo no es un PDF válido.');
    if (buffer.length > MAX_PDF) throw new HttpError(413, 'El PDF pesa más de 15 MB. Comprímalo e intente de nuevo.');
  } else {
    try {
      archivo = await estampas.normalizarFoto(buffer);
    } catch {
      throw new HttpError(415, 'El archivo no es una imagen válida. Use JPG, PNG o WebP.');
    }
    contentType = 'image/jpeg';
    extension = 'jpg';
  }
  await asegurarBucket();
  const ruta = `${negocioId}/${nombre}-${Date.now()}.${extension}`;
  const { error } = await supabase.storage.from(BUCKET).upload(ruta, archivo, { contentType });
  if (error) throw errorDb(error, 'subir archivo de promoción');
  log.info('archivo de promoción subido', { negocio_id: negocioId, operacion: 'subir_promo', tipo, bytes: archivo.length });
  return supabase.storage.from(BUCKET).getPublicUrl(ruta).data.publicUrl;
}

// --- Análisis -----------------------------------------------------------------------
const PERIODOS = { '7d': 7, '30d': 30, '90d': 90 };

// Desde el inicio del día (hora de Costa Rica) de hace N-1 días hasta ahora, y el período anterior igual de largo.
function rango(periodo, ahora = new Date()) {
  const dias = PERIODOS[periodo] || 30;
  const hoy = hoyCR(ahora);
  const inicioHoy = new Date(`${hoy}T00:00:00-06:00`);
  const desde = new Date(inicioHoy.getTime() - (dias - 1) * 86400000);
  const anteriorDesde = new Date(desde.getTime() - dias * 86400000);
  return { dias, desde, hasta: ahora, anteriorDesde, anteriorHasta: desde };
}

async function analisis(negocioId, periodo) {
  const r = rango(periodo);
  const llamar = async (desde, hasta) => {
    const { data, error } = await supabase.rpc('analisis_promos', {
      p_negocio_id: negocioId, p_desde: desde.toISOString(), p_hasta: hasta.toISOString(),
    });
    if (error) throw errorDb(error, 'análisis de promociones');
    return data;
  };
  const [actual, anterior] = await Promise.all([llamar(r.desde, r.hasta), llamar(r.anteriorDesde, r.anteriorHasta)]);
  return {
    periodo: Object.keys(PERIODOS).find((k) => PERIODOS[k] === r.dias),
    desde: r.desde.toISOString(),
    ...actual,
    anterior: { visitas: anterior.visitas, visitantes: anterior.visitantes, pedidos: anterior.pedidos },
  };
}

module.exports = {
  BUCKET, MAX_PROMOS, MAX_VENDEDORES, MAX_CATEGORIAS, nombreCategoria, terminoBusqueda, MENSAJE_PREDETERMINADO, ETIQUETAS, PERIODOS,
  colones, formatoColones, precioFinal, porcentajeDescuento, itemsDelPedido, armarPedido, MAX_ITEMS,
  horarioPromos, horaBonita, resumenHorario, estadoHorario,
  hoyCR, fechaLarga, estado, visible, textoVigencia, numeroWhatsapp, armarMensaje, urlWhatsapp,
  datosPromo, revisarFechas, datosVendedor, datosAjustes, origen, visitante, codigoValido, nuevoCodigo,
  esPdf, guardarArchivo, rango, analisis,
};
