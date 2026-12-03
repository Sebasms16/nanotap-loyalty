// Consultas y operaciones de clientes compartidas entre rutas.
const crypto = require('node:crypto');
const supabase = require('../db/supabaseClient');
const env = require('../config/env');
const qrcode = require('./qrcode.service');
const googleWallet = require('./googleWallet.service');
const log = require('../utils/logger');
const { reglasDelNegocio } = require('../utils/reglas');
const niveles = require('./niveles.service');
const puntos = require('./puntos.service');
const cashback = require('./cashback.service');
const ruta = require('./ruta.service');
const v = require('../utils/validacion');
const { HttpError, errorDb } = require('../utils/errores');

const CAMPOS_PUBLICOS_NEGOCIO = 'id, nombre, slug, logo_url, color_primario, color_secundario, sellos_para_premio, descripcion_premio, reglas, activo, '
  + 'niveles_activos, niveles, temporada_meses, temporada_inicio, inactividad_meses, '
  + 'tipo_programa, colones_por_punto, premios_puntos, puntos_factura_obligatoria, cashback_porcentaje, cashback_minimo, '
  + 'sorpresas_activas, sorpresas_premios, ruta_paradas, clientes_empresa, pide_codigo_cliente';

async function negocioActivoPorSlug(slug) {
  const { data, error } = await supabase
    .from('negocios').select(CAMPOS_PUBLICOS_NEGOCIO).eq('slug', String(slug).toLowerCase()).maybeSingle();
  if (error) throw errorDb(error, 'buscar negocio');
  if (!data || !data.activo) throw new HttpError(404, 'Este programa de lealtad no existe o no está disponible.');
  return data;
}

function negocioPublico(n) {
  return {
    nombre: n.nombre, slug: n.slug, logo_url: n.logo_url,
    color_primario: n.color_primario, color_secundario: n.color_secundario,
    sellos_para_premio: ruta.esRuta(n) ? ruta.meta(n) : n.sellos_para_premio,
    // Con niveles, quien se inscribe empieza en Bronce: ve el premio de ese nivel.
    descripcion_premio: niveles.activos(n) ? niveles.configuracion(n)[0].premio : n.descripcion_premio,
    niveles_activos: niveles.activos(n),
    clientes_empresa: Boolean(n.clientes_empresa), // el formulario pide nombre comercial y cédula jurídica
    pide_codigo_cliente: Boolean(n.pide_codigo_cliente), // y el código de cliente del sistema del negocio
    reglas: reglasDelNegocio(n),
    tipo_programa: n.tipo_programa || 'estampas',
    puntos: puntos.paraMostrar(n, 0), // regla y catálogo; null si no usa puntos
    cashback: cashback.paraMostrar(n, 0), // % y saldo mínimo; null si no usa cashback
    // Ruta de emprendedores: los puestos (nombre y logo) y cuántos hay que visitar.
    ruta: ruta.esRuta(n) ? {
      total: ruta.total(n), meta: ruta.meta(n),
      paradas: ruta.paradas(n).map((p) => ({ nombre: p.nombre, logo_url: p.logo_url || null })),
    } : null,
  };
}

// Busca por id (uuid) o por el código del QR, que es lo que lee el escáner del staff.
async function clienteConNegocio(idOCodigo) {
  const consulta = supabase.from('clientes').select('*, negocio:negocios(*)');
  const { data, error } = v.esUuid(idOCodigo)
    ? await consulta.eq('id', idOCodigo).maybeSingle()
    : await consulta.eq('codigo_qr', String(idOCodigo).trim().toUpperCase()).maybeSingle();
  if (error) throw errorDb(error, 'buscar cliente');
  return data;
}

