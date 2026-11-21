// Ruta de emprendedores (tipo_programa 'ruta'): para eventos donde un organizador (ej. una
// cabaña) reúne varios emprendimientos. Hay una sola tarjeta, la del organizador, con una
// estampa por emprendimiento (parada):
//  - negocios.ruta_paradas: [{id, nombre, logo_url}], hasta MAX_PARADAS. El logo es la estampa.
//  - Cada parada tiene su usuario de staff (staff.parada_id), que solo puede poner SU estampa
//    (lo revisa sumar_parada en la base de datos).
//  - clientes.ruta_visitas: ids de las paradas, en el orden en que la persona las visitó. La
//    tarjeta llena las casillas en ese orden: quien empezó en Pulseras X la tiene de primera.
//  - El premio es uno solo por persona y se retira con el organizador.
const crypto = require('node:crypto');

const MAX_PARADAS = 12;

const esRuta = (negocio) => negocio?.tipo_programa === 'ruta';

const paradas = (negocio) => (Array.isArray(negocio?.ruta_paradas) ? negocio.ruta_paradas : [])
  .filter((p) => p && typeof p.id === 'string');

// Id corto (8 caracteres hexadecimales): va en la URL de la franja de Google, uno por visita.
const nuevoId = () => crypto.randomBytes(4).toString('hex');
const ID_VALIDO = /^[0-9a-f]{8}$/;

// Casillas de la tarjeta: una por parada (al menos una, para no dibujar una franja vacía).
const total = (negocio) => Math.max(1, paradas(negocio).length);

// Estampas para el premio: sellos_para_premio, pero nunca más que las paradas.
const meta = (negocio) => Math.min(negocio?.sellos_para_premio || total(negocio), total(negocio));

// Ids visitados, en orden, solo de paradas que todavía existen (y sin repetir).
function visitas(negocio, cliente) {
  const ids = new Set(paradas(negocio).map((p) => p.id));
  const lista = Array.isArray(cliente?.ruta_visitas) ? cliente.ruta_visitas : [];
  return [...new Set(lista)].filter((id) => ids.has(id));
}

const porId = (negocio, id) => paradas(negocio).find((p) => p.id === id) || null;
const visitadas = (negocio, cliente) => visitas(negocio, cliente).map((id) => porId(negocio, id));
function faltantes(negocio, cliente) {
  const hechas = new Set(visitas(negocio, cliente));
  return paradas(negocio).filter((p) => !hechas.has(p.id));
}

// Estado de la ruta de un cliente, para el staff, la consulta y las tarjetas.
// staff: el usuario que lo está viendo (su parada y si ya la visitó).
function estado(negocio, cliente, staff = null) {
  const hechas = visitadas(negocio, cliente);
  const m = meta(negocio);
  const mia = staff?.parada_id ? porId(negocio, staff.parada_id) : null;
  const canjeado = (cliente?.premios_canjeados || 0) > 0;
  const completa = hechas.length >= m;
  return {
    total: total(negocio),
    meta: m,
    visitadas: hechas.map(({ id, nombre, logo_url }) => ({ id, nombre, logo_url: logo_url || null })),
    faltan: faltantes(negocio, cliente).map(({ id, nombre, logo_url }) => ({ id, nombre, logo_url: logo_url || null })),
    completa,
    canjeado,
    premio_disponible: completa && !canjeado,
    mi_parada: mia ? { id: mia.id, nombre: mia.nombre, logo_url: mia.logo_url || null } : null,
    ya_visitada: Boolean(mia && hechas.some((p) => p.id === mia.id)),
  };
}

// Ids visitados para la URL de la franja de Google ("a1b2c3d4.e5f6a7b8").
const paraUrl = (negocio, cliente) => visitas(negocio, cliente).join('.');
function desdeUrl(negocio, texto) {
  const lista = String(texto || '').split('.').filter((id) => ID_VALIDO.test(id));
  return visitas(negocio, { ruta_visitas: lista });
}

// Lista de nombres para el reverso de la tarjeta ("1. Pulseras X\n2. Verduras Fit").
const listaNumerada = (lista) => lista.map((p, i) => `${i + 1}. ${p.nombre}`).join('\n');

// Paradas para guardar: [{id, nombre, logo_url}]. Las nuevas reciben id; las que ya tenían lo
// conservan (de él dependen las visitas y los usuarios del puesto).
function paraGuardar(lista) {
  if (!Array.isArray(lista)) throw new Error('Los emprendimientos de la ruta no tienen el formato esperado.');
  if (lista.length > MAX_PARADAS) throw new Error(`La ruta admite hasta ${MAX_PARADAS} emprendimientos.`);
  const ids = new Set();
  const nombres = new Set();
  return lista.map((p, i) => {
    const nombre = String(p?.nombre ?? '').trim().replace(/\s+/g, ' ');
    if (!nombre) throw new Error(`Escriba el nombre del emprendimiento ${i + 1}.`);
    if (nombre.length > 40) throw new Error(`El nombre "${nombre.slice(0, 40)}…" es muy largo (máximo 40 caracteres).`);
    if (nombres.has(nombre.toLowerCase())) throw new Error(`"${nombre}" está repetido en la ruta.`);
    nombres.add(nombre.toLowerCase());
    let id = typeof p?.id === 'string' && ID_VALIDO.test(p.id) ? p.id : nuevoId();
    while (ids.has(id)) id = nuevoId();
    ids.add(id);
    const logo = typeof p?.logo_url === 'string' && /^https:\/\//.test(p.logo_url) ? p.logo_url : null;
    return { id, nombre, logo_url: logo };
  });
}

module.exports = {
  MAX_PARADAS, esRuta, paradas, total, meta, visitas, porId, visitadas, faltantes, estado,
  paraUrl, desdeUrl, listaNumerada, paraGuardar, nuevoId, ID_VALIDO,
};
