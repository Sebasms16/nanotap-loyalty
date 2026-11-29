// Tarjetas NFC con enlace redirigible.
//  - redirigir: GET /t/:codigo (público), lo que lee el teléfono al tocar la tarjeta.
//  - router (/api/nfc): administración, solo el operador (crear, cambiar destino, apagar, contraseñas).
const path = require('node:path');
const express = require('express');
const supabase = require('../db/supabaseClient');
const nfc = require('../services/tarjetasNfc.service');
const promos = require('../services/promos.service');
const v = require('../utils/validacion');
const log = require('../utils/logger');
const { HttpError, errorDb } = require('../utils/errores');
const { requiereOperador } = require('../middlewares/auth.middleware');

const INACTIVA = path.join(__dirname, '..', 'public', 'tarjeta-inactiva.html');
const CAMPOS = 'id, codigo, nombre, destino_tipo, destino, destino_extra, activa, contrasena, notas, creado_en, actualizado_en';

// --- Toque de la tarjeta ------------------------------------------------------------
async function redirigir(req, res) {
  res.set('Cache-Control', 'no-store'); // si cambia el destino, el próximo toque ya va al nuevo
  const codigo = String(req.params.codigo || '').toLowerCase();
  if (!nfc.codigoValido(codigo)) return res.status(404).sendFile(INACTIVA);
  const { data: t, error } = await supabase.from('tarjetas_nfc')
    .select('id, negocio_id, destino_tipo, destino, destino_extra, activa, negocio:negocios(slug, activo)')
    .eq('codigo', codigo).maybeSingle();
  if (error) throw errorDb(error, 'buscar tarjeta NFC');
  const url = t && t.activa && t.negocio?.activo ? nfc.destinoUrl(t, t.negocio) : null;
  if (!url) return res.status(404).sendFile(INACTIVA);
  // Se cuenta sin hacer esperar al cliente; si falla, solo se anota.
  supabase.from('tarjetas_nfc_toques').insert({ tarjeta_id: t.id, negocio_id: t.negocio_id, destino_tipo: t.destino_tipo })
    .then(({ error: e }) => { if (e) log.error('no se pudo contar el toque NFC', { negocio_id: t.negocio_id, operacion: 'toque_nfc', error: e }); });
  res.redirect(302, url);
}

// --- Administración (operador) --------------------------------------------------------
const router = express.Router();
router.use(requiereOperador);

async function negocio(req) {
  if (!v.esUuid(req.params.id)) throw new HttpError(404, 'Negocio no encontrado.');
  const { data, error } = await supabase.from('negocios').select('id, slug, nombre, promos_activas').eq('id', req.params.id).maybeSingle();
  if (error) throw errorDb(error, 'leer negocio');
  if (!data) throw new HttpError(404, 'Negocio no encontrado.');
  return data;
}

async function tarjetaDe(req, negocioId) {
  if (!v.esUuid(req.params.tarjeta)) throw new HttpError(404, 'Tarjeta no encontrada.');
  const { data, error } = await supabase.from('tarjetas_nfc').select(CAMPOS).eq('id', req.params.tarjeta).eq('negocio_id', negocioId).maybeSingle();
  if (error) throw errorDb(error, 'leer tarjeta NFC');
  if (!data) throw new HttpError(404, 'Tarjeta no encontrada.');
  return data;
}

// Con destino "promociones", el vendedor (si se eligió) tiene que ser de este negocio.
async function revisarVendedor(negocioId, destino) {
  if (destino.destino_extra === null || destino.destino_extra === undefined) return;
  const { data, error } = await supabase.from('vendedores').select('id').eq('negocio_id', negocioId).eq('codigo', destino.destino_extra).maybeSingle();
  if (error) throw errorDb(error, 'leer vendedor');
  if (!data) throw new HttpError(400, 'Ese vendedor no es de este negocio.');
}

const conEnlace = (t) => ({ ...t, enlace: nfc.enlace(t.codigo) });

router.get('/:id', async (req, res) => {
  const n = await negocio(req);
  const dias = { '7d': 7, '30d': 30, '90d': 90 }[req.query.periodo] || 30;
  const desde = promos.rango(`${dias}d`).desde;
  const [{ data: tarjetas, error }, { data: vendedores, error: e2 }, { data: resumen, error: e3 }] = await Promise.all([
    supabase.from('tarjetas_nfc').select(CAMPOS).eq('negocio_id', n.id).order('creado_en'),
    supabase.from('vendedores').select('nombre, codigo, activo').eq('negocio_id', n.id).order('orden'),
    supabase.rpc('resumen_tarjetas_nfc', { p_negocio_id: n.id, p_desde: desde.toISOString() }),
  ]);
  if (error || e2 || e3) throw errorDb(error || e2 || e3, 'leer tarjetas NFC');
  const porTarjeta = new Map(resumen.por_tarjeta.map((x) => [x.tarjeta_id, x]));
  res.json({
    negocio: { slug: n.slug, nombre: n.nombre, promos_activas: n.promos_activas },
    tipos: nfc.TIPOS,
    dias,
    resumen: { toques: resumen.toques, por_dia: resumen.por_dia, por_destino: resumen.por_destino },
    vendedores,
    tarjetas: tarjetas.map((t) => {
      const r = porTarjeta.get(t.id);
      return { ...conEnlace(t), toques_periodo: r?.periodo || 0, toques_total: r?.total || 0, ultimo_toque: r?.ultimo || null };
    }),
  });
});

