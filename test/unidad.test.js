require('./helpers/entorno').configurar();

const { test } = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const jwt = require('jsonwebtoken');
const env = require('../src/config/env');
const v = require('../src/utils/validacion');
const { aCsv } = require('../src/utils/csv');
const { generarCodigo } = require('../src/services/qrcode.service');
const imagen = require('../src/services/imagen.service');
const googleWallet = require('../src/services/googleWallet.service');
const appleWallet = require('../src/services/appleWallet.service');

const negocio = {
  id: '11111111-1111-4111-8111-111111111111',
  nombre: 'PodoSport',
  slug: 'podosport',
  logo_url: null,
  color_primario: '#123456',
  color_secundario: '#ffffff',
  sellos_para_premio: 8,
  descripcion_premio: 'Café gratis',
  activo: true,
};
const cliente = {
  id: '22222222-2222-4222-8222-222222222222',
  negocio_id: negocio.id,
  nombre: 'Ana',
  primer_apellido: 'Mora',
  codigo_qr: 'POD-2026-D5471AC9',
  sellos_actuales: 8,
  premios_canjeados: 1,
};

test('teléfonos de Costa Rica se normalizan', () => {
  assert.equal(v.normalizarTelefono('+506 8888-7777'), '88887777');
  assert.equal(v.normalizarTelefono('8888 7777'), '88887777');
  assert.equal(v.telefono('(506) 2222-3333'), '22223333');
  assert.throws(() => v.telefono('123'), /teléfono válido/);
});

test('validaciones de slug, color, correo y fecha', () => {
  assert.equal(v.slug('PodoSport'), 'podosport');
  assert.throws(() => v.slug('api'));
  assert.throws(() => v.slug('con espacio'));
  assert.equal(v.color('#AABBCC', 'c'), '#aabbcc');
  assert.throws(() => v.color('rojo', 'c'));
  assert.equal(v.correo(' Ana@Example.com '), 'ana@example.com');
  assert.throws(() => v.correo('ana@'));
  assert.equal(v.fecha('1990-05-20', 'f'), '1990-05-20');
  assert.throws(() => v.fecha('2999-01-01', 'f'));
  assert.throws(() => v.urlHttps('http://inseguro.com/logo.png', 'logo'));
});

test('código QR con prefijo del negocio, año y 8 hex', () => {
  const codigo = generarCodigo('podosport');
  assert.match(codigo, new RegExp(`^POD-${new Date().getFullYear()}-[0-9A-F]{8}$`));
  assert.match(generarCodigo('9-9'), /^NAN-/);
});

test('CSV con BOM, escapes y protección contra fórmulas', () => {
  const csv = aCsv(
    [{ titulo: 'nombre', valor: (f) => f.n }, { titulo: 'nota', valor: (f) => f.x }],
    [{ n: 'Ana, "la jefa"', x: '=HYPERLINK("malo")' }]
  );
  assert.equal(csv.charCodeAt(0), 0xfeff);
  assert.equal(csv.slice(1), 'nombre,nota\r\n"Ana, ""la jefa""","\'=HYPERLINK(""malo"")"\r\n');
});

test('la tira de sellos es un PNG válido del tamaño pedido', () => {
  const png = imagen.tiraSellos({ total: 10, llenos: 3, fondo: '#1a1a2e', sello: '#ffffff', ancho: 750, alto: 246 });
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.readUInt32BE(16), 750);
  assert.equal(png.readUInt32BE(20), 246);
  // El IDAT se descomprime al tamaño exacto: (ancho*3 + 1 byte de filtro) * alto
  const largoIdat = png.readUInt32BE(33);
  const idat = png.subarray(41, 41 + largoIdat);
  assert.equal(zlib.inflateSync(idat).length, (750 * 3 + 1) * 246);
});

test('objeto de Google Wallet refleja sellos y premio disponible', () => {
  const objeto = googleWallet.construirObjeto(cliente, negocio);
  assert.equal(objeto.id, `${env.google.issuerId}.cliente-${cliente.id}`);
  assert.equal(objeto.classId, `${env.google.issuerId}.negocio-${negocio.id}`);
  assert.equal(objeto.barcode.value, cliente.codigo_qr);
  assert.equal(objeto.loyaltyPoints.label, 'Estampas');
  assert.equal(objeto.loyaltyPoints.balance.string, '8 / 8');
  assert.equal(objeto.secondaryLoyaltyPoints.balance.string, 'Café gratis');
  assert.equal(objeto.textModulesData[0].header, '¡Premio disponible!');
  const prefijo = `https://loyalty.test/img/negocios/${negocio.id}/estampas.png?llenos=8&v=`;
  assert.ok(objeto.heroImage.sourceUri.uri.startsWith(prefijo), objeto.heroImage.sourceUri.uri);

  const pocos = googleWallet.construirObjeto({ ...cliente, sellos_actuales: 3 }, negocio);
  assert.equal(pocos.textModulesData[0].body, '5 estampas para su premio: Café gratis.');
  // Cambiar la marca cambia la URL de la imagen, para que Google no reuse su caché.
  const otraMarca = googleWallet.construirObjeto(cliente, { ...negocio, color_fondo_sellos: '#ffffff' });
  assert.notEqual(otraMarca.heroImage.sourceUri.uri, objeto.heroImage.sourceUri.uri);

  const clase = googleWallet.construirClase(negocio);
  assert.match(clase.programLogo.sourceUri.uri, /\/img\/icono\.png\?fondo=123456&color=ffffff/);
});

test('link de Google Wallet es un JWT RS256 "savetowallet" verificable', () => {
  const url = googleWallet.linkGuardar('3388000000012345678.cliente-x');
  assert.match(url, /^https:\/\/pay\.google\.com\/gp\/v\/save\//);
  const token = url.split('/').pop();
  const publica = require('node:crypto').createPublicKey(env.google.serviceAccount.private_key);
  const payload = jwt.verify(token, publica, { algorithms: ['RS256'] });
  assert.equal(payload.aud, 'google');
  assert.equal(payload.typ, 'savetowallet');
  assert.deepEqual(payload.origins, ['https://loyalty.test']);
  assert.deepEqual(payload.payload.loyaltyObjects, [{ id: '3388000000012345678.cliente-x' }]);
});

test('el .pkpass de Apple se firma e incluye pass.json, imágenes y web service', async () => {
  const pass = { serial_number: 'serial-prueba', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const buffer = await appleWallet.generarPass({ cliente: { ...cliente, sellos_actuales: 5 }, negocio, pass });
  const archivos = leerZip(buffer);
  for (const f of ['pass.json', 'manifest.json', 'signature', 'icon.png', 'icon@2x.png', 'strip@2x.png']) {
    assert.ok(archivos[f], `el .pkpass no contiene ${f}`);
  }
  // La franja en la proporción en que el iPhone la muestra (375 × 144): así no la recorta.
  assert.deepEqual([archivos['strip@2x.png'].readUInt32BE(16), archivos['strip@2x.png'].readUInt32BE(20)], [750, 288]);
  assert.deepEqual([archivos['strip@3x.png'].readUInt32BE(16), archivos['strip@3x.png'].readUInt32BE(20)], [1125, 432]);

  const json = JSON.parse(archivos['pass.json'].toString('utf8'));
  assert.equal(json.serialNumber, 'serial-prueba');
  assert.equal(json.passTypeIdentifier, 'pass.cr.nanotap.prueba');
  assert.equal(json.teamIdentifier, 'ABCDE12345');
  assert.equal(json.webServiceURL, 'https://loyalty.test/api/wallet/apple');
  assert.equal(json.authenticationToken, 'a'.repeat(48));
  assert.equal(json.backgroundColor, 'rgb(18, 52, 86)');
  assert.equal(json.logoText, 'PodoSport');
  const sinNombre = leerZip(await appleWallet.generarPass({ cliente, negocio: { ...negocio, ocultar_nombre: true }, pass }));
  assert.equal(JSON.parse(sinNombre['pass.json'].toString('utf8')).logoText, undefined);
  assert.equal(json.storeCard.headerFields[0].value, '5/8');
  assert.equal(json.storeCard.secondaryFields[0].value, 'Café gratis');
  assert.equal(json.storeCard.secondaryFields[1].value, 3);
  assert.deepEqual(json.storeCard.backFields.slice(0, 2).map((c) => c.value), ['Ana Mora', 1]);
  const reglasReverso = json.storeCard.backFields.find((c) => c.key === 'reglas');
  assert.match(reglasReverso.value, /^• Recibe una estampa por cada compra en PodoSport/);
  assert.match(reglasReverso.value, /\n• El premio no se puede cambiar por dinero/);
  assert.equal(json.barcodes[0].message, cliente.codigo_qr);

  // El manifest debe tener el SHA-1 correcto de cada archivo (si no, el iPhone lo rechaza).
  const manifest = JSON.parse(archivos['manifest.json'].toString('utf8'));
  for (const [nombre, sha1] of Object.entries(manifest)) {
    assert.equal(require('node:crypto').createHash('sha1').update(archivos[nombre]).digest('hex'), sha1, nombre);
  }
});

// Lector mínimo de zip (passkit-generator guarda los archivos sin comprimir).
function leerZip(buffer) {
  const archivos = {};
  let i = 0;
  while (buffer.readUInt32LE(i) === 0x04034b50) {
    const metodo = buffer.readUInt16LE(i + 8);
    const tamano = buffer.readUInt32LE(i + 18);
    const largoNombre = buffer.readUInt16LE(i + 26);
    const largoExtra = buffer.readUInt16LE(i + 28);
    const nombre = buffer.subarray(i + 30, i + 30 + largoNombre).toString('utf8');
    const inicio = i + 30 + largoNombre + largoExtra;
    const datos = buffer.subarray(inicio, inicio + tamano);
    archivos[nombre] = metodo === 8 ? zlib.inflateRawSync(datos) : datos;
    i = inicio + tamano;
  }
  return archivos;
}

test('RNF-10: reporta días para el vencimiento de los certificados', () => {
  const estado = appleWallet.estadoCertificados();
  assert.equal(estado.length, 2);
  for (const c of estado) assert.ok(c.dias >= 18 && c.dias <= 20, `días inesperados: ${c.dias}`);
});

test('estampas con logo: obtenidas a color y pendientes en gris', async () => {
  const sharp = require('sharp');
  const { tiraConImagenes } = require('../src/services/estampas.service');
  const logo = await sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 220, g: 30, b: 30, alpha: 1 } } })
    .png().toBuffer();
  const png = await tiraConImagenes({ imagenes: [logo, logo, logo, logo], total: 4, llenos: 2, fondo: '#ffffff', ancho: 750, alto: 246 });
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 750);
  assert.equal(info.height, 246);

  // Una fila de 4 estampas centrada: se mide el centro de la 1.ª (obtenida) y la 4.ª (pendiente).
  const pixel = (x, y) => {
    const i = (y * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const { celda, centros } = imagen.distribuirEstampas(4, 750, 246);
  const x0 = Math.round(centros[0].x);
  const x3 = Math.round(centros[3].x);
  const [r1, g1, b1] = pixel(x0, 123);
  const [r4, g4, b4] = pixel(x3, 123);
  assert.ok(r1 > 180 && g1 < 80 && b1 < 80, `la obtenida debería ser roja: ${r1},${g1},${b1}`);
  assert.ok(Math.abs(r4 - g4) < 6 && Math.abs(g4 - b4) < 6, `la pendiente debería ser gris: ${r4},${g4},${b4}`);
  assert.ok(r4 > 150, 'la pendiente debería ser tenue (casi el fondo)');

  // Sin aro: entre dos estampas y en las esquinas solo se ve el fondo.
  const entreEstampas = pixel(Math.round(x0 + celda / 2), 123);
  assert.deepEqual(entreEstampas, [255, 255, 255]);
  assert.deepEqual(pixel(2, 2), [255, 255, 255]);
});

