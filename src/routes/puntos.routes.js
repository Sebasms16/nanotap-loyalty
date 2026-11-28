// /api/puntos — herramientas de puntos para empresas: importar compras (del sistema de
// facturación) y clientes desde un archivo CSV, y la bitácora de importaciones.
// Las usan el operador y el administrador del negocio.
const express = require('express');
const supabase = require('../db/supabaseClient');
const importar = require('../services/importar.service');
const sellos = require('../services/sellos.service');
const v = require('../utils/validacion');
const { HttpError, errorDb } = require('../utils/errores');
const { requiereStaffUOperador } = require('../middlewares/auth.middleware');

const router = express.Router();
const TIPOS = ['compras', 'clientes'];

async function acceso(req, res, next) {
  if (!v.esUuid(req.params.id)) return next(new HttpError(404, 'Negocio no encontrado.'));
  if (req.staff) {
    if (req.staff.negocio_id !== req.params.id) return next(new HttpError(403, 'No tiene acceso a este negocio.'));
    if (req.staff.rol !== 'administrador') return next(new HttpError(403, 'Solo el administrador del negocio puede importar archivos.'));
  }
  const { data, error } = await supabase.from('negocios')
    .select('id, slug, nombre, activo, tipo_programa, colones_por_punto, cashback_porcentaje').eq('id', req.params.id).maybeSingle();
  if (error) return next(errorDb(error, 'leer negocio'));
  if (!data) return next(new HttpError(404, 'Negocio no encontrado.'));
  req.negocio = data;
  next();
}
const admin = [requiereStaffUOperador, acceso];
const crudo = express.raw({ type: () => true, limit: '3mb' });

// Excel en Windows guarda el CSV en "ANSI" (Windows-1252); si no es UTF-8 válido, se lee así.
function textoDelArchivo(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new HttpError(400, 'El archivo está vacío.');
  if (buffer.subarray(0, 2).toString('latin1') === 'PK') {
    throw new HttpError(415, 'Ese es un archivo de Excel (.xlsx). En Excel use «Guardar como» → «CSV (delimitado por comas)» y súbalo de nuevo.');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer);
  }
}

const nombreArchivo = (q) => v.texto(typeof q === 'string' ? q : '', 'archivo', { max: 120 }) || 'archivo.csv';

// ?probar=1: solo revisa y devuelve qué pasaría. Sin probar: aplica.
router.post('/:id/importar/:tipo', admin, crudo, async (req, res) => {
  const tipo = req.params.tipo;
  if (!TIPOS.includes(tipo)) throw new HttpError(404, 'Tipo de importación desconocido.');
  const texto = textoDelArchivo(req.body);
  const revision = tipo === 'compras' ? await importar.revisarCompras(req.negocio, texto) : importar.revisarClientes(req.negocio, texto);

  if (req.query.probar === '1') {
    return res.json({
      tipo, filas: revision.filas, validas: revision.listas.length, con_error: revision.errores.length,
      errores: revision.errores.slice(0, 200), columnas: revision.columnas,
      ...(tipo === 'compras' ? {
        monto_total: revision.listas.reduce((s, f) => s + f.monto, 0),
        puntos_total: revision.listas.reduce((s, f) => s + f.puntos, 0),
        muestra: revision.listas.slice(0, 15).map(({ fila, cliente, monto, factura, puntos }) => ({ fila, cliente, monto, factura, puntos })),
      } : {
        muestra: revision.listas.slice(0, 15).map(({ fila, nombre, nombre_comercial: nc, telefono, identificacion }) => ({ fila, nombre, nombre_comercial: nc, telefono, identificacion })),
      }),
    });
  }
  if (!revision.listas.length) throw new HttpError(400, 'Ninguna fila se puede aplicar. Revise los errores e intente de nuevo.');
  const opciones = { archivo: nombreArchivo(req.query.archivo), hechoPor: req.staff ? req.staff.usuario : 'Nanotap' };
  const r = tipo === 'compras'
    ? await importar.aplicarCompras(req.negocio, revision, { ...opciones, traducir: sellos.mensajeDeError })
    : await importar.aplicarClientes(req.negocio, revision, opciones);
  res.json({ tipo, ...r });
});

router.get('/:id/importaciones', admin, async (req, res) => {
  const { data, error } = await supabase.from('importaciones')
    .select('id, tipo, archivo, filas, aplicadas, con_error, puntos, detalle, hecho_por, creado_en')
    .eq('negocio_id', req.negocio.id).order('creado_en', { ascending: false }).limit(30);
  if (error) throw errorDb(error, 'leer importaciones');
  res.json({ importaciones: data.map((i) => ({ ...i, detalle: i.detalle.slice(0, 50) })) });
});

router.get('/:id/plantilla/:tipo', admin, (req, res) => {
  if (!TIPOS.includes(req.params.tipo)) throw new HttpError(404, 'Plantilla desconocida.');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="plantilla-${req.params.tipo}.csv"`);
  res.send(`﻿${importar.PLANTILLAS[req.params.tipo]}`);
});

module.exports = router;