// Código escrito a mano: basta con los 8 caracteres del final ("C8D73F94"), porque el staff
// solo busca en su negocio. Acepta minúsculas, espacios y la letra O por un cero (el código
// solo usa 0-9 y A-F). Devuelve el código corto, o null si es otra cosa (id o código completo).
function codigoCorto(texto) {
  const limpio = String(texto ?? '').toUpperCase().replace(/[\s-]+/g, '').replace(/O/g, '0');
  return /^[0-9A-F]{8}$/.test(limpio) ? limpio : null;
}

// Código de cliente del sistema del negocio (ej. Celicsa: 1043). Sin espacios y en mayúscula; si es
// solo números, sin ceros a la izquierda ("0043" y "43" son el mismo).
function codigoExterno(valor, { requerido = false } = {}) {
  const t = String(valor ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!t) {
    if (requerido) throw new HttpError(400, 'Escriba su código de cliente.');
    return null;
  }
  if (!/^[0-9A-Z-]{1,20}$/.test(t)) throw new HttpError(400, 'El código de cliente solo lleva números y letras.');
  return /^\d+$/.test(t) ? t.replace(/^0+(?=\d)/, '') : t;
}
const CODIGO_TOMADO = 'Ese código de cliente ya está registrado con otro teléfono. Revíselo o pídale ayuda a su vendedor.';

// Cédula jurídica (10 dígitos) o física (9): se guarda solo con los dígitos.
// Opcional en la inscripción (requerido: false): vacía = null; escrita, tiene que ser válida.
function cedulaJuridica(valor, { requerido = true } = {}) {
  const digitos = String(valor ?? '').replace(/\D/g, '');
  if (!digitos && !requerido) return null;
  if (!digitos) throw new HttpError(400, 'Escriba la cédula jurídica del local.');
  if (digitos.length < 9 || digitos.length > 12) throw new HttpError(400, 'Revise la cédula: la jurídica tiene 10 dígitos (ej. 3-101-123456).');
  return digitos;
}
const soloDigitos = (x) => String(x ?? '').replace(/\D/g, '');

// RF-04: el staff solo ve clientes de su negocio.
async function clienteDelStaff(idOCodigo, staff) {
  // Negocios con código de cliente propio: primero se busca por ese código (ej. "1043").
  if (staff.negocio?.pide_codigo_cliente) {
    let externo = null;
    try { externo = codigoExterno(idOCodigo); } catch { /* no es un código de cliente */ }
    if (externo) {
      const { data, error } = await supabase.from('clientes').select('*, negocio:negocios(*)')
        .eq('negocio_id', staff.negocio_id).eq('codigo_externo', externo).maybeSingle();
      if (error) throw errorDb(error, 'buscar cliente por código de cliente');
      if (data) return data;
    }
  }
  // Cédula (9 a 12 dígitos): en negocios cuyos clientes son locales, se busca por ella.
  const cedula = soloDigitos(idOCodigo);
  if (/^[\d\s-]+$/.test(String(idOCodigo ?? '').trim()) && cedula.length >= 9 && cedula.length <= 12) {
    const { data, error } = await supabase.from('clientes').select('*, negocio:negocios(*)')
      .eq('negocio_id', staff.negocio_id).ilike('identificacion', `%${cedula.slice(-6)}%`).limit(50);
    if (error) throw errorDb(error, 'buscar cliente por cédula');
    const iguales = data.filter((c) => soloDigitos(c.identificacion) === cedula);
    if (iguales.length === 1) return iguales[0];
    if (iguales.length > 1) throw new HttpError(409, 'Hay más de un local con esa cédula. Escriba el código de la tarjeta.');
    throw new HttpError(404, 'No se encontró ningún cliente con esa cédula.');
  }
  const corto = codigoCorto(idOCodigo);
  if (corto) {
    const { data, error } = await supabase.from('clientes').select('*, negocio:negocios(*)')
      .eq('negocio_id', staff.negocio_id).like('codigo_qr', `%-${corto}`).limit(2);
    if (error) throw errorDb(error, 'buscar cliente por código corto');
    if (data.length === 1) return data[0];
    if (data.length > 1) throw new HttpError(409, 'Hay más de una tarjeta con ese final. Escriba el código completo.');
    throw new HttpError(404, 'No se encontró ningún cliente con ese código.');
  }
  const cliente = await clienteConNegocio(idOCodigo);
  if (!cliente) throw new HttpError(404, 'No se encontró ningún cliente con ese código.');
  if (cliente.negocio_id !== staff.negocio_id) throw new HttpError(403, 'Este cliente pertenece a otro negocio.');
  return cliente;
}

