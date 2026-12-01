// Importar compras y clientes desde un archivo CSV (Excel → "Guardar como" → CSV).
//  - Se lee el archivo (separador coma, punto y coma o tabulador; con o sin comillas) y se
//    reconocen las columnas por su encabezado, con varios nombres posibles (ver COLUMNAS).
//  - Primero se revisa (probar): qué filas se aplicarían y cuáles tienen error, sin tocar nada.
//    Después se aplica todo de una vez en la base de datos (importar_compras / importar_clientes).
//  - Las compras no repiten factura: subir dos veces el mismo archivo no suma dos veces.
const crypto = require('node:crypto');
const supabase = require('../db/supabaseClient');
const qrcode = require('./qrcode.service');
const { codigoExterno } = require('./clientes.service');
const v = require('../utils/validacion');
const log = require('../utils/logger');
const { HttpError, errorDb } = require('../utils/errores');

const MAX_FILAS = 3000;

// Nombres de columna aceptados (sin tildes, en minúscula, con _ en vez de espacios).
const COLUMNAS = {
  compras: {
    // El código de la tarjeta o el código de cliente del negocio (ej. 1043): se prueban los dos.
    codigo: ['codigo', 'codigo_qr', 'codigo_cliente', 'numero_cliente', 'no_cliente', 'num_cliente', 'n_cliente', 'id_cliente', 'tarjeta', 'cliente'],
    identificacion: ['identificacion', 'cedula', 'cedula_juridica', 'cedula_fisica', 'ruc', 'nit'],
    telefono: ['telefono', 'tel', 'celular', 'whatsapp', 'movil'],
    monto: ['monto', 'total', 'monto_total', 'importe', 'valor', 'venta', 'total_factura'],
    factura: ['factura', 'numero_factura', 'no_factura', 'num_factura', 'n_factura', 'documento', 'consecutivo', 'comprobante'],
  },
  clientes: {
    nombre: ['nombre', 'nombres', 'nombre_contacto', 'contacto'],
    primer_apellido: ['primer_apellido', 'apellido', 'apellido1', 'apellidos'],
    segundo_apellido: ['segundo_apellido', 'apellido2'],
    telefono: ['telefono', 'tel', 'celular', 'whatsapp', 'movil'],
    correo: ['correo', 'email', 'correo_electronico', 'e_mail'],
    identificacion: ['identificacion', 'cedula', 'cedula_juridica', 'cedula_fisica', 'ruc', 'nit'],
    nombre_comercial: ['nombre_comercial', 'negocio', 'nombre_del_negocio', 'comercio', 'razon_social', 'empresa', 'local'],
    codigo_externo: ['codigo_cliente', 'numero_cliente', 'no_cliente', 'num_cliente', 'n_cliente', 'id_cliente', 'codigo'],
  },
};

// Plantillas que se descargan desde el panel (con una fila de ejemplo).
const PLANTILLAS = {
  compras: 'factura,codigo_cliente,cedula,telefono,monto\r\nFE-000123,1043,3101123456,88887777,"125000"\r\n',
  clientes: 'codigo_cliente,nombre_comercial,cedula,nombre,primer_apellido,telefono,correo\r\n1043,Pulpería La Esquina,3101123456,Ana,Vargas,88887777,ana@correo.com\r\n',
};

// --- CSV --------------------------------------------------------------------------
function separador(primeraLinea) {
  const cuenta = (c) => primeraLinea.split(c).length - 1;
  return [';', '\t', ','].reduce((mejor, c) => (cuenta(c) > cuenta(mejor) ? c : mejor), ',');
}

function leerCsv(texto) {
  const s = String(texto).replace(/^﻿/, '');
  const sep = separador(s.split(/\r?\n/, 1)[0] || '');
  const filas = [];
  let fila = [];
  let celda = '';
  let comillas = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (comillas) {
      if (c === '"' && s[i + 1] === '"') { celda += '"'; i++; } else if (c === '"') comillas = false;
      else celda += c;
    } else if (c === '"') comillas = true;
    else if (c === sep) { fila.push(celda); celda = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      fila.push(celda);
      filas.push(fila);
      fila = [];
      celda = '';
    } else celda += c;
  }
  if (celda !== '' || fila.length) { fila.push(celda); filas.push(fila); }
  return filas.map((f) => f.map((x) => x.trim())).filter((f) => f.some((x) => x !== ''));
}

