// Tarjetas NFC con enlace redirigible: la tarjeta física lleva grabado /t/{codigo} y el
// destino (reseñas de Google, Instagram, promociones, tarjeta de lealtad, WhatsApp u otra
// página) se cambia desde el panel sin tocarla. Cada toque se cuenta.
// La contraseña es la que se le pone a la tarjeta con una app (NFC Tools) para que nadie la
// reescriba: el navegador no puede ponerla; aquí se genera y se guarda para no perderla.
const crypto = require('node:crypto');
const env = require('../config/env');
const promos = require('./promos.service');
const v = require('../utils/validacion');
const { HttpError } = require('../utils/errores');

// Sin letras ni números que se confunden al leerlos (0/o, 1/l/i).
const ALFABETO = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODIGO_RE = /^[a-hj-km-np-z2-9]{6}$/;
const MAX_POR_LOTE = 50;
const TIPOS = {
  resenas: 'Reseñas de Google',
  instagram: 'Instagram',
  promos: 'Página de promociones',
  lealtad: 'Tarjeta de lealtad (inscripción)',
  whatsapp: 'WhatsApp',
  url: 'Otra página',
};

function aleatorio(largo, alfabeto) {
  const bytes = crypto.randomBytes(largo);
  return Array.from(bytes, (b) => alfabeto[b % alfabeto.length]).join('');
}
const nuevoCodigo = () => aleatorio(6, ALFABETO);
// 8 caracteres en mayúscula, fáciles de dictar: lo que se escribe en NFC Tools.
const nuevaContrasena = () => aleatorio(8, ALFABETO.toUpperCase().replace(/[^A-Z2-9]/g, ''));
const codigoValido = (c) => typeof c === 'string' && CODIGO_RE.test(c);
const enlace = (codigo) => `${env.baseUrl}/t/${codigo}`;

// "@negocio", "instagram.com/negocio/" o "negocio" → "negocio".
function usuarioInstagram(valor) {
  const t = v.texto(valor, 'usuario de Instagram', { requerido: true, max: 200 });
  const m = /^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([^/?#]+)/i.exec(t);
  const usuario = (m ? m[1] : t).replace(/^@/, '');
  if (!/^[A-Za-z0-9._]{1,30}$/.test(usuario)) throw new HttpError(400, 'Escriba el usuario de Instagram (ej. @minegocio).');
  return usuario;
}

// Revisa y normaliza el destino de una tarjeta ya armada (tipo + destino + extra).
function validarDestino(t) {
  const tipo = t.destino_tipo;
  if (!TIPOS[tipo]) throw new HttpError(400, 'Elija a dónde lleva la tarjeta.');
  if (tipo === 'resenas' || tipo === 'url') {
    const url = v.urlHttps(t.destino, tipo === 'resenas' ? 'enlace de reseñas de Google' : 'enlace');
    if (!url) throw new HttpError(400, tipo === 'resenas' ? 'Pegue el enlace para dejar reseñas en Google (empieza con https://).' : 'Pegue el enlace (https://…).');
    return { destino: url, destino_extra: null };
  }
  if (tipo === 'instagram') return { destino: usuarioInstagram(t.destino), destino_extra: null };
  if (tipo === 'whatsapp') {
    return { destino: v.telefono(t.destino), destino_extra: v.texto(t.destino_extra, 'mensaje de WhatsApp', { max: 300 }) };
  }
  if (tipo === 'promos') {
    const vendedor = t.destino_extra ? String(t.destino_extra) : null;
    if (vendedor && !promos.codigoValido(vendedor)) throw new HttpError(400, 'Ese vendedor no es válido.');
    return { destino: null, destino_extra: vendedor };
  }
  return { destino: null, destino_extra: null }; // lealtad
}

// Campos que vinieron en la petición (parcial = edición). El destino se valida con validarDestino.
function datosTarjeta(cuerpo, { parcial = false } = {}) {
  const d = {};
  const vino = (k) => k in cuerpo;
  if (!parcial || vino('nombre')) d.nombre = v.texto(cuerpo.nombre, 'nombre', { requerido: true, max: 60 });
  if (!parcial || vino('destino_tipo')) d.destino_tipo = cuerpo.destino_tipo;
  if (!parcial || vino('destino')) d.destino = cuerpo.destino ?? null;
  if (!parcial || vino('destino_extra')) d.destino_extra = cuerpo.destino_extra ?? null;
  if (vino('activa')) {
    if (typeof cuerpo.activa !== 'boolean') throw new HttpError(400, '"activa" debe ser sí o no.');
    d.activa = cuerpo.activa;
  }
  if (vino('notas')) d.notas = v.texto(cuerpo.notas, 'notas', { max: 200 });
  if (vino('contrasena')) d.contrasena = v.texto(cuerpo.contrasena, 'contraseña', { max: 32 });
  return d;
}

// A dónde manda un toque.
function destinoUrl(t, negocio) {
  switch (t.destino_tipo) {
    case 'resenas':
    case 'url':
      return t.destino;
    case 'instagram':
      return `https://www.instagram.com/${encodeURIComponent(t.destino)}/`;
    case 'whatsapp':
      return `https://wa.me/${promos.numeroWhatsapp(t.destino)}${t.destino_extra ? `?text=${encodeURIComponent(t.destino_extra)}` : ''}`;
    case 'promos':
      return `${env.baseUrl}/${negocio.slug}/promos?o=nfc${t.destino_extra ? `&v=${t.destino_extra}` : ''}`;
    case 'lealtad':
      return `${env.baseUrl}/${negocio.slug}/inscripcion`;
    default:
      return null;
  }
}

module.exports = {
  TIPOS, MAX_POR_LOTE, nuevoCodigo, nuevaContrasena, codigoValido, enlace, usuarioInstagram, validarDestino, datosTarjeta, destinoUrl,
};
