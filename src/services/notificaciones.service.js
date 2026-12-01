// Mensajes a los clientes (notificaciones masivas). El operador los habilita por negocio
// (notificaciones_activas) y el administrador del negocio los envía desde su panel: ya o a
// una hora programada, hasta POR_MES al mes y uno por día (crear_notificacion en la BD).
//
// Cómo llegan al teléfono:
//  - Apple: el mensaje queda en negocios.mensaje_actual, que va en el reverso de la tarjeta
//    con changeMessage "%@". Se refrescan todas las tarjetas (encolar_sync_negocio) y, como el
//    valor cambió, el iPhone muestra la notificación con el texto.
//  - Google: a cada tarjeta se le agrega el mensaje con TEXT_AND_NOTIFY (aviso en el teléfono).
const supabase = require('../db/supabaseClient');
const env = require('../config/env');
const googleWallet = require('./googleWallet.service');
const log = require('../utils/logger');
const { HttpError, errorDb } = require('../utils/errores');

const POR_MES = 4;
const MAX_TITULO = 40;
const MAX_MENSAJE = 150;
const MAX_DIAS_ADELANTE = 60;
const ERRORES = {
  no_activas: [403, 'Los mensajes a clientes no están activados para su negocio. Contacte a Nanotap.'],
  tope_mes: [409, `Ya usó los ${POR_MES} mensajes de ese mes. Puede programarlo para el mes siguiente o cancelar uno programado.`],
  mismo_dia: [409, 'Ya hay un mensaje ese mismo día. Elija otro día: así sus clientes no reciben avisos seguidos.'],
  negocio_no_encontrado: [404, 'Negocio no encontrado.'],
};

// Texto que se ve en la tarjeta y en la notificación del iPhone.
// Si el título ya termina en signo (¡Promo!), sin los dos puntos.
const unirTitulo = (titulo, mensaje) => (titulo ? `${titulo}${/[!?.:…]$/.test(titulo) ? ' ' : ': '}${mensaje}` : mensaje);
const textoParaTarjeta = ({ titulo, mensaje }) => unirTitulo(titulo, mensaje);

// Valida lo que manda el panel: título opcional, mensaje y, si se programa, la hora (ISO).
function validar(cuerpo, negocio, ahora = new Date()) {
  const titulo = String(cuerpo?.titulo ?? '').trim().replace(/\s+/g, ' ');
  const mensaje = String(cuerpo?.mensaje ?? '').trim().replace(/[ \t]+/g, ' ');
  if (!mensaje) throw new HttpError(400, 'Escriba el mensaje.');
  if (titulo.length > MAX_TITULO) throw new HttpError(400, `El título admite hasta ${MAX_TITULO} caracteres.`);
  if (mensaje.length > MAX_MENSAJE) throw new HttpError(400, `El mensaje admite hasta ${MAX_MENSAJE} caracteres.`);
  let programada = ahora;
  if (cuerpo?.programada_para) {
    programada = new Date(cuerpo.programada_para);
    if (Number.isNaN(programada.getTime())) throw new HttpError(400, 'La fecha y hora del envío no son válidas.');
    if (programada < new Date(ahora.getTime() - 2 * 60 * 1000)) throw new HttpError(400, 'Esa hora ya pasó. Elija una hora futura o envíelo ya.');
    if (programada > new Date(ahora.getTime() + MAX_DIAS_ADELANTE * 24 * 60 * 60 * 1000)) {
      throw new HttpError(400, `Solo se puede programar hasta ${MAX_DIAS_ADELANTE} días adelante.`);
    }
    if (programada < ahora) programada = ahora;
  }
  // Si el texto no cambia, el iPhone no avisa: pedir que lo cambie.
  if (negocio?.mensaje_actual && textoParaTarjeta({ titulo, mensaje }) === negocio.mensaje_actual) {
    throw new HttpError(400, 'Es igual al último mensaje que envió. Cámbielo un poco para que el iPhone lo muestre.');
  }
  return { titulo, mensaje, programada };
}

// Inicio y fin del mes de Costa Rica que contiene `fecha` (UTC-6, sin horario de verano).
function mesCR(fecha = new Date()) {
  const local = new Date(fecha.getTime() - 6 * 60 * 60 * 1000);
  const desde = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 6));
  const hasta = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1, 6));
  return { desde, hasta };
}

async function crear(negocio, staffId, datos) {
  const { data, error } = await supabase.rpc('crear_notificacion', {
    p_negocio_id: negocio.id, p_staff_id: staffId, p_titulo: datos.titulo, p_mensaje: datos.mensaje,
    // Sin límite (lo activa el operador para un negocio): ni tope al mes ni uno por día.
    p_programada: datos.programada.toISOString(), p_tope: negocio.notificaciones_sin_limite ? null : POR_MES,
  });
  if (error) throw errorDb(error, 'crear notificación');
  if (!data?.ok) {
    const [status, texto] = ERRORES[data?.error] || [400, 'No se pudo crear el mensaje.'];
    throw new HttpError(status, texto);
  }
  log.info('mensaje a clientes creado', {
    negocio_id: negocio.id, staff_id: staffId, operacion: 'crear_notificacion', notificacion_id: data.id,
    programada_para: datos.programada.toISOString(), usadas_mes: data.usadas,
  });
  return data.id;
}