const normalizarEncabezado = (h) => h.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[º°#.]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

// { campo: índice de columna } según los encabezados del archivo.
function mapearColumnas(encabezados, tipo) {
  const norm = encabezados.map(normalizarEncabezado);
  const mapa = {};
  for (const [campo, nombres] of Object.entries(COLUMNAS[tipo])) {
    const i = norm.findIndex((h) => nombres.includes(h));
    if (i >= 0) mapa[campo] = i;
  }
  return mapa;
}

function filasDelArchivo(texto, tipo) {
  if (!texto || !String(texto).trim()) throw new HttpError(400, 'El archivo está vacío.');
  const filas = leerCsv(texto);
  if (filas.length < 2) throw new HttpError(400, 'El archivo no tiene filas debajo de los encabezados.');
  if (filas.length - 1 > MAX_FILAS) throw new HttpError(413, `El archivo tiene más de ${MAX_FILAS} filas. Divídalo en varios archivos.`);
  const mapa = mapearColumnas(filas[0], tipo);
  return { mapa, filas: filas.slice(1).map((celdas, i) => ({ numero: i + 2, celdas })) }; // fila 1 = encabezados
}

// --- Montos ------------------------------------------------------------------------
// "₡125 000", "125.000", "125,000", "125.000,50" y "125000.50" → colones enteros.
function monto(valor) {
  let t = String(valor || '').replace(/[₡¢$\s]|CRC/gi, '');
  if (!t) return null;
  const punto = t.lastIndexOf('.');
  const coma = t.lastIndexOf(',');
  if (punto >= 0 && coma >= 0) {
    const decimal = punto > coma ? '.' : ',';
    t = t.split(decimal === '.' ? ',' : '.').join('').replace(decimal, '.');
  } else if (punto >= 0 || coma >= 0) {
    const sep = punto >= 0 ? '.' : ',';
    const partes = t.split(sep);
    // Un solo separador con 1 o 2 cifras después = decimales; si no, separa miles.
    t = partes.length === 2 && partes[1].length <= 2 ? `${partes[0]}.${partes[1]}` : partes.join('');
  }
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const n = Math.round(Number(t));
  return n > 0 && n <= 100000000 ? n : null;
}

const limpiarId = (x) => String(x || '').replace(/[^0-9a-z]/gi, '').toUpperCase();
const normalizarFactura = (x) => String(x || '').replace(/\s/g, '').toUpperCase();

// --- Clientes del negocio (para encontrar a quién es cada compra) -----------------------
async function clientesDelNegocio(negocioId) {
  const todos = [];
  for (let desde = 0; ; desde += 1000) {
    const { data, error } = await supabase.from('clientes')
      .select('id, nombre, primer_apellido, nombre_comercial, telefono, identificacion, codigo_qr, codigo_externo')
      .eq('negocio_id', negocioId).order('creado_en').range(desde, desde + 999);
    if (error) throw errorDb(error, 'leer clientes para importar');
    todos.push(...data);
    if (data.length < 1000) break;
  }
  const porCodigo = new Map();
  const porTelefono = new Map();
  const porId = new Map();
  const porExterno = new Map();
  for (const c of todos) {
    if (c.codigo_externo) porExterno.set(c.codigo_externo, c);
    porCodigo.set(c.codigo_qr.toUpperCase(), c);
    porCodigo.set(c.codigo_qr.slice(-8).toUpperCase(), c); // los 8 del final, como en el staff
    porTelefono.set(c.telefono, c);
    const id = limpiarId(c.identificacion);
    if (id) porId.set(id, porId.has(id) ? 'repetida' : c);
  }
  return { porCodigo, porTelefono, porId, porExterno, total: todos.length };
}

const nombreCliente = (c) => c.nombre_comercial || [c.nombre, c.primer_apellido].filter(Boolean).join(' ');

function puntosPor(negocio, montoColones) {
  return negocio.tipo_programa === 'cashback'
    ? Math.floor((montoColones * Number(negocio.cashback_porcentaje)) / 100)
    : Math.floor(montoColones / negocio.colones_por_punto);
}

// Revisa las compras del archivo. Devuelve las filas listas para aplicar y las que tienen error.
async function revisarCompras(negocio, texto) {
  if (!['puntos', 'cashback'].includes(negocio.tipo_programa)) {
    throw new HttpError(409, 'Este negocio usa estampas: la carga de compras es para puntos o cashback.');
  }
  const { mapa, filas } = filasDelArchivo(texto, 'compras');
  const faltan = [];
  if (mapa.monto === undefined) faltan.push('monto');
  if (mapa.factura === undefined) faltan.push('factura');
  if (mapa.codigo === undefined && mapa.identificacion === undefined && mapa.telefono === undefined) faltan.push('código, cédula o teléfono del cliente');
  if (faltan.length) throw new HttpError(400, `Al archivo le faltan columnas: ${faltan.join(', ')}. Descargue la plantilla para ver el formato.`);

  const indice = await clientesDelNegocio(negocio.id);
  const facturas = new Set();
  const listas = [];
  const errores = [];
  for (const { numero, celdas } of filas) {
    const celda = (campo) => (mapa[campo] === undefined ? '' : celdas[mapa[campo]] || '');
    const error = (texto) => errores.push({ fila: numero, error: texto });
    const factura = normalizarFactura(celda('factura'));
    if (!factura) { error('Falta el número de factura.'); continue; }
    if (factura.length > 60) { error('El número de factura es demasiado largo.'); continue; }
    if (facturas.has(factura)) { error(`La factura ${factura} está repetida en el archivo.`); continue; }
    const m = monto(celda('monto'));
    if (!m) { error(`El monto "${celda('monto')}" no es válido.`); continue; }
    let cliente = null;
    const codigo = celda('codigo').toUpperCase();
    const id = limpiarId(celda('identificacion'));
    const tel = v.normalizarTelefono(celda('telefono'));
    if (codigo) {
      let externo = null;
      try { externo = codigoExterno(codigo); } catch { /* no es un código de cliente */ }
      cliente = indice.porCodigo.get(codigo) || (externo && indice.porExterno.get(externo)) || null;
    }
    if (!cliente && id) {
      const c = indice.porId.get(id);
      if (c === 'repetida') { error(`Hay varios clientes con la identificación ${celda('identificacion')}: use el código o el teléfono.`); continue; }
      cliente = c || null;
    }
    if (!cliente && tel) cliente = indice.porTelefono.get(tel) || null;
    if (!cliente) { error('No se encontró al cliente (revise el código, la cédula o el teléfono).'); continue; }
    const puntos = puntosPor(negocio, m);
    if (puntos < 1) { error(`El monto ₡${m.toLocaleString('es-CR')} no alcanza para sumar.`); continue; }
    facturas.add(factura);
    listas.push({ fila: numero, cliente_id: cliente.id, cliente: nombreCliente(cliente), monto: m, factura, puntos });
  }
  return { filas: filas.length, listas, errores, columnas: Object.keys(mapa) };
}

// Revisa los clientes del archivo (teléfono obligatorio; nombre o nombre comercial).
function revisarClientes(negocio, texto) {
  const { mapa, filas } = filasDelArchivo(texto, 'clientes');
  if (mapa.telefono === undefined || (mapa.nombre === undefined && mapa.nombre_comercial === undefined)) {
    throw new HttpError(400, 'Al archivo le faltan columnas: teléfono y nombre (o nombre comercial). Descargue la plantilla para ver el formato.');
  }
  const telefonos = new Set();
  const codigos = new Set();
  const listas = [];
  const errores = [];
  for (const { numero, celdas } of filas) {
    const celda = (campo) => (mapa[campo] === undefined ? '' : celdas[mapa[campo]] || '');
    try {
      const telefono = v.telefono(celda('telefono'));
      if (telefonos.has(telefono)) throw new HttpError(400, `El teléfono ${telefono} está repetido en el archivo.`);
      const comercial = v.texto(celda('nombre_comercial'), 'nombre comercial', { max: 80 });
      const nombre = v.texto(celda('nombre'), 'nombre', { max: 100 }) || comercial;
      if (!nombre) throw new HttpError(400, 'Falta el nombre.');
      const correoTexto = celda('correo');
      const externo = codigoExterno(celda('codigo_externo'));
      if (externo && codigos.has(externo)) throw new HttpError(400, `El código de cliente ${externo} está repetido en el archivo.`);
      telefonos.add(telefono);
      if (externo) codigos.add(externo);
      listas.push({
        fila: numero, nombre, telefono,
        primer_apellido: v.texto(celda('primer_apellido'), 'primer apellido', { max: 100 }),
        segundo_apellido: v.texto(celda('segundo_apellido'), 'segundo apellido', { max: 100 }),
        correo: correoTexto ? v.correo(correoTexto) : null,
        identificacion: v.texto(celda('identificacion'), 'identificación', { max: 30 }),
        nombre_comercial: comercial,
        codigo_externo: externo,
        codigo_qr: qrcode.generarCodigo(negocio.slug),
      });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      errores.push({ fila: numero, error: e.message });
    }
  }
  return { filas: filas.length, listas, errores, columnas: Object.keys(mapa) };
}

// --- Aplicar --------------------------------------------------------------------------
async function anotar(negocioId, datos) {
  const { error } = await supabase.from('importaciones').insert({ negocio_id: negocioId, ...datos, detalle: datos.detalle.slice(0, 500) });
  if (error) log.error('no se pudo anotar la importación', { negocio_id: negocioId, operacion: 'importar', error });
}

async function aplicarCompras(negocio, revision, { archivo, hechoPor, traducir }) {
  const lote = crypto.randomUUID();
  let resultado = { aplicadas: 0, puntos: 0, resultados: [] };
  if (revision.listas.length) {
    const { data, error } = await supabase.rpc('importar_compras', {
      p_negocio_id: negocio.id, p_lote: lote,
      p_filas: revision.listas.map(({ fila, cliente_id: clienteId, monto: m, factura }) => ({ fila, cliente_id: clienteId, monto: m, factura })),
    });
    if (error) throw errorDb(error, 'importar compras');
    resultado = data;
  }
  const erroresSql = resultado.resultados.filter((r) => !r.ok).map((r) => ({ fila: r.fila, error: traducir(r.error) }));
  const errores = [...revision.errores, ...erroresSql].sort((a, b) => a.fila - b.fila);
  await anotar(negocio.id, {
    tipo: 'compras', archivo, filas: revision.filas, aplicadas: resultado.aplicadas, con_error: errores.length,
    puntos: resultado.puntos, detalle: errores, hecho_por: hechoPor,
  });
  log.info('compras importadas', { negocio_id: negocio.id, operacion: 'importar_compras', lote, aplicadas: resultado.aplicadas, con_error: errores.length });
  return { lote, aplicadas: resultado.aplicadas, puntos: resultado.puntos, con_error: errores.length, errores: errores.slice(0, 200) };
}

async function aplicarClientes(negocio, revision, { archivo, hechoPor }) {
  let resultado = { creados: 0, actualizados: 0, resultados: [] };
  if (revision.listas.length) {
    const { data, error } = await supabase.rpc('importar_clientes', { p_negocio_id: negocio.id, p_filas: revision.listas });
    if (error) throw errorDb(error, 'importar clientes');
    resultado = data;
  }
  const erroresSql = resultado.resultados.filter((r) => !r.ok)
    .map((r) => ({
      fila: r.fila,
      error: /codigo_externo/.test(r.error) ? 'Ese código de cliente ya lo tiene otro cliente.'
        : /codigo_qr/.test(r.error) ? 'No se pudo generar su código. Vuelva a subir el archivo.' : 'No se pudo guardar este cliente.',
    }));
  const errores = [...revision.errores, ...erroresSql].sort((a, b) => a.fila - b.fila);
  await anotar(negocio.id, {
    tipo: 'clientes', archivo, filas: revision.filas, aplicadas: resultado.creados + resultado.actualizados,
    con_error: errores.length, detalle: errores, hecho_por: hechoPor,
  });
  log.info('clientes importados', { negocio_id: negocio.id, operacion: 'importar_clientes', creados: resultado.creados, actualizados: resultado.actualizados });
  return { creados: resultado.creados, actualizados: resultado.actualizados, con_error: errores.length, errores: errores.slice(0, 200) };
}

module.exports = {
  MAX_FILAS, COLUMNAS, PLANTILLAS, leerCsv, mapearColumnas, normalizarEncabezado, monto, puntosPor,
  revisarCompras, revisarClientes, aplicarCompras, aplicarClientes,
};
