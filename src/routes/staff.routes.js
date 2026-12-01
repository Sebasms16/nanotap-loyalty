// /api/staff — login del staff (RF-04) y administración de usuarios (operador).
const express = require('express');
const bcrypt = require('bcryptjs');
const supabase = require('../db/supabaseClient');
const log = require('../utils/logger');
const v = require('../utils/validacion');
const { HttpError, errorDb } = require('../utils/errores');
const { firmarStaff, requiereStaff, requiereAdministrador, requiereOperador } = require('../middlewares/auth.middleware');
const analisis = require('../services/analisis.service');
const notificaciones = require('../services/notificaciones.service');
const ruta = require('../services/ruta.service');
const { limiteLogin } = require('../middlewares/limites.middleware');

const router = express.Router();

// Hash ficticio para que un usuario inexistente tarde lo mismo que uno real.
const HASH_FICTICIO = bcrypt.hashSync('nanotap-sin-usuario', 12);

router.post('/login', limiteLogin, async (req, res) => {
  const slug = String(req.body.negocio || '').trim().toLowerCase();
  const usuario = String(req.body.usuario || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const errorCredenciales = new HttpError(401, 'Usuario o contraseña incorrectos.');
  if (!slug || !usuario || !password) throw errorCredenciales;

  const { data: negocio, error } = await supabase
    .from('negocios').select('id, slug, nombre, activo').eq('slug', slug).maybeSingle();
  if (error) throw errorDb(error, 'login: buscar negocio');
  // El código del negocio es público (va en el enlace de inscripción), así que se
  // puede decir que no existe; usuario y contraseña siguen con el mensaje genérico.
  if (!negocio) {
    log.warn('login de staff fallido: negocio inexistente', { operacion: 'login_staff', slug, usuario });
    throw new HttpError(401, `No existe un negocio con el código "${slug.slice(0, 60)}". Revise el enlace de staff de su negocio.`);
  }

  const r = await supabase
    .from('staff').select('id, negocio_id, usuario, nombre, activo, rol, password_hash')
    .eq('negocio_id', negocio.id).eq('usuario', usuario).maybeSingle();
  if (r.error) throw errorDb(r.error, 'login: buscar staff');
  const staff = r.data;

  const valida = await bcrypt.compare(password, staff?.password_hash || HASH_FICTICIO);
  if (!staff || !valida || !staff.activo) {
    log.warn('login de staff fallido', { operacion: 'login_staff', negocio_id: negocio.id, usuario });
    throw errorCredenciales;
  }
  if (!negocio.activo) throw new HttpError(403, 'El negocio está inactivo. Contacte a Nanotap.');

  log.info('login de staff', { operacion: 'login_staff', negocio_id: negocio.id, staff_id: staff.id });
  res.json({
    token: firmarStaff(staff),
    staff: { id: staff.id, usuario: staff.usuario, nombre: staff.nombre, rol: staff.rol },
    negocio: { slug: negocio.slug, nombre: negocio.nombre },
  });
});

// Datos de la sesión actual (el panel lo usa al cargar).
router.get('/yo', requiereStaff, async (req, res) => {
  const { data: negocio, error } = await supabase
    .from('negocios')
    .select('slug, nombre, logo_url, color_primario, color_secundario, sellos_para_premio, descripcion_premio, '
      + 'tipo_programa, colones_por_punto, puntos_factura_obligatoria, puntos_tope_compra, cashback_porcentaje, cashback_minimo, '
      + 'notificaciones_activas, ruta_paradas, promos_activas, clientes_empresa, pide_codigo_cliente')
    .eq('id', req.staff.negocio_id).single();
  if (error) throw errorDb(error, 'leer negocio del staff');
  // Ruta: el puesto de este usuario (null = organizador: entrega el premio).
  const parada = ruta.esRuta(negocio) && req.staff.parada_id ? ruta.porId(negocio, req.staff.parada_id) : null;
  const { ruta_paradas: paradas, ...resto } = negocio;
  res.json({
    staff: { id: req.staff.id, usuario: req.staff.usuario, nombre: req.staff.nombre, rol: req.staff.rol, parada },
    negocio: { ...resto, id: req.staff.negocio_id, total_paradas: ruta.esRuta(negocio) ? ruta.paradas(negocio).length : 0 },
  });
});

// ---------------------------------------------------------------------------
// Mensajes a los clientes (notificaciones masivas): solo el administrador, y solo si el
// operador los activó para el negocio. Hasta notificaciones.POR_MES al mes.
// ---------------------------------------------------------------------------
async function negocioConMensajes(req) {
  const { data, error } = await supabase.from('negocios')
    .select('id, nombre, logo_url, color_primario, color_secundario, notificaciones_activas, notificaciones_sin_limite, mensaje_actual')
    .eq('id', req.staff.negocio_id).single();
  if (error) throw errorDb(error, 'leer negocio para mensajes');
  return data;
}

router.get('/notificaciones', requiereAdministrador, async (req, res) => {
  const negocio = await negocioConMensajes(req);
  res.json({
    activas: negocio.notificaciones_activas,
    negocio: { nombre: negocio.nombre, logo_url: negocio.logo_url, color_primario: negocio.color_primario },
    ...(negocio.notificaciones_activas
      ? await notificaciones.resumen(negocio.id, new Date(), { sinLimite: negocio.notificaciones_sin_limite })
      : { lista: [], usadas_mes: 0, por_mes: notificaciones.POR_MES, tarjetas: 0 }),
  });
});

router.post('/notificaciones', requiereAdministrador, async (req, res) => {
  const negocio = await negocioConMensajes(req);
  const datos = notificaciones.validar(req.body, negocio);
  const id = await notificaciones.crear(negocio, req.staff.id, datos);
  // "Enviar ya": no esperar al worker (corre cada minuto).
  if (datos.programada <= new Date()) setImmediate(() => notificaciones.procesarPendientes().catch(() => {}));
  res.status(201).json({ id, ...(await notificaciones.resumen(negocio.id)) });
});

router.delete('/notificaciones/:id', requiereAdministrador, async (req, res) => {
  if (!v.esUuid(req.params.id)) throw new HttpError(404, 'Mensaje no encontrado.');
  await notificaciones.cancelar(req.staff.negocio_id, req.params.id);
  res.json(await notificaciones.resumen(req.staff.negocio_id));
});

// Ruta de emprendedores: resumen para el organizador (visitas de cada puesto, cuántos la
// completaron y cuántos premios se entregaron).
router.get('/ruta', requiereAdministrador, async (req, res) => {
  const { data: negocio, error } = await supabase.from('negocios')
    .select('id, tipo_programa, ruta_paradas, sellos_para_premio').eq('id', req.staff.negocio_id).single();
  if (error) throw errorDb(error, 'leer negocio para la ruta');
  if (!ruta.esRuta(negocio)) throw new HttpError(404, 'Este negocio no es una ruta de emprendedores.');
  const { data: r, error: e2 } = await supabase.rpc('resumen_ruta', { p_negocio_id: negocio.id });
  if (e2) throw errorDb(e2, 'resumen de la ruta');
  res.json({
    inscritos: r.inscritos, completaron: r.completaron, premios_entregados: r.premios_entregados,
    meta: ruta.meta(negocio), total: ruta.total(negocio),
    paradas: ruta.paradas(negocio).map((p) => ({
      id: p.id, nombre: p.nombre, logo_url: p.logo_url || null,
      visitas: r.visitas?.[p.id] || 0, primeras: r.primeras?.[p.id] || 0,
    })).sort((a, b) => b.visitas - a.visitas),
  });
});

// Análisis del negocio: solo el administrador (el dueño). ?periodo=7d|30d|90d|12m
router.get('/analisis', requiereAdministrador, async (req, res) => {
  const { data: negocio, error } = await supabase.from('negocios').select('*').eq('id', req.staff.negocio_id).single();
  if (error) throw errorDb(error, 'leer negocio para análisis');
  res.json(await analisis.delNegocio(negocio, req.query.periodo));
});

// Operador: activar/desactivar, cambiar nombre, rol o restablecer contraseña.
router.patch('/:id', requiereOperador, async (req, res) => {
  if (!v.esUuid(req.params.id)) throw new HttpError(404, 'Usuario no encontrado.');
  const cambios = {};
  if (req.body.activo !== undefined) cambios.activo = Boolean(req.body.activo);
  if (req.body.nombre !== undefined) cambios.nombre = v.texto(req.body.nombre, 'nombre');
  if (req.body.rol !== undefined) cambios.rol = v.rolStaff(req.body.rol);
  if (req.body.password !== undefined) {
    if (String(req.body.password).length < 8) throw new HttpError(400, 'La contraseña debe tener al menos 8 caracteres.');
    cambios.password_hash = await bcrypt.hash(String(req.body.password), 12);
  }
  // Ruta de emprendedores: cambiar el puesto del usuario (null = sin puesto: organizador).
  if (req.body.parada_id !== undefined) {
    if (req.body.parada_id === null || req.body.parada_id === '') {
      cambios.parada_id = null;
    } else {
      const { data: s, error: e } = await supabase.from('staff')
        .select('negocio:negocios(tipo_programa, ruta_paradas)').eq('id', req.params.id).maybeSingle();
      if (e) throw errorDb(e, 'leer staff');
      if (!s) throw new HttpError(404, 'Usuario no encontrado.');
      if (!ruta.paradas(s.negocio).some((p) => p.id === req.body.parada_id)) {
        throw new HttpError(400, 'Ese emprendimiento no está en la ruta.');
      }
      cambios.parada_id = req.body.parada_id;
    }
  }
  if (!Object.keys(cambios).length) throw new HttpError(400, 'No hay cambios para guardar.');
  const { data, error } = await supabase
    .from('staff').update(cambios).eq('id', req.params.id)
    .select('id, negocio_id, usuario, nombre, activo, rol, parada_id, creado_en').maybeSingle();
  if (error) throw errorDb(error, 'editar staff');
  if (!data) throw new HttpError(404, 'Usuario no encontrado.');
  log.info('staff editado', {
    operacion: 'editar_staff', staff_id: data.id, negocio_id: data.negocio_id,
    campos: Object.keys(cambios).map((k) => (k === 'password_hash' ? 'password' : k)),
  });
  res.json({ staff: data });
});

module.exports = router;