// Para el panel: los últimos mensajes, cuántos usó este mes y a cuántas tarjetas llegaría.
async function resumen(negocioId, ahora = new Date(), { sinLimite = false } = {}) {
  const { desde, hasta } = mesCR(ahora);
  const [lista, usadas, tarjetas] = await Promise.all([
    supabase.from('notificaciones')
      .select('id, titulo, mensaje, programada_para, estado, enviada_en, destinatarios, errores, creado_en')
      .eq('negocio_id', negocioId).order('programada_para', { ascending: false }).limit(20),
    supabase.from('notificaciones').select('id', { count: 'exact', head: true })
      .eq('negocio_id', negocioId).in('estado', ['programada', 'enviando', 'enviada'])
      .gte('programada_para', desde.toISOString()).lt('programada_para', hasta.toISOString()),
    supabase.from('wallet_passes').select('cliente_id, clientes!inner(negocio_id)', { count: 'exact', head: true })
      .eq('clientes.negocio_id', negocioId),
  ]);
  for (const r of [lista, usadas, tarjetas]) if (r.error) throw errorDb(r.error, 'leer mensajes del negocio');
  return { lista: lista.data, usadas_mes: usadas.count || 0, por_mes: sinLimite ? null : POR_MES, tarjetas: tarjetas.count || 0 };
}

async function cancelar(negocioId, id) {
  const { data, error } = await supabase.from('notificaciones').update({ estado: 'cancelada' })
    .eq('id', id).eq('negocio_id', negocioId).eq('estado', 'programada').select('id').maybeSingle();
  if (error) throw errorDb(error, 'cancelar notificación');
  if (!data) throw new HttpError(409, 'Ese mensaje ya no se puede cancelar (ya se envió o se canceló).');
  log.info('mensaje a clientes cancelado', { negocio_id: negocioId, operacion: 'cancelar_notificacion', notificacion_id: id });
}

// Google: agrega el mensaje a cada tarjeta del negocio, de a pocas a la vez.
async function enviarGoogle(notificacion, negocio) {
  if (!env.google.habilitado) return { enviadas: 0, errores: 0 };
  const { data, error } = await supabase.from('wallet_passes').select('cliente_id, clientes!inner(negocio_id)')
    .eq('plataforma', 'google').eq('clientes.negocio_id', negocio.id);
  if (error) throw errorDb(error, 'leer tarjetas de Google');
  let enviadas = 0;
  let errores = 0;
  const pendientes = [...data];
  const trabajar = async () => {
    for (let fila = pendientes.shift(); fila; fila = pendientes.shift()) {
      try {
        await googleWallet.enviarMensaje(fila.cliente_id, negocio, notificacion);
        enviadas += 1;
      } catch {
        errores += 1; // ya quedó en el log (googleWallet.llamar)
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, trabajar));
  return { enviadas, errores };
}

async function enviar(notificacion) {
  const contexto = { negocio_id: notificacion.negocio_id, operacion: 'enviar_notificacion', notificacion_id: notificacion.id };
  try {
    const texto = textoParaTarjeta(notificacion);
    const { data: negocio, error } = await supabase.from('negocios')
      .update({ mensaje_actual: texto, mensaje_actual_en: new Date().toISOString() })
      .eq('id', notificacion.negocio_id).select('id, nombre').maybeSingle();
    if (error) throw errorDb(error, 'guardar mensaje actual');
    if (!negocio) throw new Error('negocio no encontrado');
    // Apple (y de paso Google): todas las tarjetas se refrescan; el iPhone avisa por el cambio.
    const { data: enCola, error: errorCola } = await supabase.rpc('encolar_sync_negocio', { p_negocio_id: negocio.id });
    if (errorCola) throw errorDb(errorCola, 'encolar tarjetas para el mensaje');
    const google = await enviarGoogle(notificacion, negocio);
    await supabase.from('notificaciones').update({
      estado: 'enviada', enviada_en: new Date().toISOString(), destinatarios: enCola || 0, errores: google.errores,
    }).eq('id', notificacion.id);
    log.info('mensaje a clientes enviado', { ...contexto, tarjetas: enCola, google_enviadas: google.enviadas, google_errores: google.errores });
  } catch (error) {
    log.error('no se pudo enviar el mensaje a clientes', { ...contexto, error });
    await supabase.from('notificaciones').update({ estado: 'fallida' }).eq('id', notificacion.id);
  }
}

// Worker: envía los mensajes que ya toca enviar.
async function procesarPendientes() {
  const { data, error } = await supabase.rpc('tomar_notificaciones_pendientes', { p_limite: 5 });
  if (error) throw errorDb(error, 'tomar notificaciones pendientes');
  for (const notificacion of data || []) await enviar(notificacion);
}

module.exports = { POR_MES, MAX_TITULO, MAX_MENSAJE, validar, textoParaTarjeta, mesCR, crear, resumen, cancelar, procesarPendientes };