test('logo para Google: cuadrado con margen sobre el color de la tarjeta', async () => {
  const sharp = require('sharp');
  const { logoParaGoogle } = require('../src/services/estampas.service');
  const logo = await sharp({ create: { width: 400, height: 200, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } } })
    .png().toBuffer();
  const png = await logoParaGoogle(logo, '#123456');
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 660);
  assert.equal(info.height, 660);
  assert.deepEqual([...data.subarray(0, 3)], [0x12, 0x34, 0x56]); // esquina: color de la tarjeta
  const centro = (330 * 660 + 330) * info.channels;
  assert.deepEqual([...data.subarray(centro, centro + 3)], [0, 0, 255]); // centro: el logo
});

test('sin logo, la zona de estampas usa los círculos de color', async () => {
  const marca = require('../src/services/marca.service');
  const png = await marca.tiraDelNegocio({ ...negocio, logo_url: null, sello_url: null }, 3);
  assert.equal(png.readUInt32BE(16), 750);
});

test('logo alargado: se detecta sin su margen y se usa a lo ancho en Apple y Google', async () => {
  const sharp = require('sharp');
  const estampas = require('../src/services/estampas.service');
  // Logo de 2,5:1 dentro de un lienzo cuadrado transparente (como se suelen exportar).
  const logo = await sharp({ create: { width: 600, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: { create: { width: 500, height: 200, channels: 4, background: '#e53935' } }, left: 50, top: 200 }])
    .png().toBuffer();
  assert.ok(Math.abs(await estampas.proporcionLogo(logo) - 2.5) < 0.05);

  // Google: 1280 × 400, alineado a la izquierda (el logo queda de 1000 × 400).
  const ancho = await estampas.logoAnchoParaGoogle(logo);
  const { data, info } = await sharp(ancho).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height], [1280, 400]);
  const alfa = (x, y) => data[(y * info.width + x) * 4 + 3];
  assert.equal(alfa(10, 200), 255); // empieza a la izquierda
  assert.equal(alfa(1270, 200), 0); // a la derecha queda transparente

  const clase = googleWallet.construirClase({ ...negocio, logo_url: 'https://x/logo.png' }, { logoAncho: true });
  assert.match(clase.wideProgramLogo.sourceUri.uri, /\/img\/negocios\/.+\/logo-ancho\.png\?v=/);
  assert.equal(googleWallet.construirClase(negocio).wideProgramLogo, undefined);

  // Apple: sin el nombre al lado del logo (el Buffer hace de URL ya descargada).
  const pass = { serial_number: 's', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const zip = leerZip(await appleWallet.generarPass({ cliente, negocio: { ...negocio, logo_url: logo }, pass }));
  assert.equal(JSON.parse(zip['pass.json'].toString('utf8')).logoText, undefined);
});

test('logo con fondo sólido: conserva su margen y redondea las esquinas', async () => {
  const sharp = require('sharp');
  const { logoEncabezado } = require('../src/services/estampas.service');
  // Fondo blanco opaco con un cuadro negro al centro (como un logo en JPG).
  const logo = await sharp({ create: { width: 400, height: 400, channels: 3, background: '#ffffff' } })
    .composite([{ input: { create: { width: 200, height: 200, channels: 3, background: '#000000' } }, left: 100, top: 100 }])
    .png().toBuffer();
  const png = await logoEncabezado(logo, 2); // 100 × 100
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  const pixel = (x, y) => [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)];
  assert.equal(info.width, 100);
  assert.equal(pixel(0, 0)[3], 0); // esquina redondeada: transparente
  assert.deepEqual(pixel(12, 50), [255, 255, 255, 255]); // el margen blanco se conserva (no se recortó)
  assert.deepEqual(pixel(50, 50), [0, 0, 0, 255]);
});

test('estampas: ninguna cae en los bordes que el iPhone recorta', () => {
  // La tarjeta se ve de ~340 pt de ancho y el strip mide 375 pt: iOS recorta ~17 pt por lado.
  for (const ancho of [375, 750, 1125]) {
    const alto = Math.round((ancho * 123) / 375);
    const recorte = (ancho * 20) / 375; // margen con holgura
    for (let total = 1; total <= 30; total++) {
      const { celda, centros } = imagen.distribuirEstampas(total, ancho, alto);
      const mitad = (celda * 0.84) / 2; // la estampa ocupa el 84 % de su celda
      for (const { x } of centros) {
        assert.ok(x - mitad >= recorte && x + mitad <= ancho - recorte, `${total} estampas a ${ancho} px: x=${x}`);
      }
    }
  }
});

test('estampas: una imagen por posición y pendientes en gris u ocultas', async () => {
  const sharp = require('sharp');
  const marca = require('../src/services/marca.service');
  const cuadro = (r, g, b) => sharp({ create: { width: 300, height: 300, channels: 4, background: { r, g, b, alpha: 1 } } })
    .png().toBuffer();
  const rojo = await cuadro(255, 0, 0);
  const azul = await cuadro(0, 0, 255);
  // Color en el centro de cada estampa: 4 estampas en una fila sobre 750 × 246.
  const posiciones = imagen.distribuirEstampas(4, 750, 246).centros;
  const centros = async (png) => {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    return posiciones.map(({ x, y }) => {
      const p = (Math.round(y) * info.width + Math.round(x)) * info.channels;
      return [...data.subarray(p, p + 3)];
    });
  };
  // Los Buffers hacen de URLs ya descargadas (como en la vista previa del panel).
  const base = { ...negocio, sellos_para_premio: 4, color_fondo_sellos: '#000000', sello_url: rojo, estampas_urls: [null, azul] };

  const [primera, segunda, tercera, cuarta] = await centros(await marca.tiraDelNegocio(base, 2));
  assert.deepEqual(primera, [255, 0, 0]); // sin imagen propia: la general, a color
  assert.deepEqual(segunda, [0, 0, 255]); // con imagen propia
  assert.ok(tercera[0] > 0 && tercera[0] < 60 && tercera[0] === tercera[1]); // pendiente: gris tenue
  assert.deepEqual(cuarta, tercera);

  const ocultas = await centros(await marca.tiraDelNegocio({ ...base, estampas_pendientes: 'ocultas' }, 2));
  assert.deepEqual(ocultas.slice(0, 2), [[255, 0, 0], [0, 0, 255]]);
  assert.deepEqual(ocultas.slice(2), [[0, 0, 0], [0, 0, 0]]); // círculo vacío: se ve el fondo

  // Cambiar las imágenes por estampa o el modo cambia la versión (Google descarga de nuevo).
  const sinUrls = { ...negocio, estampas_urls: [] };
  assert.notEqual(marca.versionTira({ ...sinUrls, estampas_urls: ['https://x/1.png'] }), marca.versionTira(sinUrls));
  assert.notEqual(marca.versionTira({ ...sinUrls, estampas_pendientes: 'ocultas' }), marca.versionTira(sinUrls));
});

test('reglas del programa: sugeridas, propias y normalización al guardar', () => {
  const reglas = require('../src/utils/reglas');
  const sugeridas = reglas.reglasSugeridas(negocio);
  assert.match(sugeridas[1], /Al completar 8 estampas recibe: Café gratis/);
  assert.ok(sugeridas.some((r) => /dinero en efectivo/.test(r)));
  assert.deepEqual(reglas.reglasDelNegocio({ ...negocio, reglas: null }), sugeridas);

  // Viñetas y numeración se limpian; líneas vacías se ignoran.
  assert.deepEqual(reglas.aLista('• Uno\n\n2) Dos\n- Tres '), ['Uno', 'Dos', 'Tres']);
  assert.deepEqual(reglas.reglasDelNegocio({ ...negocio, reglas: 'Solo los martes' }), ['Solo los martes']);

  // Vacías o iguales a las sugeridas se guardan como null (siguen al día con el negocio).
  assert.equal(reglas.paraGuardar('', negocio), null);
  assert.equal(reglas.paraGuardar(sugeridas.map((r) => `• ${r}`).join('\n'), negocio), null);
  assert.equal(reglas.paraGuardar('Solo los martes\nUna por día', negocio), 'Solo los martes\nUna por día');
  assert.equal(reglas.reglasComoTexto({ ...negocio, reglas: 'A\nB' }), '• A\n• B');
});

test('niveles: temporadas en hora de Costa Rica y nivel según tarjetas canjeadas', () => {
  const niveles = require('../src/services/niveles.service');
  const t = (inicio, meses, ahora) => niveles.temporadaActual({ temporada_inicio: inicio, temporada_meses: meses }, new Date(ahora));
  assert.equal(t('2026-01-01', 3, '2026-10-14T15:00:00Z').clave, '2026-10-01');
  assert.equal(niveles.fechaFin(t('2026-01-01', 3, '2026-10-14T15:00:00Z')), '31 dic 2026');
  // El 31 de enero + 4 meses cae a fin de mes, sin desbordar.
  assert.equal(t('2026-01-31', 4, '2026-06-15T15:00:00Z').clave, '2026-05-31');
  // Medianoche de Costa Rica = 06:00 UTC: 23:30 del 31 dic todavía es la temporada vieja.
  assert.equal(t('2026-01-01', 3, '2027-01-01T05:30:00Z').clave, '2026-10-01');
  assert.equal(t('2026-01-01', 3, '2027-01-01T06:30:00Z').clave, '2027-01-01');

  const neg = {
    ...negocio,
    niveles_activos: true,
    niveles: [{ clave: 'plata', tarjetas: 2, premio: 'Café grande' }, { clave: 'oro', tarjetas: 4, premio: '' }],
  };
  const temporada = t('2026-10-01', 3, '2026-10-14T15:00:00Z');
  const nivelCon = (tarjetas) => niveles.describir(neg, tarjetas, temporada);
  assert.equal(nivelCon(0).nivel.clave, 'bronce');
  assert.equal(nivelCon(0).premio, 'Café gratis'); // sin premio propio: el general
  assert.equal(nivelCon(1).faltan, 1);
  assert.equal(nivelCon(2).nivel.clave, 'plata');
  assert.equal(nivelCon(2).premio, 'Café grande');
  assert.equal(nivelCon(5).nivel.clave, 'oro');
  assert.equal(nivelCon(6).nivel.clave, 'diamante'); // diamante sin configurar: 6 por defecto
  assert.equal(nivelCon(6).siguiente, null);
  assert.equal(niveles.etiqueta(nivelCon(5).nivel), 'ORO');
  assert.match(niveles.resumen(nivelCon(2)), /Nivel Plata · 2 tarjetas llenas esta temporada · faltan 2 para Oro\. La temporada termina el 31 dic 2026\./);

  // Reglas sugeridas explican los niveles y la temporada.
  const reglas = require('../src/utils/reglas');
  const texto = reglas.reglasSugeridas({ ...neg, temporada_meses: 4 }).join('\n');
  assert.match(texto, /Nivel Plata \(al canjear 2 tarjetas en la temporada\): Café grande/);
  assert.match(texto, /Cada temporada dura 4 meses/);
});