// El pass de Apple se crea al inscribirse para poder mostrar el botón con su
// serial; el iPhone lo descarga cuando el cliente toca "Agregar a Apple Wallet".
async function asegurarPassApple(clienteId) {
  const { data: existente, error } = await supabase
    .from('wallet_passes').select('*').eq('cliente_id', clienteId).eq('plataforma', 'apple').maybeSingle();
  if (error) throw errorDb(error, 'buscar pass Apple');
  if (existente) return existente;
  const { data, error: errorInsert } = await supabase
    .from('wallet_passes')
    .upsert(
      {
        cliente_id: clienteId,
        plataforma: 'apple',
        serial_number: crypto.randomUUID(),
        auth_token: crypto.randomBytes(24).toString('hex'),
      },
      { onConflict: 'cliente_id,plataforma', ignoreDuplicates: true }
    )
    .select()
    .maybeSingle();
  if (errorInsert) throw errorDb(errorInsert, 'crear pass Apple');
  return data || asegurarPassApple(clienteId); // si otra request lo creó primero
}

// Lo que ve el cliente tras inscribirse (o al volver a inscribirse con su teléfono).
async function tarjetaParaCliente(cliente, negocio, existente) {
  let apple = null;
  if (env.apple.habilitado) {
    const pass = await asegurarPassApple(cliente.id);
    apple = `/api/wallet/apple/passes/${pass.serial_number}.pkpass`;
  }
  return {
    existente,
    cliente: {
      id: cliente.id,
      nombre: cliente.nombre,
      codigo_qr: cliente.codigo_qr,
      sellos_actuales: cliente.sellos_actuales,
      puntos: cliente.puntos || 0,
      premios_canjeados: cliente.premios_canjeados,
    },
    negocio: negocioPublico(negocio),
    wallets: { apple, google: env.google.habilitado },
    qr: await qrcode.imagenDataUrl(cliente.codigo_qr),
  };
}

// ---------------------------------------------------------------------------
// Teléfono ya inscrito (por ejemplo, borró la tarjeta del wallet o cambió de teléfono):
// llena el formulario otra vez y, si el correo es el mismo con que se inscribió, se le
// muestra su tarjeta para volver a agregarla. Con el teléfono solo no basta, porque
// cualquiera que sepa el número podría verla y usarla.
// ---------------------------------------------------------------------------
// Los clientes importados de un archivo pueden no tener correo: se reconocen por la identificación
// (cédula) y se les guarda el correo. Al llenar el formulario aceptan los términos.
const mismaIdentificacion = (a, b) => Boolean(a && b) && String(a).replace(/[^0-9a-z]/gi, '').toUpperCase() === String(b).replace(/[^0-9a-z]/gi, '').toUpperCase();

