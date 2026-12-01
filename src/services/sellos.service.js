// Lógica de sumar sello (RF-05) y canjear premio (RF-06), y su equivalente con
// puntos (sumar puntos por el monto de una compra y canjearlos por un premio)
// y con cashback (sumar saldo por el monto de una compra y usarlo para pagar).
// El cambio en la BD es atómico (funciones SQL en schema.sql). La actualización
// de los wallets se dispara después de responder: si Apple/Google fallan,
// el cambio ya quedó guardado y walletSync lo reintenta (RNF-03).
const supabase = require('../db/supabaseClient');
const walletSync = require('./walletSync.service');
const log = require('../utils/logger');
const { HttpError, errorDb } = require('../utils/errores');

const ERRORES_SQL = {
  cliente_no_encontrado: [404, 'Cliente no encontrado.'],
  cliente_de_otro_negocio: [403, 'Este cliente pertenece a otro negocio.'],
  negocio_inactivo: [403, 'El negocio está inactivo.'],
  sellos_insuficientes: [409, 'El cliente todavía no tiene suficientes sellos para canjear.'],
  programa_de_puntos: [409, 'Este negocio no usa estampas: registre el monto de la compra.'],
  programa_de_estampas: [409, 'Este negocio usa estampas, no puntos ni cashback.'],
  programa_sin_catalogo: [409, 'Este negocio no tiene catálogo de premios.'],
  programa_sin_cashback: [409, 'Este negocio no usa cashback.'],
  monto_sin_cashback: [400, 'El monto es muy bajo: no alcanza para sumar cashback.'],
  saldo_bajo_minimo: [409, 'El cliente todavía no alcanza el saldo mínimo para usarlo.'],
  saldo_insuficiente: [409, 'El cliente no tiene tanto saldo.'],
  monto_invalido: [400, 'Escriba el monto de la compra en colones.'],
  monto_insuficiente: [400, 'El monto no alcanza para sumar un punto.'],
  factura_requerida: [400, 'Este negocio pide el número de factura para sumar puntos.'],
  factura_repetida: [409, 'Esa factura ya se usó para sumar puntos.'],
  monto_sobre_tope: [403, 'La compra supera el tope del negocio: solo un administrador puede registrarla.'],
  compra_muy_seguida: [409, 'Este cliente acaba de sumar puntos. Espere unos minutos antes de registrar otra compra.'],
  premio_no_encontrado: [404, 'Ese premio ya no está en el catálogo.'],
  puntos_insuficientes: [409, 'El cliente no tiene suficientes puntos para ese premio.'],
  sorpresa_no_encontrada: [404, 'No se encontró ese premio sorpresa.'],
  sorpresa_ya_entregada: [409, 'Ese premio sorpresa ya se entregó.'],
  // Ruta de emprendedores
  programa_de_ruta: [409, 'Esta es una ruta: cada emprendimiento pone su propia estampa.'],
  programa_sin_ruta: [409, 'Este negocio no es una ruta de emprendedores.'],
  staff_sin_parada: [403, 'Este usuario no está asignado a ningún emprendimiento de la ruta. Solo puede entregar el premio.'],
  parada_no_encontrada: [409, 'El emprendimiento de este usuario ya no está en la ruta.'],
  parada_ya_visitada: [409, 'Esta persona ya tiene la estampa de este emprendimiento.'],
  ruta_ya_canjeada: [409, 'Esta persona ya retiró el premio de la ruta.'],
  // Anular compras
  motivo_requerido: [400, 'Escriba el motivo de la anulación (ej. devolución o error al digitar).'],
  compra_no_encontrada: [404, 'No se encontró esa compra.'],
  compra_ya_anulada: [409, 'Esa compra ya estaba anulada.'],
  puntos_ya_usados: [409, 'El cliente ya usó parte de los puntos de esa compra: no se puede anular sin dejarlo en negativo.'],
  // Quitar (ajuste manual)
  cantidad_invalida: [400, 'Escriba cuánto quiere quitar.'],
  saldo_insuficiente_para_quitar: [409, 'El cliente no tiene tanto: no se puede quitar más de lo que lleva.'],
  parada_no_visitada: [409, 'El cliente no tiene la estampa de ese puesto.'],
};