test('niveles en las tarjetas: Apple arriba a la derecha y Google en el campo principal', async () => {
  const niveles = require('../src/services/niveles.service');
  const neg = { ...negocio, niveles_activos: true, niveles: [{ clave: 'oro', tarjetas: 4, premio: 'Desayuno' }] };
  const estado = niveles.describir(neg, 4, niveles.temporadaActual({ temporada_inicio: '2026-10-01' }, new Date('2026-10-14T15:00:00Z')));

  const objeto = googleWallet.construirObjeto({ ...cliente, sellos_actuales: 3 }, neg, estado);
  assert.deepEqual(objeto.loyaltyPoints, { label: 'Nivel', balance: { string: 'Oro' } });
  assert.equal(objeto.secondaryLoyaltyPoints.balance.string, '3 / 8');
  assert.match(objeto.textModulesData[0].body, /para su premio: Desayuno\.$/);
  assert.equal(objeto.textModulesData[1].id, 'nivel');

  // Apple: el conteo de canjes va a la base de datos; aquí se reemplaza por un valor fijo.
  const original = niveles.estadoDelCliente;
  niveles.estadoDelCliente = async () => estado;
  try {
    const pass = { serial_number: 's', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
    const json = JSON.parse(leerZip(await appleWallet.generarPass({ cliente, negocio: neg, pass }))['pass.json'].toString('utf8'));
    assert.deepEqual(json.storeCard.headerFields[0], {
      key: 'nivel_actual', label: 'NIVEL', value: 'ORO', textAlignment: 'PKTextAlignmentRight', changeMessage: '¡Subió a nivel %@!',
    });
    assert.equal(json.storeCard.secondaryFields[0].value, 'Desayuno');
    assert.ok(json.storeCard.backFields.some((c) => c.key === 'nivel_detalle'));
  } finally {
    niveles.estadoDelCliente = original;
  }
});

test('análisis: períodos en hora de Costa Rica y clientes por nivel', () => {
  const analisis = require('../src/services/analisis.service');
  const ahora = new Date('2026-10-14T15:00:00Z'); // 9:00 en Costa Rica
  const treinta = analisis.rango('30d', ahora);
  assert.equal(treinta.hasta.toISOString(), '2026-10-15T06:00:00.000Z'); // mañana a medianoche (CR)
  assert.equal(treinta.desde.toISOString(), '2026-09-15T06:00:00.000Z'); // 30 días, hoy incluido
  assert.equal(treinta.unidad, 'day');
  const anio = analisis.rango('12m', ahora);
  assert.equal(anio.desde.toISOString(), '2025-11-01T06:00:00.000Z'); // 12 meses completos
  assert.equal(anio.hasta.toISOString(), '2026-11-01T06:00:00.000Z');
  assert.equal(analisis.rango('otro', ahora).clave, '30d');

  const niveles = require('../src/services/niveles.service');
  const neg = { ...negocio, niveles_activos: true, niveles: [{ clave: 'plata', tarjetas: 2 }] };
  const temporada = niveles.temporadaActual({ temporada_inicio: '2026-10-01' }, ahora);
  const r = analisis.clientesPorNivel(neg, [{ canjes: 0, clientes: 5 }, { canjes: 1, clientes: 2 }, { canjes: 3, clientes: 1 }], temporada);
  assert.deepEqual(r.niveles.map((n) => [n.clave, n.clientes]), [['bronce', 7], ['plata', 1], ['oro', 0], ['diamante', 0]]);
});

test('reinicio por inactividad: aviso con la fecha límite en la tarjeta, la consulta y las reglas', async () => {
  const inactividad = require('../src/services/inactividad.service');
  const neg = { ...negocio, inactividad_meses: 1 };
  const activo = { ...cliente, sellos_actuales: 3, ultima_actividad: '2026-10-14T15:00:00Z' };
  assert.equal(inactividad.aviso(activo, negocio), null); // el negocio no lo usa
  // Un mes después del 14 oct (9:00 en CR): el 14 de noviembre.
  assert.equal(inactividad.fechaLimite(activo, neg).toISOString(), '2026-11-14T15:00:00.000Z');
  assert.equal(inactividad.aviso(activo, neg), 'Reciba su próxima estampa antes del 14 de noviembre de 2026; si no, sus estampas vuelven a cero.');
  assert.match(inactividad.aviso({ ...activo, sellos_actuales: 0 }, neg), /Si pasa 1 mes sin recibir una estampa/);

  const reglas = require('../src/utils/reglas');
  assert.ok(reglas.reglasSugeridas(neg).some((r) => /1 mes sin recibir una estampa/.test(r)));
  assert.ok(reglas.reglasSugeridas({ ...negocio, inactividad_meses: 6 }).some((r) => /^Si pasan 6 meses sin recibir/.test(r)));
  assert.ok(!reglas.reglasSugeridas(negocio).some((r) => /sin recibir una estampa/.test(r)));

  const objeto = googleWallet.construirObjeto(activo, neg);
  assert.deepEqual(objeto.textModulesData.find((m) => m.id === 'vigencia'),
    { id: 'vigencia', header: 'Vigencia de las estampas', body: inactividad.aviso(activo, neg) });
  assert.ok(!googleWallet.construirObjeto(activo, negocio).textModulesData.some((m) => m.id === 'vigencia'));

  const pass = { serial_number: 's', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const json = JSON.parse(leerZip(await appleWallet.generarPass({ cliente: activo, negocio: neg, pass }))['pass.json'].toString('utf8'));
  assert.equal(json.storeCard.backFields.find((c) => c.key === 'vigencia').value, inactividad.aviso(activo, neg));
});

test('foto de fondo de las estampas: recorte, efectos y versión de la tira', async () => {
  const sharp = require('sharp');
  const estampas = require('../src/services/estampas.service');
  const marca = require('../src/services/marca.service');
  // Foto de 1200 × 400: mitad izquierda blanca, mitad derecha azul.
  const foto = await sharp({ create: { width: 1200, height: 400, channels: 3, background: '#ffffff' } })
    .composite([{ input: { create: { width: 600, height: 400, channels: 3, background: '#0000ff' } }, left: 600, top: 0 }])
    .jpeg().toBuffer();
  const pixel = async (png, x, y) => {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const p = (y * info.width + x) * info.channels;
    return [...data.subarray(p, p + 3)];
  };
  const cerca = (a, b, margen = 12) => a.every((c, i) => Math.abs(c - b[i]) <= margen);

  for (const efecto of estampas.EFECTOS_FONDO) {
    const base = await estampas.fondoConFoto(foto, { ancho: 750, alto: 246, efecto, color: '#ff0000' });
    const meta = await sharp(base).metadata();
    assert.deepEqual([meta.width, meta.height], [750, 246], efecto);
  }
  const con = (efecto) => estampas.fondoConFoto(foto, { ancho: 750, alto: 246, efecto, color: '#ff0000' });
  assert.ok(cerca(await pixel(await con('nitida'), 10, 120), [255, 255, 255]));
  assert.ok(cerca(await pixel(await con('oscura'), 10, 120), [140, 140, 140], 4)); // 45 % de negro
  assert.ok(cerca(await pixel(await con('clara'), 740, 120), [128, 128, 255], 4)); // 50 % de blanco sobre azul
  const byn = await pixel(await con('byn'), 740, 120);
  assert.ok(byn[0] === byn[1] && byn[1] === byn[2]);
  assert.ok((await pixel(await con('color'), 10, 120))[0] > 200); // teñida con el rojo
  // Borrosa: en el borde entre blanco y azul el color se mezcla.
  const borde = await pixel(await con('borrosa'), 372, 120);
  assert.ok(borde[0] > 40 && borde[0] < 215, `borde ${borde}`);

  // La tira se arma sobre la foto aunque no haya imágenes de estampas (círculos encima).
  const neg = { ...negocio, sellos_para_premio: 4, fondo_estampas_url: foto, fondo_estampas_efecto: 'nitida' };
  const tira = await marca.tiraDelNegocio(neg, 1);
  assert.ok(cerca(await pixel(tira, 5, 5), [255, 255, 255]));
  assert.ok(cerca(await pixel(tira, 745, 240), [0, 0, 255]));

  // Sin foto la versión no cambia; con foto, cambia con la foto y con el efecto.
  const conUrl = { ...negocio, fondo_estampas_url: 'https://x/f.jpg', fondo_estampas_efecto: 'nitida' };
  assert.equal(marca.versionTira({ ...negocio, fondo_estampas_efecto: 'borrosa' }), marca.versionTira(negocio));
  assert.notEqual(marca.versionTira(conUrl), marca.versionTira(negocio));
  assert.notEqual(marca.versionTira({ ...conUrl, fondo_estampas_efecto: 'borrosa' }), marca.versionTira(conUrl));
});

test('estampas ocultas: el aro punteado se distingue del fondo aunque el texto sea del mismo color', async () => {
  const sharp = require('sharp');
  const marca = require('../src/services/marca.service');
  const cuadro = await sharp({ create: { width: 300, height: 300, channels: 4, background: { r: 200, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  // Como Woven Souls: texto y fondo de las estampas del mismo crema; tarjeta verde.
  const neg = {
    ...negocio, sellos_para_premio: 4, estampas_pendientes: 'ocultas', sello_url: cuadro, estampas_urls: [],
    color_primario: '#556f62', color_secundario: '#f6eddc', color_fondo_sellos: '#f6eddc',
  };
  const { data, info } = await sharp(await marca.tiraDelNegocio(neg, 1)).raw().toBuffer({ resolveWithObject: true });
  const { celda, centros } = imagen.distribuirEstampas(4, 750, 246);
  // Recorre el borde del aro de la última estampa: algún punto debe ser verdoso, no crema.
  const { x, y } = centros[3];
  const radio = Math.round(celda * 0.84) * 0.45 * 0.94;
  let verde = false;
  for (let a = 0; a < 360; a += 3) {
    const px = Math.round(x + radio * Math.cos((a * Math.PI) / 180));
    const py = Math.round(y + radio * Math.sin((a * Math.PI) / 180));
    const p = (py * info.width + px) * info.channels;
    if (data[p + 1] < 200 && data[p] < 200) verde = true;
  }
  assert.ok(verde, 'el aro de la estampa oculta no se ve sobre el fondo');
});

test('última estampa diferente: va siempre al final, aunque cambie la cantidad de estampas', async () => {
  const sharp = require('sharp');
  const marca = require('../src/services/marca.service');
  const cuadro = (r, g, b) => sharp({ create: { width: 300, height: 300, channels: 4, background: { r, g, b, alpha: 1 } } })
    .png().toBuffer();
  const [rojo, dorado] = await Promise.all([cuadro(255, 0, 0), cuadro(212, 160, 23)]);
  const centros = async (png, total) => {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    return imagen.distribuirEstampas(total, 750, 246).centros.map(({ x, y }) => {
      const p = (Math.round(y) * info.width + Math.round(x)) * info.channels;
      return [...data.subarray(p, p + 3)];
    });
  };
  const base = { ...negocio, color_fondo_sellos: '#000000', sello_url: rojo, estampa_final_url: dorado, estampas_urls: [] };
  for (const total of [4, 6]) {
    const colores = await centros(await marca.tiraDelNegocio({ ...base, sellos_para_premio: total }, total), total);
    assert.deepEqual(colores.slice(0, -1), Array(total - 1).fill([255, 0, 0]), `con ${total} estampas`);
    assert.deepEqual(colores.at(-1), [212, 160, 23], `con ${total} estampas`);
  }
  // Una imagen propia en la última posición manda sobre la de la última estampa.
  const propia = await centros(await marca.tiraDelNegocio({ ...base, sellos_para_premio: 3, estampas_urls: [null, null, rojo] }, 3), 3);
  assert.deepEqual(propia.at(-1), [255, 0, 0]);
  // Cambiarla cambia la versión (Google descarga de nuevo); sin ella, la versión de siempre.
  const sinFinal = { ...negocio, estampas_urls: [] };
  assert.notEqual(marca.versionTira({ ...sinFinal, estampa_final_url: 'https://x/oro.png' }), marca.versionTira(sinFinal));
  assert.equal(marca.versionTira({ ...sinFinal, estampa_final_url: null }), marca.versionTira(sinFinal));
});

test('programa de puntos: próximo premio, tarjeta de Apple y de Google, reglas y franja', async () => {
  const puntos = require('../src/services/puntos.service');
  const reglas = require('../src/utils/reglas');
  const marca = require('../src/services/marca.service');
  const sharp = require('sharp');
  const neg = {
    ...negocio, tipo_programa: 'puntos', colones_por_punto: 500,
    premios_puntos: [{ id: 'p', nombre: 'Postre', puntos: 40 }, { id: 'c', nombre: 'Café', puntos: 10 }],
  };
  assert.equal(puntos.calcular(neg, 12499), 24); // hacia abajo
  assert.deepEqual(puntos.catalogo(neg).map((p) => p.id), ['c', 'p']); // del más barato al más caro
  assert.deepEqual(puntos.proximo(neg, 15), { premio: neg.premios_puntos[0], faltan: 25 });
  assert.equal(puntos.proximo(neg, 99).faltan, 0); // le alcanza todo: el más caro, sin faltante
  assert.equal(puntos.proximo({ ...neg, premios_puntos: [] }, 5), null);
  assert.deepEqual(puntos.paraMostrar(neg, 15).premios.map((p) => p.alcanza), [true, false]);
  assert.equal(puntos.paraMostrar(negocio, 5), null); // negocio de estampas

  const texto = reglas.reglasSugeridas(neg).join('\n');
  assert.match(texto, /Recibe 1 punto por cada ₡500 de compra en PodoSport/);
  assert.match(texto, /Cambie sus puntos por: Café \(10 puntos\), Postre \(40 puntos\)/);
  assert.doesNotMatch(texto, /estampa/i);

  const conSaldo = { ...cliente, puntos: 15 };
  const objeto = googleWallet.construirObjeto(conSaldo, neg);
  assert.deepEqual(objeto.loyaltyPoints, { label: 'Puntos', balance: { int: 15 } });
  assert.equal(objeto.secondaryLoyaltyPoints.balance.string, 'Postre');
  assert.match(objeto.heroImage.sourceUri.uri, /estampas\.png\?puntos=15&v=/);
  assert.match(objeto.textModulesData.find((m) => m.id === 'premio').body, /^25 puntos para su próximo premio: Postre\.$/);
  assert.equal(googleWallet.construirClase(neg).programName, 'Tarjeta de puntos');

  const pass = { serial_number: 's', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const json = JSON.parse(leerZip(await appleWallet.generarPass({ cliente: conSaldo, negocio: neg, pass }))['pass.json'].toString('utf8'));
  assert.deepEqual(json.storeCard.headerFields[0], {
    key: 'puntos', label: 'PUNTOS', value: 15, numberStyle: 'PKNumberStyleDecimal', textAlignment: 'PKTextAlignmentRight',
  });
  assert.deepEqual(json.storeCard.secondaryFields.map((c) => [c.label, c.value]), [['PRÓXIMO PREMIO', 'Postre'], ['FALTAN', 25]]);
  assert.match(json.storeCard.backFields.find((c) => c.key === 'catalogo').value, /• Café: 10 puntos\n• Postre: 40 puntos/);
  assert.match(json.description, /Tarjeta de puntos/);

  // Franja: barra con una marca por premio; cambia con el catálogo (versión nueva para Google).
  const tira = await marca.tiraDelNegocio({ ...neg, color_fondo_sellos: '#000000', color_secundario: '#ffffff' }, 15);
  const meta = await sharp(tira).metadata();
  assert.deepEqual([meta.width, meta.height], [750, 246]);
  assert.notEqual(marca.versionTira({ ...neg, premios_puntos: [{ id: 'c', nombre: 'Café', puntos: 12 }] }), marca.versionTira(neg));
});

test('niveles con puntos: suben por puntos ganados en la temporada', () => {
  const niveles = require('../src/services/niveles.service');
  const neg = { ...negocio, tipo_programa: 'puntos', niveles_activos: true, niveles: [{ clave: 'oro', tarjetas: 4, puntos: 1000, premio: '10 % menos' }] };
  const temporada = niveles.temporadaActual({ temporada_inicio: '2026-10-01' }, new Date('2026-10-14T15:00:00Z'));
  assert.equal(niveles.describir(neg, 499, temporada).nivel.clave, 'bronce');
  assert.equal(niveles.describir(neg, 500, temporada).nivel.clave, 'plata'); // por defecto: 500
  const oro = niveles.describir(neg, 1200, temporada);
  assert.deepEqual([oro.nivel.clave, oro.premio, oro.faltan], ['oro', '10 % menos', 1800]); // diamante por defecto: 3000
  assert.match(niveles.resumen(oro), /1\s?200 puntos ganados esta temporada · faltan 1\s?800 para Diamante/);
  // El mismo negocio con estampas usa la meta en tarjetas.
  assert.equal(niveles.describir({ ...neg, tipo_programa: 'estampas' }, 4, temporada).nivel.clave, 'oro');
});

test('programa de cashback: saldo en colones, mínimo para usarlo, tarjetas, reglas y franja', async () => {
  const cashback = require('../src/services/cashback.service');
  const reglas = require('../src/utils/reglas');
  const marca = require('../src/services/marca.service');
  const inactividad = require('../src/services/inactividad.service');
  const sharp = require('sharp');
  // Postgres devuelve el numeric como texto en algunos clientes: se acepta igual.
  const neg = { ...negocio, tipo_programa: 'cashback', cashback_porcentaje: '2.5', cashback_minimo: 1000 };
  assert.equal(cashback.calcular(neg, 12999), 324); // hacia abajo, igual que sumar_puntos
  assert.equal(cashback.calcular({ ...neg, cashback_porcentaje: 0.7 }, 1000), 7); // sin errores de redondeo
  assert.match(cashback.regla(neg), /^2,5\s%\sde cada compra$/);
  assert.deepEqual(cashback.paraMostrar(neg, 800), {
    saldo: 800, porcentaje: 2.5, regla: cashback.regla(neg), minimo: 1000, puede_usar: false, faltan_para_usar: 200,
  });
  assert.equal(cashback.paraMostrar({ ...neg, cashback_minimo: null }, 1).puede_usar, true);
  assert.equal(cashback.paraMostrar(negocio, 5), null); // negocio de estampas

  const texto = reglas.reglasSugeridas({ ...neg, inactividad_meses: 6 }).join('\n');
  assert.match(texto, /Recibe el 2,5\s%\sde cada compra en PodoSport como saldo/);
  assert.match(texto, /Cuando su saldo llegue a ₡1\s000, puede usarlo/);
  assert.match(texto, /Si pasan 6 meses sin comprar, el saldo de cashback vuelve a cero/);
  assert.doesNotMatch(texto, /estampa|puntos/i);
  const aviso = inactividad.aviso({ puntos: 50, ultima_actividad: '2026-10-01T12:00:00Z' }, { ...neg, inactividad_meses: 2 });
  assert.match(aviso, /^Compre antes del 1 de diciembre de 2026; si no, su saldo vuelve a cero\.$/);

  const conSaldo = { ...cliente, puntos: 800 };
  const objeto = googleWallet.construirObjeto(conSaldo, neg);
  assert.deepEqual(objeto.loyaltyPoints, { label: 'Saldo', balance: { string: '₡800' } });
  assert.equal(objeto.secondaryLoyaltyPoints.label, 'Cashback');
  assert.match(objeto.textModulesData.find((m) => m.id === 'saldo').body, /^₡200 de saldo para poder usarlo/);
  assert.equal(googleWallet.construirClase(neg).programName, 'Tarjeta de cashback');

  const pass = { serial_number: 's', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const leer = async (c, n) => JSON.parse(leerZip(await appleWallet.generarPass({ cliente: c, negocio: n, pass }))['pass.json'].toString('utf8'));
  const json = await leer(conSaldo, neg);
  assert.deepEqual([json.storeCard.headerFields[0].label, json.storeCard.headerFields[0].value], ['SALDO', '₡800']);
  assert.deepEqual(json.storeCard.secondaryFields.map((c) => [c.label, c.value]), [['CASHBACK', cashback.regla(neg)], ['FALTAN', '₡200']]);
  assert.equal(json.storeCard.backFields.find((c) => c.key === 'canjeados').label, 'Veces que usó su saldo');
  assert.match(json.description, /Tarjeta de cashback/);
  const listo = await leer({ ...cliente, puntos: 1500 }, neg);
  assert.deepEqual(listo.storeCard.secondaryFields.at(-1).value, '¡Listo!');
  const sinMinimo = await leer(conSaldo, { ...neg, cashback_minimo: null });
  assert.equal(sinMinimo.storeCard.secondaryFields.length, 1); // solo el %: no hay nada que esperar

  // Franja: el porcentaje escrito sobre el color (o la foto), igual para cualquier saldo.
  const negro = { ...neg, color_fondo_sellos: '#000000' };
  const tira = await marca.tiraDelNegocio(negro, 800);
  assert.deepEqual([(await sharp(tira).metadata()).width, (await sharp(tira).metadata()).height], [750, 246]);
  assert.ok((await sharp(tira).stats()).channels[0].max > 200, 'lleva el texto en claro sobre el fondo negro');
  assert.ok(tira.equals(await marca.tiraDelNegocio(negro, 0)));
  assert.notEqual(marca.versionTira({ ...neg, cashback_porcentaje: 10 }), marca.versionTira(neg));
  // Sin texto: solo el fondo (aquí, negro liso), para una portada que diseña el negocio.
  const sinTexto = await marca.tiraDelNegocio({ ...negro, cashback_texto_franja: false }, 800);
  assert.equal((await sharp(sinTexto).stats()).channels[0].max, 0);
  assert.notEqual(marca.versionTira({ ...neg, cashback_texto_franja: false }), marca.versionTira(neg));
  assert.doesNotMatch(objeto.heroImage.sourceUri.uri, /puntos=/);
});

test('niveles con cashback: suben por lo comprado en la temporada, en colones', () => {
  const niveles = require('../src/services/niveles.service');
  const neg = { ...negocio, tipo_programa: 'cashback', niveles_activos: true, niveles: [{ clave: 'plata', compras: 40000, premio: 'Envío gratis' }] };
  const temporada = niveles.temporadaActual({ temporada_inicio: '2026-10-01' }, new Date('2026-10-14T15:00:00Z'));
  assert.equal(niveles.describir(neg, 39999, temporada).nivel.clave, 'bronce');
  const plata = niveles.describir(neg, 82000, temporada);
  assert.deepEqual([plata.nivel.clave, plata.unidad, plata.premio, plata.faltan], ['plata', 'compras', 'Envío gratis', 68000]); // oro: 150 000
  assert.match(niveles.resumen(plata), /₡82\s000 en compras esta temporada · faltan ₡68\s000 para Oro/);
  const texto = require('../src/utils/reglas').reglasSugeridas(neg).join('\n');
  assert.match(texto, /Nivel Plata \(al comprar ₡40\s000 en la temporada\): Envío gratis\./);
});

test('correo con el enlace a la tarjeta: oculta el correo y escapa los datos', () => {
  const correo = require('../src/services/correo.service');
  assert.equal(correo.ocultarCorreo('sebastian@gmail.com'), 's•••@gmail.com');
  assert.equal(correo.ocultarCorreo('sin-arroba'), '');
  const enlace = 'https://loyalty.test/podosport/inscripcion#t=abc';
  const { asunto, html, texto } = correo.correoEnlaceTarjeta({
    nombre: '<b>Ana</b>', negocio: { ...negocio, color_primario: 'red;x', logo_url: 'javascript:alert(1)' }, enlace, horas: 24,
  });
  assert.match(asunto, /PodoSport/);
  assert.ok(html.includes(`href="${enlace}"`));
  assert.ok(!html.includes('<b>Ana</b>') && html.includes('&lt;b&gt;Ana&lt;/b&gt;'));
  assert.ok(!html.includes('red;x') && !html.includes('javascript:')); // color inválido y logo que no es https: fuera
  assert.match(texto, /24 horas/);
  assert.ok(texto.includes(enlace));
});

test('premios sorpresa: lista del operador, reglas y tarjetas de Apple y Google', async () => {
  const sorpresas = require('../src/services/sorpresas.service');
  const reglas = require('../src/utils/reglas');
  assert.deepEqual(sorpresas.paraGuardar('- Café gratis\n\n2) Postre \n'), ['Café gratis', 'Postre']);
  assert.throws(() => sorpresas.paraGuardar(Array(21).fill('x')), /máximo 20/);
  assert.throws(() => sorpresas.paraGuardar(['x'.repeat(61)]), /muy largo/);
  assert.equal(sorpresas.unaDeCada(5), '1 de cada 20 estampas');

  const neg = { ...negocio, sorpresas_activas: true, sorpresas_premios: ['Café gratis'] };
  assert.ok(sorpresas.activas(neg));
  assert.ok(!sorpresas.activas({ ...neg, sorpresas_premios: [] }));
  assert.ok(!sorpresas.activas({ ...neg, tipo_programa: 'puntos' }));
  assert.match(reglas.reglasSugeridas(neg).join('\n'), /premio sorpresa, al azar/);
  assert.doesNotMatch(reglas.reglasSugeridas(negocio).join('\n'), /sorpresa/);

  const conSorpresa = { ...cliente, sorpresa_pendiente: 'Café gratis' };
  const pass = { serial_number: 's', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const leer = async (c, n) => JSON.parse(leerZip(await appleWallet.generarPass({ cliente: c, negocio: n, pass }))['pass.json'].toString('utf8'));
  const json = await leer(conSorpresa, neg);
  assert.deepEqual(json.storeCard.auxiliaryFields.map((c) => c.value), ['Café gratis']);
  const detalle = json.storeCard.backFields.find((c) => c.key === 'sorpresa_detalle');
  assert.equal(detalle.value, 'Café gratis');
  assert.match(detalle.changeMessage, /premio sorpresa: %@/);
  // Sin pendiente: el campo sigue (para que el iPhone vea el cambio), sin aviso.
  const sin = (await leer(cliente, neg)).storeCard.backFields.find((c) => c.key === 'sorpresa_detalle');
  assert.equal(sin.value, 'Ninguno por ahora');
  assert.equal(sin.changeMessage, undefined);
  assert.ok(!(await leer(cliente, negocio)).storeCard.backFields.some((c) => c.key === 'sorpresa_detalle'));

  const objeto = googleWallet.construirObjeto(conSorpresa, neg);
  assert.match(objeto.textModulesData[0].body, /^Café gratis\. Pídalo en caja/);
});

test('estampa sorpresa: la posición donde salió se dibuja con su imagen', async () => {
  const sharp = require('sharp');
  const marca = require('../src/services/marca.service');
  const cuadro = (r, g, b) => sharp({ create: { width: 60, height: 60, channels: 4, background: { r, g, b, alpha: 1 } } }).png().toBuffer();
  // Estampa normal azul y estampa sorpresa roja (Buffers, como en la vista previa del panel).
  const neg = { ...negocio, sellos_para_premio: 5, color_fondo_sellos: '#000000', sello_url: await cuadro(0, 0, 255),
    sorpresa_estampa_url: await cuadro(255, 0, 0), estampas_urls: [] };
  const rojo = async (png) => (await sharp(png).stats()).channels[0].max;
  assert.ok(await rojo(await marca.tiraDelNegocio(neg, 3, { sorpresa: 2 })) > 200, 'la 2.ª estampa va en rojo');
  assert.ok(await rojo(await marca.tiraDelNegocio(neg, 3)) < 50, 'sin sorpresa, todas azules');
  assert.ok(await rojo(await marca.tiraDelNegocio(neg, 1, { sorpresa: 4 })) < 50, 'una estampa no obtenida no es sorpresa');

  const urlNeg = { ...negocio, sorpresa_estampa_url: 'https://x.test/regalo.png' };
  assert.match(googleWallet.construirObjeto({ ...cliente, sorpresa_estampa: 3 }, urlNeg).heroImage.sourceUri.uri, /&sorpresa=3$/);
  assert.doesNotMatch(googleWallet.construirObjeto({ ...cliente, sorpresa_estampa: 3 }, negocio).heroImage.sourceUri.uri, /sorpresa/);
  assert.notEqual(marca.versionTira(urlNeg), marca.versionTira(negocio));
});

test('insignias de nivel: una por nivel, en las páginas y dibujada en la franja', async () => {
  const sharp = require('sharp');
  const insignias = require('../src/services/insignias.service');
  const marca = require('../src/services/marca.service');
  const niveles = require('../src/services/niveles.service');
  const dibujos = insignias.CLAVES.map((c) => insignias.svg(c));
  assert.deepEqual(insignias.CLAVES, ['bronce', 'plata', 'oro', 'diamante']);
  assert.equal(new Set(dibujos).size, 4);
  assert.ok(dibujos.every((d) => d.startsWith('<svg') && !d.includes('undefined') && !d.includes('NaN')));
  assert.equal(insignias.svg('platino'), null);

  // En la franja: la esquina superior derecha cambia; sin nivel, la franja queda igual.
  const neg = { ...negocio, color_fondo_sellos: '#000000' };
  const sin = await marca.tiraDelNegocio(neg, 2);
  const con = await marca.tiraDelNegocio(neg, 2, { nivel: 'oro' });
  const esquina = (png) => sharp(png).extract({ left: 680, top: 20, width: 40, height: 50 }).ensureAlpha().raw().toBuffer();
  assert.ok(!(await esquina(sin)).equals(await esquina(con)), 'la insignia va en la esquina superior derecha');
  const abajo = (png) => sharp(png).extract({ left: 0, top: 150, width: 750, height: 96 }).ensureAlpha().raw().toBuffer();
  assert.ok((await abajo(sin)).equals(await abajo(con)), 'el resto de la franja no cambia');
  assert.ok(sin.equals(await marca.tiraDelNegocio(neg, 2, { nivel: 'platino' }))); // nivel desconocido: nada

  // Google pide la franja con el nivel del cliente, y el campo del nivel va sin emoji.
  const conNiveles = { ...negocio, niveles_activos: true, niveles: [{ clave: 'plata', tarjetas: 1 }] };
  const estado = niveles.describir(conNiveles, 1, niveles.temporadaActual({ temporada_inicio: '2026-10-01' }, new Date('2026-10-14T15:00:00Z')));
  const objeto = googleWallet.construirObjeto(cliente, conNiveles, estado);
  assert.match(objeto.heroImage.sourceUri.uri, /&nivel=plata/);
  assert.equal(objeto.loyaltyPoints.balance.string, 'Plata');
});

test('insignia del nivel: no toca ninguna estampa, con cualquier cantidad', () => {
  // La insignia va de 0.988·ancho − lado hasta 0.988·ancho; lado ≤ 8,5 % del ancho.
  for (const [ancho, alto] of [[1125, 432], [750, 246]]) {
    const lado = Math.min(alto * 0.3, ancho * 0.085);
    const izquierda = ancho * 0.988 - lado;
    for (let total = 1; total <= 30; total++) {
      const { celda, centros } = imagen.distribuirEstampas(total, ancho, alto);
      const borde = Math.max(...centros.map((c) => c.x)) + (celda * 0.84) / 2;
      assert.ok(borde < izquierda, `${total} estampas a ${ancho}×${alto}: ${borde} ≥ ${izquierda}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Temporadas festivas
// ---------------------------------------------------------------------------
test('temporada festiva: vigente según las fechas, en la hora de Costa Rica', () => {
  const festivos = require('../src/services/festivos.service');
  const n = { festivo: 'navidad', festivo_inicio: '2026-12-01', festivo_fin: '2027-01-06' };
  // 30 nov a las 23:30 en Costa Rica (UTC-6) = 1 dic 05:30 UTC: todavía no empieza.
  assert.equal(festivos.vigente(n, new Date('2026-12-01T05:30:00Z')), false);
  assert.equal(festivos.vigente(n, new Date('2026-12-01T06:30:00Z')), true);
  assert.equal(festivos.vigente(n, new Date('2027-01-06T20:00:00Z')), true);
  assert.equal(festivos.vigente(n, new Date('2027-01-07T07:00:00Z')), false);
  // Sin fechas: vigente mientras esté elegida. Una clave desconocida nunca.
  assert.equal(festivos.vigente({ festivo: 'halloween' }), true);
  assert.equal(festivos.vigente({ festivo: 'carnaval' }), false);
  assert.equal(festivos.claveVigente({ festivo: null }), null);
});

test('temporada festiva: fechas sugeridas de la próxima temporada (Navidad cruza el año)', () => {
  const festivos = require('../src/services/festivos.service');
  assert.deepEqual(festivos.sugerencia('navidad', new Date('2026-11-18T15:00:00Z')), { inicio: '2026-12-01', fin: '2027-01-06' });
  assert.deepEqual(festivos.sugerencia('navidad', new Date('2027-01-03T15:00:00Z')), { inicio: '2026-12-01', fin: '2027-01-06' });
  assert.deepEqual(festivos.sugerencia('independencia', new Date('2026-11-18T15:00:00Z')), { inicio: '2027-09-01', fin: '2027-09-16' });
  assert.equal(festivos.catalogo().length, festivos.CLAVES.length);
});

test('temporada festiva: aplicar cambia estampa y fondo, y los colores solo si se piden', () => {
  const festivos = require('../src/services/festivos.service');
  const base = { ...negocio, logo_url: 'https://x/logo.png', sello_url: 'https://x/sello.png', estampas_urls: ['https://x/1.png'],
    fondo_estampas_url: 'https://x/fondo.jpg', fondo_estampas_efecto: 'oscura', festivo: 'halloween' };
  const con = festivos.aplicar(base);
  assert.equal(con.sello_url, 'festivo:halloween:sello');
  assert.equal(con.fondo_estampas_url, 'festivo:halloween:fondo');
  assert.equal(con.fondo_estampas_efecto, 'nitida');
  assert.deepEqual(con.estampas_urls, []);
  assert.equal(con.logo_url, base.logo_url, 'sin logo propio, el de siempre');
  assert.equal(con.color_primario, base.color_primario, 'sin festivo_colores, los colores del negocio');
  assert.equal(festivos.festivoAplicado(con), 'halloween');
  assert.equal(festivos.aplicar(con), con, 'aplicar dos veces no cambia nada');

  const propio = festivos.aplicar({ ...base, festivo_colores: true, festivos_marca: { halloween: { logo_url: 'https://x/logo-h.png', sello_url: 'https://x/calabaza.png' } } });
  assert.equal(propio.logo_url, 'https://x/logo-h.png');
  assert.equal(propio.sello_url, 'https://x/calabaza.png');
  assert.equal(propio.color_primario, festivos.FESTIVOS.halloween.colores.tarjeta);

  const fuera = festivos.aplicar({ ...base, festivo_fin: '2000-01-01' });
  assert.equal(fuera.sello_url, base.sello_url, 'fuera de las fechas, la tarjeta normal');
  assert.equal(festivos.festivoAplicado(fuera), null);
  assert.equal(festivos.aplicar({ ...base, festivo: null }, new Date(), { forzar: 'navidad' }).sello_url, 'festivo:navidad:sello');
});

test('temporada festiva: imágenes propias, versión de la tira y franja', async () => {
  const sharp = require('sharp');
  const festivos = require('../src/services/festivos.service');
  const marca = require('../src/services/marca.service');
  for (const clave of festivos.CLAVES) {
    const sello = await sharp(await marca.cargarImagen(`festivo:${clave}:sello`)).metadata();
    assert.deepEqual([sello.width, sello.height], [600, 600], clave);
    const fondo = await sharp(await festivos.imagen(clave, 'fondo')).metadata();
    assert.deepEqual([fondo.width, fondo.height], [1500, 500], clave);
  }
  assert.equal(festivos.imagenDeUrl('festivo:carnaval:sello'), null);
  const base = { ...negocio, festivo: null };
  const navidad = { ...base, festivo: 'navidad' };
  assert.notEqual(marca.versionTira(base), marca.versionTira(navidad), 'la festividad cambia la versión (Google descarga la nueva)');
  const [sin, con] = await Promise.all([marca.tiraDelNegocio(base, 3), marca.tiraDelNegocio(navidad, 3)]);
  assert.ok(!sin.equals(con), 'la franja se dibuja con la estampa y el fondo de la festividad');
});

// ---------------------------------------------------------------------------
// Mensajes a los clientes
// ---------------------------------------------------------------------------
test('mensajes a clientes: validación del texto y de la hora', () => {
  const notificaciones = require('../src/services/notificaciones.service');
  const ahora = new Date('2026-11-18T15:00:00Z');
  const ok = notificaciones.validar({ titulo: '  Promo  de viernes ', mensaje: 'Hoy 2x1   en cafés' }, {}, ahora);
  assert.equal(ok.titulo, 'Promo de viernes');
  assert.equal(ok.mensaje, 'Hoy 2x1 en cafés');
  assert.equal(ok.programada.getTime(), ahora.getTime(), 'sin hora: se envía ya');
  assert.equal(notificaciones.textoParaTarjeta(ok), 'Promo de viernes: Hoy 2x1 en cafés');
  const errorDe = (cuerpo, negocio = {}) => { try { notificaciones.validar(cuerpo, negocio, ahora); } catch (e) { return e.message; } return null; };
  assert.match(errorDe({ mensaje: '   ' }), /Escriba el mensaje/);
  assert.match(errorDe({ mensaje: 'x'.repeat(151) }), /150/);
  assert.match(errorDe({ titulo: 't'.repeat(41), mensaje: 'Hola' }), /40/);
  assert.match(errorDe({ mensaje: 'Hola', programada_para: 'mañana' }), /no son válidas/);
  assert.match(errorDe({ mensaje: 'Hola', programada_para: '2026-11-18T14:00:00Z' }), /ya pasó/);
  assert.match(errorDe({ mensaje: 'Hola', programada_para: '2027-02-01T15:00:00Z' }), /60 días/);
  assert.equal(errorDe({ mensaje: 'Hola', programada_para: '2026-11-20T15:00:00Z' }), null);
  assert.match(errorDe({ titulo: 'Promo', mensaje: 'Hola' }, { mensaje_actual: 'Promo: Hola' }), /igual al último/);
  // Mes de Costa Rica: el 30 de noviembre a las 23:00 (CR) todavía es noviembre.
  const { desde, hasta } = notificaciones.mesCR(new Date('2026-12-01T05:00:00Z'));
  assert.equal(desde.toISOString(), '2026-11-01T06:00:00.000Z');
  assert.equal(hasta.toISOString(), '2026-12-01T06:00:00.000Z');
});

test('mensajes a clientes: el reverso de Apple lleva el mensaje y avisa al cambiar', async () => {
  const pass = { serial_number: 'serial-msg', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const campo = async (neg) => JSON.parse(leerZip(await appleWallet.generarPass({ cliente, negocio: neg, pass }))['pass.json'].toString('utf8'))
    .storeCard.backFields.find((c) => c.key === 'mensaje_negocio');
  assert.equal(await campo(negocio), undefined, 'sin la función, no hay campo');
  const vacio = await campo({ ...negocio, notificaciones_activas: true });
  assert.equal(vacio.value, 'Sin mensajes por ahora');
  assert.equal(vacio.changeMessage, undefined);
  const conMensaje = await campo({ ...negocio, notificaciones_activas: true, mensaje_actual: 'Promo: 2x1 hoy' });
  assert.equal(conMensaje.value, 'Promo: 2x1 hoy');
  assert.equal(conMensaje.changeMessage, '%@');
});

test('mensajes a clientes: título con signo al final, sin dos puntos', () => {
  const { textoParaTarjeta } = require('../src/services/notificaciones.service');
  assert.equal(textoParaTarjeta({ titulo: '¡Promo de viernes!', mensaje: 'Hoy 2x1' }), '¡Promo de viernes! Hoy 2x1');
  assert.equal(textoParaTarjeta({ titulo: 'Aviso', mensaje: 'Cerramos el lunes' }), 'Aviso: Cerramos el lunes');
  assert.equal(textoParaTarjeta({ titulo: '', mensaje: 'Hola' }), 'Hola');
});

test('código corto: basta con los 8 caracteres del final, escritos como sea', () => {
  const { codigoCorto } = require('../src/services/clientes.service');
  assert.equal(codigoCorto('C8D73F94'), 'C8D73F94');
  assert.equal(codigoCorto(' c8d7 3f94 '), 'C8D73F94', 'minúsculas y espacios');
  assert.equal(codigoCorto('C8D-73F94'), 'C8D73F94', 'con guion');
  assert.equal(codigoCorto('C8D73F9O'), 'C8D73F90', 'la letra O por un cero');
  assert.equal(codigoCorto('DEM-2026-C8D73F94'), null, 'el código completo se busca tal cual');
  assert.equal(codigoCorto('22222222-2222-4222-8222-222222222222'), null, 'un id tampoco es código corto');
  assert.equal(codigoCorto('C8D73F9'), null);
  assert.equal(codigoCorto('C8D73F9G'), null);
});

test('ruta de emprendedores: puestos, orden de visita, meta y lo que se guarda', () => {
  const ruta = require('../src/services/ruta.service');
  const neg = {
    tipo_programa: 'ruta', sellos_para_premio: 10,
    ruta_paradas: [{ id: 'aaaa0001', nombre: 'Pulseras X' }, { id: 'aaaa0002', nombre: 'Verduras Fit' }, { id: 'aaaa0003', nombre: 'Café' }],
  };
  assert.equal(ruta.meta(neg), 3, 'la meta no pasa de los puestos');
  assert.equal(ruta.meta({ ...neg, sellos_para_premio: 2 }), 2);
  // Ids repetidos o de puestos que ya no existen no cuentan.
  const c = { ruta_visitas: ['aaaa0002', 'zzzz', 'aaaa0002', 'aaaa0001'], premios_canjeados: 0 };
  assert.deepEqual(ruta.visitas(neg, c), ['aaaa0002', 'aaaa0001']);
  const e = ruta.estado(neg, c, { parada_id: 'aaaa0001' });
  assert.deepEqual(e.visitadas.map((p) => p.nombre), ['Verduras Fit', 'Pulseras X']);
  assert.deepEqual(e.faltan.map((p) => p.nombre), ['Café']);
  assert.equal(e.mi_parada.nombre, 'Pulseras X');
  assert.equal(e.ya_visitada, true);
  assert.equal(e.premio_disponible, false);
  assert.equal(ruta.estado(neg, { ruta_visitas: ['aaaa0001', 'aaaa0002', 'aaaa0003'], premios_canjeados: 0 }).premio_disponible, true);
  assert.equal(ruta.estado(neg, { ruta_visitas: ['aaaa0001', 'aaaa0002', 'aaaa0003'], premios_canjeados: 1 }).premio_disponible, false);
  // URL de la franja de Google: ida y vuelta, y basura descartada.
  assert.equal(ruta.paraUrl(neg, c), 'aaaa0002.aaaa0001');
  assert.deepEqual(ruta.desdeUrl(neg, 'aaaa0002.<script>.aaaa0001.aaaa0002'), ['aaaa0002', 'aaaa0001']);
  // Al guardar: los puestos conservan su id, los nuevos reciben uno, y se validan los nombres.
  const guardadas = ruta.paraGuardar([{ id: 'aaaa0001', nombre: '  Pulseras   X ' }, { nombre: 'Miel' }]);
  assert.equal(guardadas[0].id, 'aaaa0001');
  assert.equal(guardadas[0].nombre, 'Pulseras X');
  assert.match(guardadas[1].id, /^[0-9a-f]{8}$/);
  assert.throws(() => ruta.paraGuardar([{ nombre: 'Miel' }, { nombre: 'miel' }]), /repetido/);
  assert.throws(() => ruta.paraGuardar([{ nombre: '' }]), /nombre/);
  assert.throws(() => ruta.paraGuardar(Array.from({ length: 13 }, (_, i) => ({ nombre: `P${i}` }))), /hasta 12/);
});

test('ruta de emprendedores: tarjetas de Apple y Google y la franja en el orden de la visita', async () => {
  const sharp = require('sharp');
  const marca = require('../src/services/marca.service');
  const color = (hex) => sharp({ create: { width: 60, height: 60, channels: 3, background: hex } }).png().toBuffer();
  const [rojo, verde] = await Promise.all([color('#ff0000'), color('#00ff00')]);
  const neg = {
    ...negocio, tipo_programa: 'ruta', sellos_para_premio: 3, descripcion_premio: 'Café y queque', color_fondo_sellos: '#ffffff',
    ruta_paradas: [{ id: 'aaaa0001', nombre: 'Pulseras X', logo_url: rojo }, { id: 'aaaa0002', nombre: 'Verduras Fit', logo_url: verde },
      { id: 'aaaa0003', nombre: 'Café', logo_url: null }],
  };
  // La primera casilla lleva el logo del primer puesto visitado.
  const pixel = async (png, x) => {
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const i = (Math.round(info.height / 2) * info.width + x) * info.channels;
    return [data[i], data[i + 1], data[i + 2]];
  };
  const { distribuirEstampas } = require('../src/services/imagen.service');
  const { centros } = distribuirEstampas(3, 750, 246);
  const empiezaVerde = await marca.tiraDelNegocio(neg, 0, { visitas: ['aaaa0002', 'aaaa0001'] });
  const empiezaRojo = await marca.tiraDelNegocio(neg, 0, { visitas: ['aaaa0001', 'aaaa0002'] });
  assert.deepEqual(await pixel(empiezaVerde, Math.round(centros[0].x)), [0, 255, 0]);
  assert.deepEqual(await pixel(empiezaRojo, Math.round(centros[0].x)), [255, 0, 0]);
  assert.deepEqual(await pixel(empiezaRojo, Math.round(centros[2].x)), [255, 255, 255], 'la que falta es un aro, no un logo');
  // Cambiar un logo cambia la versión de la franja (Google la vuelve a descargar).
  assert.notEqual(marca.versionTira(neg), marca.versionTira({ ...neg, ruta_paradas: [...neg.ruta_paradas.slice(0, 2), { id: 'aaaa0003', nombre: 'Café', logo_url: 'https://x/y.png' }] }));

  const conCliente = { ...cliente, sellos_actuales: 2, premios_canjeados: 0, ruta_visitas: ['aaaa0002', 'aaaa0001'] };
  const objeto = googleWallet.construirObjeto(conCliente, neg);
  assert.match(objeto.heroImage.sourceUri.uri, /estampas\.png\?ruta=aaaa0002\.aaaa0001&v=/);
  assert.equal(objeto.loyaltyPoints.balance.string, '2 / 3');
  assert.match(objeto.textModulesData.find((m) => m.id === 'visitados').body, /1\. Verduras Fit\n2\. Pulseras X/);
  assert.equal(objeto.textModulesData.find((m) => m.id === 'pendientes').body, 'Café');

  const pass = { serial_number: 'serial-ruta', auth_token: 'a'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const json = async (c) => JSON.parse(leerZip(await appleWallet.generarPass({ cliente: c, negocio: neg, pass }))['pass.json'].toString('utf8')).storeCard;
  const tarjeta = await json(conCliente);
  assert.equal(tarjeta.headerFields[0].value, '2/3');
  assert.equal(tarjeta.secondaryFields.find((c) => c.key === 'faltan').value, 1);
  const ultima = tarjeta.backFields.find((c) => c.key === 'ultima_parada');
  assert.equal(ultima.value, '¡Estampa de Pulseras X! Lleva 2 de 3 puestos.');
  assert.equal(ultima.changeMessage, '%@');
  // Un solo aviso por estampa: ningún otro campo tiene changeMessage.
  const conAviso = [...tarjeta.headerFields, ...tarjeta.secondaryFields, ...tarjeta.auxiliaryFields, ...tarjeta.backFields]
    .filter((c) => c.changeMessage).map((c) => c.key);
  assert.deepEqual(conAviso, ['ultima_parada']);
  const completa = await json({ ...conCliente, sellos_actuales: 3, ruta_visitas: ['aaaa0002', 'aaaa0001', 'aaaa0003'] });
  assert.match(completa.backFields.find((c) => c.key === 'ultima_parada').value, /Completó la ruta: retire su premio en PodoSport/);
  assert.equal(completa.auxiliaryFields[0].key, 'retire');
});

test('promociones: mensaje de WhatsApp, números, vigencia y validación', () => {
  const promos = require('../src/services/promos.service');
  const datos = { vendedor: 'Carlos', negocio: 'Pulpería La Esquina', promocion: '2x1 en cajas de 24', vigencia: ' (vigente hasta el 15 de diciembre)' };
  assert.equal(promos.armarMensaje(null, datos),
    'Hola Carlos. Le escribo de Pulpería La Esquina. Me interesa la promoción «2x1 en cajas de 24» (vigente hasta el 15 de diciembre). ¿Me ayuda con el pedido?');
  // Sin negocio se quita esa oración; sin vendedor, el saludo queda sin nombre; sin fecha, sin paréntesis.
  assert.equal(promos.armarMensaje(null, { ...datos, negocio: '', vendedor: '', vigencia: '' }),
    'Hola. Me interesa la promoción «2x1 en cajas de 24». ¿Me ayuda con el pedido?');
  assert.equal(promos.armarMensaje('¡Buenas {vendedor}! Quiero «{promocion}».', datos), '¡Buenas Carlos! Quiero «2x1 en cajas de 24».');

  assert.equal(promos.numeroWhatsapp('8888-7777'), '50688887777');
  assert.equal(promos.numeroWhatsapp('+506 8888 7777'), '50688887777');
  assert.equal(promos.numeroWhatsapp('+1 305 555 0100'), '13055550100');
  assert.equal(promos.urlWhatsapp('50688887777', 'Hola ¿qué tal?'), 'https://wa.me/50688887777?text=Hola%20%C2%BFqu%C3%A9%20tal%3F');

  const hoy = '2026-12-10';
  assert.equal(promos.estado({ activa: true, inicio: null, fin: null }, hoy), 'visible');
  assert.equal(promos.estado({ activa: true, inicio: '2026-12-10', fin: '2026-12-10' }, hoy), 'visible');
  assert.equal(promos.estado({ activa: true, inicio: '2026-12-11', fin: null }, hoy), 'programada');
  assert.equal(promos.estado({ activa: true, inicio: null, fin: '2026-12-09' }, hoy), 'vencida');
  assert.equal(promos.estado({ activa: false, inicio: null, fin: null }, hoy), 'oculta');
  assert.equal(promos.textoVigencia({ fin: '2026-12-15' }), 'Vigente hasta el 15 de diciembre');
  // El día de hoy es el de Costa Rica (UTC-6): a las 2 a. m. UTC todavía es el día anterior.
  assert.equal(promos.hoyCR(new Date('2026-12-11T02:00:00Z')), '2026-12-10');

  assert.throws(() => promos.datosPromo({ titulo: '' }), /título/);
  assert.throws(() => promos.datosPromo({ titulo: 'X', inicio: '2026-02-30' }), /no es válida/);
  assert.throws(() => promos.revisarFechas({ inicio: '2026-12-10', fin: '2026-12-01' }), /antes/);
  assert.throws(() => promos.datosPromo({ titulo: 'X', mensaje: 'Hola {cliente}' }), /\{cliente\}/);
  assert.deepEqual(promos.datosPromo({ activa: false }, { parcial: true }), { activa: false });
  assert.throws(() => promos.datosAjustes({ promos_activas: true }), /Solo Nanotap/);
  assert.deepEqual(promos.datosAjustes({ promos_activas: true, promos_whatsapp: '2222-0000' }, { operador: true }),
    { promos_activas: true, promos_whatsapp: '22220000' });
  assert.throws(() => promos.datosVendedor({ nombre: 'Carlos', telefono: '123' }), /teléfono/);

  assert.equal(promos.origen('nfc'), 'nfc');
  assert.equal(promos.origen('<script>'), 'enlace');
  assert.equal(promos.visitante('abc'), null);
  assert.ok(promos.codigoValido(promos.nuevoCodigo()));
  assert.ok(promos.esPdf(Buffer.from('%PDF-1.7 ...')));
  assert.ok(!promos.esPdf(Buffer.from('<html>')));

  // 7 días = hoy y los 6 anteriores, desde la medianoche de Costa Rica; el anterior, igual de largo.
  const r = promos.rango('7d', new Date('2026-12-10T18:00:00Z'));
  assert.equal(r.desde.toISOString(), '2026-12-04T06:00:00.000Z');
  assert.equal(r.anteriorDesde.toISOString(), '2026-11-27T06:00:00.000Z');
});

test('importar: CSV de Excel (coma, punto y coma, comillas, tildes), columnas y montos', () => {
  const imp = require('../src/services/importar.service');
  // Excel en español separa con punto y coma; los campos con separador van entre comillas.
  const filas = imp.leerCsv('﻿N° Factura;Cédula;Monto Total\r\nFE-1;"3-101-123456";"₡125.000,50"\r\n\r\nFE-2;1-1111-1111;80 000\r\n');
  assert.deepEqual(filas, [['N° Factura', 'Cédula', 'Monto Total'], ['FE-1', '3-101-123456', '₡125.000,50'], ['FE-2', '1-1111-1111', '80 000']]);
  assert.deepEqual(imp.leerCsv('a,b\n"x, y","con ""comillas"""\n'), [['a', 'b'], ['x, y', 'con "comillas"']]);
  assert.equal(imp.normalizarEncabezado('N° Factura'), 'n_factura');
  assert.deepEqual(imp.mapearColumnas(filas[0], 'compras'), { identificacion: 1, monto: 2, factura: 0 });
  assert.deepEqual(imp.mapearColumnas(['Teléfono', 'Razón social', 'E-mail'], 'clientes'), { telefono: 0, correo: 2, nombre_comercial: 1 });

  assert.equal(imp.monto('₡125.000,50'), 125001);
  assert.equal(imp.monto('125,000.50'), 125001);
  assert.equal(imp.monto('125.000'), 125000);
  assert.equal(imp.monto('125,000'), 125000);
  assert.equal(imp.monto('1250,5'), 1251);
  assert.equal(imp.monto('80 000'), 80000);
  assert.equal(imp.monto('CRC 15000'), 15000);
  assert.equal(imp.monto('-500'), null);
  assert.equal(imp.monto('abc'), null);
  assert.equal(imp.monto('0'), null);

  assert.equal(imp.puntosPor({ tipo_programa: 'puntos', colones_por_punto: 1000 }, 125999), 125);
  assert.equal(imp.puntosPor({ tipo_programa: 'cashback', cashback_porcentaje: '2.5' }, 100000), 2500);
});

test('importar clientes: revisa el archivo antes de tocar la base de datos', () => {
  const imp = require('../src/services/importar.service');
  const csv = 'Negocio,Cédula,Nombre,Teléfono,Correo\n'
    + 'Pulpería La Esquina,3-101-123456,Ana,8888-7777,ANA@X.COM\n'
    + 'Bar El Mirador,,,88886666,\n'
    + 'Repetido,,Luis,+506 8888 7777,\n'
    + 'Sin teléfono,,Eva,,\n'
    + 'Correo malo,,Leo,88885555,no-es-correo\n';
  const r = imp.revisarClientes({ slug: 'distri' }, csv);
  assert.equal(r.filas, 5);
  assert.deepEqual(r.listas.map((c) => [c.fila, c.nombre, c.nombre_comercial, c.telefono, c.correo]),
    [[2, 'Ana', 'Pulpería La Esquina', '88887777', 'ana@x.com'], [3, 'Bar El Mirador', 'Bar El Mirador', '88886666', null]]);
  assert.ok(r.listas.every((c) => /^DIS-\d{4}-[0-9A-F]{8}$/.test(c.codigo_qr)));
  assert.deepEqual(r.errores.map((e) => e.fila), [4, 5, 6]);
  assert.match(r.errores[0].error, /repetido/);
  assert.throws(() => imp.revisarClientes({ slug: 'distri' }, 'Correo\nx@x.com\n'), /teléfono y nombre/);
  assert.throws(() => imp.revisarClientes({ slug: 'distri' }, 'Telefono,Nombre\n'), /no tiene filas/);
});

test('tarjetas NFC: códigos, contraseñas, destinos y a dónde redirige', () => {
  const nfc = require('../src/services/tarjetasNfc.service');
  const codigo = nfc.nuevoCodigo();
  assert.match(codigo, /^[a-hj-km-np-z2-9]{6}$/);
  assert.ok(nfc.codigoValido(codigo));
  assert.ok(!nfc.codigoValido('abc1l0'));
  assert.ok(!nfc.codigoValido('../etc'));
  assert.match(nfc.nuevaContrasena(), /^[A-HJ-KM-NP-Z2-9]{8}$/);
  assert.equal(nfc.enlace('ab3k9x'), 'https://loyalty.test/t/ab3k9x');

  for (const entrada of ['@mi.negocio', 'mi.negocio', 'https://www.instagram.com/mi.negocio/?hl=es', 'instagram.com/mi.negocio']) {
    assert.equal(nfc.usuarioInstagram(entrada), 'mi.negocio', entrada);
  }
  assert.throws(() => nfc.usuarioInstagram('@con espacio'), /Instagram/);

  assert.deepEqual(nfc.validarDestino({ destino_tipo: 'resenas', destino: 'https://g.page/r/abc/review' }), { destino: 'https://g.page/r/abc/review', destino_extra: null });
  assert.throws(() => nfc.validarDestino({ destino_tipo: 'resenas', destino: 'http://g.page/r/abc' }), /https/);
  assert.throws(() => nfc.validarDestino({ destino_tipo: 'resenas', destino: '' }), /reseñas/);
  assert.throws(() => nfc.validarDestino({ destino_tipo: 'otro' }), /a dónde/);
  assert.deepEqual(nfc.validarDestino({ destino_tipo: 'whatsapp', destino: '8888-7777', destino_extra: 'Hola' }), { destino: '88887777', destino_extra: 'Hola' });
  assert.deepEqual(nfc.validarDestino({ destino_tipo: 'promos', destino: 'x', destino_extra: 'aaaa1111' }), { destino: null, destino_extra: 'aaaa1111' });
  assert.throws(() => nfc.validarDestino({ destino_tipo: 'promos', destino_extra: 'nope' }), /vendedor/);
  assert.deepEqual(nfc.validarDestino({ destino_tipo: 'lealtad', destino: 'x', destino_extra: 'y' }), { destino: null, destino_extra: null });

  const negocio = { slug: 'celicsa' };
  assert.equal(nfc.destinoUrl({ destino_tipo: 'resenas', destino: 'https://g.page/r/abc/review' }, negocio), 'https://g.page/r/abc/review');
  assert.equal(nfc.destinoUrl({ destino_tipo: 'instagram', destino: 'mi.negocio' }, negocio), 'https://www.instagram.com/mi.negocio/');
  assert.equal(nfc.destinoUrl({ destino_tipo: 'whatsapp', destino: '88887777', destino_extra: 'Hola, ¿precios?' }, negocio), 'https://wa.me/50688887777?text=Hola%2C%20%C2%BFprecios%3F');
  assert.equal(nfc.destinoUrl({ destino_tipo: 'whatsapp', destino: '88887777', destino_extra: null }, negocio), 'https://wa.me/50688887777');
  assert.equal(nfc.destinoUrl({ destino_tipo: 'promos', destino_extra: 'aaaa1111' }, negocio), 'https://loyalty.test/celicsa/promos?o=nfc&v=aaaa1111');
  assert.equal(nfc.destinoUrl({ destino_tipo: 'promos', destino_extra: null }, negocio), 'https://loyalty.test/celicsa/promos?o=nfc');
  assert.equal(nfc.destinoUrl({ destino_tipo: 'lealtad' }, negocio), 'https://loyalty.test/celicsa/inscripcion');

  assert.throws(() => nfc.datosTarjeta({ nombre: '' }), /nombre/);
  assert.deepEqual(nfc.datosTarjeta({ activa: false }, { parcial: true }), { activa: false });
  // "t" quedó reservado: ningún negocio puede usarlo como slug (lo usan las tarjetas).
  assert.throws(() => v.slug('t'), /slug/);
});

test('promociones: categoría de la promoción, nombre de categoría y término de búsqueda', () => {
  const promos = require('../src/services/promos.service');
  const id = '11111111-1111-4111-8111-111111111111';
  assert.equal(promos.datosPromo({ titulo: 'X', categoria_id: id }).categoria_id, id);
  assert.equal(promos.datosPromo({ titulo: 'X', categoria_id: '' }).categoria_id, null);
  assert.equal(promos.datosPromo({ titulo: 'X' }).categoria_id, null);
  assert.throws(() => promos.datosPromo({ titulo: 'X', categoria_id: 'cervezas' }), /categoría/);
  assert.ok(!('categoria_id' in promos.datosPromo({ activa: true }, { parcial: true })));
  assert.equal(promos.nombreCategoria('  Cervezas '), 'Cervezas');
  assert.throws(() => promos.nombreCategoria(''), /categoría/);
  assert.throws(() => promos.nombreCategoria('x'.repeat(31)), /largo/);
  assert.equal(promos.terminoBusqueda('  cerveza   imperial '), 'cerveza imperial');
  assert.equal(promos.terminoBusqueda('a'), null);
  assert.equal(promos.terminoBusqueda('x'.repeat(61)), null);
  assert.equal(promos.terminoBusqueda(42), null);
});

test('clientes que son locales: cédula jurídica y el nombre del local en la tarjeta', async () => {
  const clientes = require('../src/services/clientes.service');
  assert.equal(clientes.cedulaJuridica('3-101-123456'), '3101123456');
  assert.equal(clientes.cedulaJuridica('1 1111 1111'), '111111111');
  assert.throws(() => clientes.cedulaJuridica(''), /cédula jurídica/);
  assert.throws(() => clientes.cedulaJuridica('12345'), /10 dígitos/);
  // En la inscripción es opcional: vacía no da error, pero escrita tiene que ser válida.
  assert.equal(clientes.cedulaJuridica('', { requerido: false }), null);
  assert.equal(clientes.cedulaJuridica(' 3-101-123456 ', { requerido: false }), '3101123456');
  assert.throws(() => clientes.cedulaJuridica('123', { requerido: false }), /10 dígitos/);

  const local = { ...cliente, nombre: 'Ana', nombre_comercial: 'Pulpería La Esquina', identificacion: '3101123456', sellos_actuales: 3 };
  // Apple: el local es el primer campo de la fila de abajo (abajo a la izquierda) y va también al reverso.
  const pass = { serial_number: 'serial-local', auth_token: 'b'.repeat(48), ultima_actualizacion: new Date().toISOString() };
  const json = JSON.parse(leerZip(await appleWallet.generarPass({ cliente: local, negocio, pass }))['pass.json'].toString('utf8'));
  const fila = [...json.storeCard.secondaryFields, ...(json.storeCard.auxiliaryFields || [])];
  assert.deepEqual(fila[0], { key: 'local', label: 'LOCAL', value: 'Pulpería La Esquina' });
  assert.ok(fila.length <= 4);
  assert.match(json.storeCard.backFields.find((c) => c.key === 'local_detalle').value, /Pulpería La Esquina · Cédula 3101123456/);
  // Con premio sorpresa pendiente sigue habiendo como máximo 4 campos en esa fila.
  const conSorpresa = JSON.parse(leerZip(await appleWallet.generarPass({ cliente: { ...local, sorpresa_pendiente: 'Café' }, negocio, pass }))['pass.json'].toString('utf8'));
  assert.ok(conSorpresa.storeCard.secondaryFields.length + (conSorpresa.storeCard.auxiliaryFields || []).length <= 4);
  // Sin local, la tarjeta queda como siempre.
  const normal = JSON.parse(leerZip(await appleWallet.generarPass({ cliente, negocio, pass }))['pass.json'].toString('utf8'));
  assert.ok(!normal.storeCard.secondaryFields.some((c) => c.key === 'local'));
  // Google: al frente, el nombre del local en vez del de la persona.
  assert.equal(googleWallet.construirObjeto(local, negocio).accountName, 'Pulpería La Esquina');
  assert.equal(googleWallet.construirObjeto(cliente, negocio).accountName, 'Ana Mora');
});

test('promociones: la portada puede ir sin texto (solo la foto)', () => {
  const promos = require('../src/services/promos.service');
  assert.deepEqual(promos.datosAjustes({ promos_portada_texto: false }), { promos_portada_texto: false });
  assert.throws(() => promos.datosAjustes({ promos_portada_texto: 'no' }), /portada/);
});

test('código de cliente del negocio y franja de puntos sin barra', async () => {
  const clientes = require('../src/services/clientes.service');
  assert.equal(clientes.codigoExterno('1043'), '1043');
  assert.equal(clientes.codigoExterno(' 0043 '), '43'); // "0043" y "43" son el mismo
  assert.equal(clientes.codigoExterno('0'), '0');
  assert.equal(clientes.codigoExterno('ab-12'), 'AB-12');
  assert.equal(clientes.codigoExterno(''), null);
  assert.throws(() => clientes.codigoExterno('', { requerido: true }), /código de cliente/);
  assert.throws(() => clientes.codigoExterno('12#4'), /números y letras/);

  // Importar clientes con su código: no se repite dentro del archivo.
  const imp = require('../src/services/importar.service');
  const r = imp.revisarClientes({ slug: 'celicsa' }, 'Código cliente,Nombre del negocio,Teléfono\n1043,Pulpería A,88880001\n0043,Pulpería B,88880002\n43,Pulpería C,88880003\n');
  assert.deepEqual(r.listas.map((c) => [c.codigo_externo, c.nombre_comercial]), [['1043', 'Pulpería A'], ['43', 'Pulpería B']]);
  assert.match(r.errores[0].error, /código de cliente 43 está repetido/);

  // Puntos sin barra: la franja es solo el color (o la foto), igual para cualquier saldo.
  const marca = require('../src/services/marca.service');
  const conPuntos = { ...negocio, tipo_programa: 'puntos', color_fondo_sellos: '#223344', premios_puntos: [{ id: 'a', nombre: 'Café', puntos: 100 }] };
  const sinBarra = { ...conPuntos, puntos_barra: false };
  const [barra, foto, foto2] = await Promise.all([
    marca.tiraDelNegocio(conPuntos, 40), marca.tiraDelNegocio(sinBarra, 40), marca.tiraDelNegocio(sinBarra, 90),
  ]);
  assert.ok(!barra.equals(foto));
  assert.ok(foto.equals(foto2));
  const { channels } = await require('sharp')(foto).stats();
  assert.ok(channels.every((c) => c.min === c.max), 'sin barra, la franja es un solo color');
  assert.notEqual(marca.versionTira(conPuntos), marca.versionTira(sinBarra));
});

test('promociones: precio normal y con descuento, y el carrito en un solo mensaje', () => {
  const promos = require('../src/services/promos.service');
  // Precios: en colones, la oferta más barata que el normal.
  assert.deepEqual(promos.datosPromo({ titulo: 'X', precio: '15 000', precio_oferta: '₡12.500', precio_unidad: 'por caja' }),
    { titulo: 'X', descripcion: null, inicio: null, fin: null, mensaje: null, categoria_id: null, precio: 15000, precio_oferta: 12500, precio_unidad: 'por caja' });
  assert.equal(promos.datosPromo({ titulo: 'X', precio: '' }).precio, null);
  assert.throws(() => promos.datosPromo({ titulo: 'X', precio: 'mucho' }), /colones/);
  assert.throws(() => promos.datosPromo({ titulo: 'X', precio: 0 }), /colones/);
  assert.throws(() => promos.revisarFechas({ precio: 10000, precio_oferta: 10000 }), /menor/);
  assert.doesNotThrow(() => promos.revisarFechas({ precio: null, precio_oferta: 9000 }));
  assert.equal(promos.porcentajeDescuento({ precio: 15000, precio_oferta: 12500 }), 17);
  assert.equal(promos.porcentajeDescuento({ precio_oferta: 12500 }), null);
  assert.equal(promos.precioFinal({ precio: 15000, precio_oferta: 12500 }), 12500);
  assert.equal(promos.precioFinal({ precio: 15000 }), 15000);

  // Carrito: la misma promoción dos veces se suma; una sola promoción vieja (promo_id) también sirve.
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  assert.deepEqual(promos.itemsDelPedido({ items: [{ promo_id: a, cantidad: 2 }, { promo_id: b }, { promo_id: a, cantidad: 1 }] }),
    [{ promo_id: a, cantidad: 3 }, { promo_id: b, cantidad: 1 }]);
  assert.deepEqual(promos.itemsDelPedido({ promo_id: a }), [{ promo_id: a, cantidad: 1 }]);
  assert.throws(() => promos.itemsDelPedido({ items: [] }), /al menos una/);
  assert.throws(() => promos.itemsDelPedido({ items: [{ promo_id: a, cantidad: 0 }] }), /1 a 99/);
  assert.throws(() => promos.itemsDelPedido({ items: [{ promo_id: 'x' }] }), /no se encontró/);

  // El mensaje: la lista con cantidades y precios, y el total si todas tienen precio.
  const caja = { titulo: '2x1 en cajas de 24', precio: 15000, precio_oferta: 12500, precio_unidad: 'por caja' };
  const combo = { titulo: 'Combo Fin de Año', precio_oferta: 45000 };
  const texto = promos.armarPedido([{ promo: caja, cantidad: 2 }, { promo: combo, cantidad: 1 }], { vendedor: 'Carlos', negocio: 'Pulpería La Esquina' });
  assert.equal(texto.replace(/ | /g, ' '), [
    'Hola Carlos. Le escribo de Pulpería La Esquina. Quiero pedir:',
    '• 2 × 2x1 en cajas de 24 (₡12 500 por caja)',
    '• 1 × Combo Fin de Año (₡45 000)',
    'Total aproximado: ₡70 000',
    '¿Me ayuda con el pedido?',
  ].join('\n'));
  // Sin precio en alguna, no hay total; sin vendedor ni negocio, el saludo queda corto.
  const sinTotal = promos.armarPedido([{ promo: caja, cantidad: 1 }, { promo: { titulo: 'Catálogo' }, cantidad: 3 }], {});
  assert.match(sinTotal, /^Hola\. Quiero pedir:/);
  assert.match(sinTotal, /• 3 × Catálogo\n/);
  assert.doesNotMatch(sinTotal, /Total/);
});

test('promociones: horario de pedidos en hora de Costa Rica', () => {
  const promos = require('../src/services/promos.service');
  const semana = { desde: '08:00', hasta: '17:00' };
  const h = promos.horarioPromos({ activo: true, dias: { 1: semana, 2: semana, 3: semana, 4: semana, 5: semana, 6: { desde: '08:00', hasta: '12:00' } } });
  assert.equal(promos.resumenHorario(h), 'Lun a vie, 8:00 a. m. a 5:00 p. m. · Sáb, 8:00 a. m. a 12:00 p. m.');
  const en = (iso) => promos.estadoHorario(h, new Date(iso));
  // Lunes 7 dic 2026: 9:00 CR (15:00 UTC) abierto; 7:00 CR abre hoy; 17:30 CR abre mañana.
  assert.deepEqual([en('2026-12-07T15:00:00Z').abierto, en('2026-12-07T15:00:00Z').proxima], [true, null]);
  assert.equal(en('2026-12-07T13:00:00Z').proxima, 'hoy a las 8:00 a. m.');
  assert.equal(en('2026-12-07T23:30:00Z').proxima, 'mañana a las 8:00 a. m.');
  assert.equal(en('2026-12-07T23:00:00Z').abierto, false); // 5:00 p. m. en punto ya cerró
  // Sábado 1:00 p. m. CR: abre el lunes.
  assert.equal(en('2026-12-05T19:00:00Z').proxima, 'el lunes a las 8:00 a. m.');
  // Sin horario activo: siempre se puede pedir.
  assert.equal(promos.estadoHorario({ activo: false, dias: h.dias }), null);
  assert.equal(promos.estadoHorario(null), null);
  // Validación.
  assert.throws(() => promos.horarioPromos({ activo: true, dias: {} }), /al menos un día/);
  assert.throws(() => promos.horarioPromos({ activo: true, dias: { 1: { desde: '17:00', hasta: '08:00' } } }), /lunes/);
  assert.throws(() => promos.horarioPromos({ activo: true, dias: { 2: { desde: '8am', hasta: '17:00' } } }), /martes/);
  assert.deepEqual(promos.datosAjustes({ promos_horario: null }), { promos_horario: null });
  assert.equal(promos.horaBonita('12:30'), '12:30 p. m.');
  assert.equal(promos.horaBonita('00:15'), '12:15 a. m.');
});