async function tarjetaExistente(cliente, datos, negocio) {
  const correoEscrito = datos.correo;
  const contexto = { negocio_id: negocio.id, cliente_id: cliente.id, operacion: 'inscripcion' };
  if (!cliente.correo && cliente.importado_en) {
    if (!mismaIdentificacion(cliente.identificacion, datos.identificacion)) {
      log.info('cliente importado sin correo; la identificación no coincide', contexto);
      throw new HttpError(409, `Este teléfono ya está registrado. Escriba su número de identificación (cédula) tal como lo tiene ${negocio.nombre}, o pídale ayuda a su vendedor.`);
    }
    const { data, error } = await supabase.from('clientes')
      .update({ correo: correoEscrito, acepto_terminos: true, acepto_terminos_en: new Date().toISOString() })
      .eq('id', cliente.id).select().single();
    if (error) throw errorDb(error, 'completar cliente importado');
    log.info('cliente importado completó su inscripción', contexto);
    return tarjetaParaCliente(data, negocio, true);
  }
  if (String(cliente.correo || '').toLowerCase() !== correoEscrito) {
    log.info('teléfono ya inscrito con otro correo; no se muestra la tarjeta', contexto);
    throw new HttpError(409, `Este teléfono ya tiene una tarjeta, pero con otro correo. Escriba el correo con que se inscribió o pídale ayuda al personal de ${negocio.nombre}.`);
  }
  log.info('teléfono ya inscrito; se muestra su tarjeta otra vez', contexto);
  if (!cliente.acepto_terminos) {
    // Importado con correo: al llenar el formulario acepta los términos.
    await supabase.from('clientes').update({ acepto_terminos: true, acepto_terminos_en: new Date().toISOString() }).eq('id', cliente.id);
  }
  return tarjetaParaCliente(cliente, negocio, true);
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// La tarjeta que abre un enlace de los que se enviaban por correo (ya no se envían;
// se deja para que los enlaces de las últimas 24 horas sigan sirviendo).
async function tarjetaPorEnlace(slug, token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new HttpError(400, 'Este enlace no es válido. Escriba sus datos de nuevo para recibir otro.');
  }
  const negocio = await negocioActivoPorSlug(slug);
  const { data, error } = await supabase
    .from('enlaces_tarjeta').select('expira_en, cliente:clientes(*)').eq('token_hash', hashToken(token)).maybeSingle();
  if (error) throw errorDb(error, 'buscar enlace de tarjeta');
  if (!data?.cliente || data.cliente.negocio_id !== negocio.id) {
    throw new HttpError(404, 'Este enlace no es válido. Escriba sus datos de nuevo para recibir otro.');
  }
  if (Date.parse(data.expira_en) < Date.now()) {
    throw new HttpError(410, 'Este enlace ya venció. Escriba sus datos de nuevo para recibir otro.');
  }
  log.info('tarjeta abierta desde el enlace del correo', { negocio_id: negocio.id, cliente_id: data.cliente.id, operacion: 'enlace_tarjeta' });
  return tarjetaParaCliente(data.cliente, negocio, true);
}