// Crea una tarjeta o un lote (cantidad > 1: "Nombre 1", "Nombre 2"…), con la misma contraseña.
router.post('/:id/tarjetas', async (req, res) => {
  const n = await negocio(req);
  const datos = nfc.datosTarjeta(req.body);
  const destino = nfc.validarDestino(datos);
  await revisarVendedor(n.id, destino);
  const cantidad = req.body.cantidad === undefined ? 1 : v.entero(req.body.cantidad, 'cantidad', { min: 1, max: nfc.MAX_POR_LOTE });
  const contrasena = v.texto(req.body.contrasena, 'contraseña', { max: 32 }) || nfc.nuevaContrasena();
  const filas = Array.from({ length: cantidad }, (_, i) => ({
    negocio_id: n.id, nombre: cantidad > 1 ? `${datos.nombre} ${i + 1}`.slice(0, 60) : datos.nombre,
    destino_tipo: datos.destino_tipo, ...destino, contrasena, notas: datos.notas || null, codigo: nfc.nuevoCodigo(),
  }));
  for (let intento = 0; intento < 3; intento++) {
    const { data, error } = await supabase.from('tarjetas_nfc').insert(filas).select(CAMPOS);
    if (!error) {
      log.info('tarjetas NFC creadas', { negocio_id: n.id, operacion: 'crear_nfc', cantidad });
      return res.status(201).json({ tarjetas: data.map(conEnlace) });
    }
    if (error.code !== '23505') throw errorDb(error, 'crear tarjetas NFC');
    for (const f of filas) f.codigo = nfc.nuevoCodigo(); // chocó un código: se intenta con otros
  }
  throw new Error('no se pudieron generar códigos únicos para las tarjetas');
});

router.patch('/:id/tarjetas/:tarjeta', async (req, res) => {
  const n = await negocio(req);
  const actual = await tarjetaDe(req, n.id);
  const cambios = nfc.datosTarjeta(req.body, { parcial: true });
  if (!Object.keys(cambios).length) throw new HttpError(400, 'No hay cambios para guardar.');
  const tocaDestino = ['destino_tipo', 'destino', 'destino_extra'].some((k) => k in cambios);
  if (tocaDestino) {
    const destino = nfc.validarDestino({ ...actual, ...cambios });
    await revisarVendedor(n.id, destino);
    Object.assign(cambios, destino);
  }
  const { data, error } = await supabase.from('tarjetas_nfc').update({ ...cambios, actualizado_en: new Date().toISOString() })
    .eq('id', actual.id).select(CAMPOS).single();
  if (error) throw errorDb(error, 'editar tarjeta NFC');
  log.info('tarjeta NFC editada', { negocio_id: n.id, operacion: 'editar_nfc', tarjeta_id: actual.id, campos: Object.keys(cambios) });
  res.json({ tarjeta: conEnlace(data) });
});

// Contraseña nueva (por ejemplo, si la anterior se compartió).
router.post('/:id/tarjetas/:tarjeta/contrasena', async (req, res) => {
  const n = await negocio(req);
  const actual = await tarjetaDe(req, n.id);
  const { data, error } = await supabase.from('tarjetas_nfc').update({ contrasena: nfc.nuevaContrasena(), actualizado_en: new Date().toISOString() })
    .eq('id', actual.id).select(CAMPOS).single();
  if (error) throw errorDb(error, 'cambiar contraseña de tarjeta NFC');
  res.json({ tarjeta: conEnlace(data) });
});

router.delete('/:id/tarjetas/:tarjeta', async (req, res) => {
  const n = await negocio(req);
  const actual = await tarjetaDe(req, n.id);
  const { error } = await supabase.from('tarjetas_nfc').delete().eq('id', actual.id);
  if (error) throw errorDb(error, 'borrar tarjeta NFC');
  log.info('tarjeta NFC borrada', { negocio_id: n.id, operacion: 'borrar_nfc', tarjeta_id: actual.id });
  res.json({ ok: true });
});

module.exports = { router, redirigir };