// parametros: lo que identifica sobre qué se actúa (por defecto, el cliente).
async function ejecutar(funcion, tipo, clienteId, staff, extra = {}, parametros = { p_cliente_id: clienteId }) {
  const contexto = { operacion: tipo, negocio_id: staff.negocio_id, cliente_id: clienteId, staff_id: staff.id };
  const { data, error } = await supabase.rpc(funcion, {
    ...parametros,
    p_negocio_id: staff.negocio_id,
    p_staff_id: staff.id,
    ...extra,
  });

  if (error) {
    const conocido = Object.keys(ERRORES_SQL).find((clave) => error.message?.includes(clave));
    if (conocido) {
      log.warn(`${tipo} rechazado: ${conocido}`, contexto);
      throw new HttpError(...ERRORES_SQL[conocido]);
    }
    throw errorDb(error, funcion);
  }

  log.info(`${tipo} registrado`, {
    ...(data.puntos_restados ? { puntos_restados: data.puntos_restados } : {}),
    ...contexto,
    ...(data.puntos_actuales !== undefined ? { puntos_actuales: data.puntos_actuales } : { sellos_actuales: data.sellos_actuales }),
  });
  if (data.sorpresa) log.info('premio sorpresa', { ...contexto, premio: data.sorpresa.premio, estampa: data.sorpresa.estampa });
  setImmediate(() => walletSync.sincronizarCliente(clienteId, { operacion: tipo }));
  return data;
}

// El mensaje en español de un error de las funciones SQL (ej. en la importación de compras).
function mensajeDeError(texto) {
  const conocido = Object.keys(ERRORES_SQL).find((clave) => String(texto).includes(clave));
  return conocido ? ERRORES_SQL[conocido][1] : 'No se pudo registrar esta compra.';
}

module.exports = {
  mensajeDeError,
  sumarSello: (clienteId, staff) => ejecutar('sumar_sello', 'sello', clienteId, staff),
  // Ruta: el puesto sale del usuario (staff.parada_id); lo revisa la función SQL.
  sumarParada: (clienteId, staff) => ejecutar('sumar_parada', 'parada', clienteId, staff),
  canjearPremio: (clienteId, staff) => ejecutar('canjear_premio', 'canje', clienteId, staff),
  // El tope por compra no aplica al administrador del negocio (lo revisa la función SQL).
  sumarPuntos: (clienteId, staff, { monto, factura }) => ejecutar('sumar_puntos', 'puntos', clienteId, staff, {
    p_monto: monto, p_factura: factura || null, p_sin_tope: staff.rol === 'administrador',
  }),
  usarCashback: (clienteId, staff, monto) => ejecutar('usar_cashback', 'usar_cashback', clienteId, staff, { p_monto: monto }),
  canjearPuntos: (clienteId, staff, premioId) => ejecutar('canjear_puntos', 'canje_puntos', clienteId, staff, {
    p_premio_id: premioId,
  }),
  // Devolución o error: resta lo que dio la compra y libera la factura (solo el administrador; lo revisa la ruta).
  anularCompra: (clienteId, staff, eventoId, motivo) => ejecutar('anular_compra', 'anular_compra', clienteId, staff, { p_motivo: motivo }, {
    p_evento_id: eventoId,
  }),
  // Ajuste manual del administrador (lo revisa la ruta): quita una cantidad o, en la ruta, un puesto.
  quitar: (clienteId, staff, { cantidad, motivo, parada }) => ejecutar('quitar_saldo', 'quitar', clienteId, staff, {
    p_cantidad: cantidad ?? null, p_motivo: motivo, p_parada: parada ?? null,
  }),
  entregarSorpresa: (clienteId, staff, sorpresaId) => ejecutar('entregar_sorpresa', 'entregar_sorpresa', clienteId, staff, {}, {
    p_sorpresa_id: sorpresaId,
  }),
};