// RF-02. Si el teléfono ya existe en este negocio no se duplica: con el mismo correo se
// le muestra su tarjeta otra vez (tarjetaExistente).
async function inscribir(negocio, cuerpo) {
  if (cuerpo.acepto_terminos !== true) {
    throw new HttpError(400, 'Debe aceptar los términos y el tratamiento de sus datos para continuar.');
  }
  // Clientes que son negocios (ej. pulperías): el nombre del local es obligatorio;
  // la cédula jurídica y el nombre de quien atiende son opcionales (si falta el nombre, se usa el del local).
  const empresa = Boolean(negocio.clientes_empresa);
  const comercial = empresa ? v.texto(cuerpo.nombre_comercial, 'nombre del local', { requerido: true, max: 80 }) : null;
  const datos = {
    negocio_id: negocio.id,
    nombre: empresa ? (v.texto(cuerpo.nombre, 'nombre del encargado') || comercial) : v.texto(cuerpo.nombre, 'nombre', { requerido: true }),
    primer_apellido: v.texto(cuerpo.primer_apellido, 'primer apellido', { requerido: !empresa }),
    segundo_apellido: v.texto(cuerpo.segundo_apellido, 'segundo apellido'),
    telefono: v.telefono(cuerpo.telefono),
    correo: v.correo(cuerpo.correo),
    fecha_nacimiento: v.fecha(cuerpo.fecha_nacimiento, 'fecha de nacimiento'),
    identificacion: empresa ? cedulaJuridica(cuerpo.identificacion, { requerido: false }) : v.texto(cuerpo.identificacion, 'identificación', { max: 30 }),
    nombre_comercial: comercial,
    codigo_externo: negocio.pide_codigo_cliente ? codigoExterno(cuerpo.codigo_cliente, { requerido: true }) : null,
    acepto_terminos: true,
    acepto_terminos_en: new Date().toISOString(),
  };
  const contexto = { negocio_id: negocio.id, operacion: 'inscripcion' };

  const buscarExistente = async () => {
    const { data, error } = await supabase
      .from('clientes').select('*').eq('negocio_id', negocio.id).eq('telefono', datos.telefono).maybeSingle();
    if (error) throw errorDb(error, 'buscar cliente por teléfono');
    return data;
  };

  const previo = await buscarExistente();
  // El código de cliente no se repite: si ya lo tiene otro teléfono, no se inscribe con él.
  if (datos.codigo_externo) {
    const { data: duenio, error: e } = await supabase.from('clientes').select('telefono')
      .eq('negocio_id', negocio.id).eq('codigo_externo', datos.codigo_externo).maybeSingle();
    if (e) throw errorDb(e, 'revisar código de cliente');
    if (duenio && duenio.telefono !== datos.telefono) throw new HttpError(409, CODIGO_TOMADO);
  }
  if (previo) {
    return tarjetaExistente(previo, datos, negocio);
  }

  for (let intento = 0; intento < 3; intento++) {
    const { data, error } = await supabase
      .from('clientes').insert({ ...datos, codigo_qr: qrcode.generarCodigo(negocio.slug) }).select().single();
    if (!error) {
      log.info('cliente inscrito', { ...contexto, cliente_id: data.id });
      return tarjetaParaCliente(data, negocio, false);
    }
    if (error.code !== '23505') throw errorDb(error, 'insertar cliente');
    if (/codigo_externo/.test(error.message)) throw new HttpError(409, CODIGO_TOMADO);
    // Violación de unicidad: o chocó el código QR (reintentar) o el mismo
    // teléfono se inscribió en paralelo (devolver ese cliente).
    const carrera = await buscarExistente();
    if (carrera) return tarjetaExistente(carrera, datos, negocio);
  }
  throw new Error('no se pudo generar un código QR único');
}

// RNF-02 / sección 12: eliminación completa de los datos de un cliente (Ley 8968).
async function eliminarCliente(clienteId) {
  const { data: passes, error } = await supabase
    .from('wallet_passes').select('plataforma, serial_number').eq('cliente_id', clienteId);
  if (error) throw errorDb(error, 'leer passes del cliente');
  const contexto = { cliente_id: clienteId, operacion: 'eliminar_cliente' };

  for (const pass of passes) {
    if (pass.plataforma === 'google' && env.google.habilitado) {
      // Best effort: si falla, igual se borran los datos en nuestra BD.
      await googleWallet.inactivarObjeto(pass.serial_number, contexto).catch(() => {});
    }
    if (pass.plataforma === 'apple') {
      const { error: e } = await supabase
        .from('apple_device_registrations').delete().eq('serial_number', pass.serial_number);
      if (e) throw errorDb(e, 'borrar registros Apple');
    }
  }
  // on delete cascade borra eventos, passes y reintentos pendientes.
  const { data, error: errorDelete } = await supabase.from('clientes').delete().eq('id', clienteId).select('id');
  if (errorDelete) throw errorDb(errorDelete, 'eliminar cliente');
  if (!data.length) throw new HttpError(404, 'Cliente no encontrado.');
  log.info('cliente eliminado a solicitud (Ley 8968)', contexto);
}

module.exports = {
  negocioActivoPorSlug, negocioPublico, clienteConNegocio, clienteDelStaff, codigoCorto, cedulaJuridica, codigoExterno, inscribir, tarjetaPorEnlace, eliminarCliente,
};
