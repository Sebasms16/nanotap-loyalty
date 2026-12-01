// Pruebas HTTP de la app sin base de datos: páginas, imágenes, autenticación,
// validaciones previas a la BD y manejo de errores.
require('./helpers/entorno').configurar();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const app = require('../src/app');

let servidor;
let base;

before(async () => {
  servidor = app.listen(0);
  await new Promise((r) => servidor.once('listening', r));
  base = `http://127.0.0.1:${servidor.address().port}`;
});
after(() => servidor.close());

const pedir = (ruta, opciones = {}) => fetch(`${base}${ruta}`, { redirect: 'manual', ...opciones });
const json = (cuerpo, token) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  body: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo),
});

test('salud', async () => {
  const r = await pedir('/salud');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  const contacto = await (await pedir('/api/contacto')).json();
  assert.match(contacto.correo, /@/);
  // Sin base de datos (como en estas pruebas), la salud completa avisa la falla.
  const completa = await pedir('/salud/completa');
  assert.equal(completa.status, 503);
  assert.deepEqual(await completa.json(), { ok: false, bd: false });
});

test('páginas públicas y de paneles', async () => {
  for (const ruta of ['/', '/soporte', '/podosport/inscripcion', '/podosport/consulta', '/podosport/privacidad', '/staff/login', '/staff/panel', '/operador/']) {
    const r = await pedir(ruta);
    assert.equal(r.status, 200, ruta);
    assert.match(r.headers.get('content-type'), /text\/html/, ruta);
  }
  assert.match(String((await pedir('/')).headers.get('content-security-policy')), /default-src 'self'/);
});

test('redirecciones de conveniencia', async () => {
  assert.equal((await pedir('/podosport')).headers.get('location'), '/podosport/inscripcion');
  assert.equal((await pedir('/podosport/staff')).headers.get('location'), '/staff/?negocio=podosport');
  assert.equal((await pedir('/staff/?negocio=podosport')).headers.get('location'), '/staff/login?negocio=podosport');
});

test('404 en HTML y en API', async () => {
  assert.equal((await pedir('/no/existe/aqui')).status, 404);
  const r = await pedir('/api/no-existe');
  assert.equal(r.status, 404);
  assert.equal((await r.json()).error, 'Ruta no encontrada.');
});

test('archivos estáticos y lector de QR', async () => {
  const r = await pedir('/vendor/html5-qrcode.min.js');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Html5Qrcode/);
  assert.equal((await pedir('/css/app.css')).status, 200);
});

test('imágenes generadas', async () => {
  const r = await pedir('/img/sellos.png?total=10&llenos=4&fondo=1a1a2e&sello=ffffff');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  const icono = await pedir('/img/icono.png?tam=9999');
  const png = Buffer.from(await icono.arrayBuffer());
  assert.equal(png.readUInt32BE(16), 660); // tamaño acotado
});

test('rutas de staff exigen sesión', async () => {
  assert.equal((await pedir('/api/clientes/POD-2026-AAAAAAAA')).status, 401);
  assert.equal((await pedir('/api/clientes/22222222-2222-4222-8222-222222222222/sello', { method: 'POST' })).status, 401);
  assert.equal((await pedir('/api/negocios/podosport/clientes/export')).status, 401);
  const tokenFalso = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2wiOiJzdGFmZiJ9.firma-falsa';
  assert.equal((await pedir('/api/staff/yo', { headers: { Authorization: `Bearer ${tokenFalso}` } })).status, 401);
  // Mensajes a los clientes: la página existe y la API exige sesión.
  assert.equal((await pedir('/staff/mensajes')).status, 200);
  assert.equal((await pedir('/api/staff/notificaciones')).status, 401);
  assert.equal((await pedir('/api/staff/notificaciones', json({ mensaje: 'Hola' }))).status, 401);
  assert.equal((await pedir('/api/staff/notificaciones/x', { method: 'DELETE' })).status, 401);
});

test('operador: login y validaciones de alta de negocio', async () => {
  assert.equal((await pedir('/api/negocios', json({ nombre: 'X', slug: 'x' }))).status, 401);
  assert.equal((await pedir('/api/operador/login', json({ password: 'mala' }))).status, 401);

  const login = await pedir('/api/operador/login', json({ password: 'operador-prueba' }));
  assert.equal(login.status, 200);
  const { token } = await login.json();

  const slugReservado = await pedir('/api/negocios', json({ nombre: 'API', slug: 'api' }, token));
  assert.equal(slugReservado.status, 400);
  assert.match((await slugReservado.json()).error, /slug/);

  const colorMalo = await pedir('/api/negocios', json({ nombre: 'Café', slug: 'cafe', color_primario: 'rojo' }, token));
  assert.equal(colorMalo.status, 400);

  // Subida de imágenes: exige operador y valida que sea una imagen antes de tocar la BD.
  const id = '11111111-1111-4111-8111-111111111111';
  const subir = (tok, cuerpo, tipo = 'image/png', clase = 'logo') => pedir(`/api/negocios/${id}/imagenes/${clase}`, {
    method: 'POST',
    headers: { 'Content-Type': tipo, ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: cuerpo,
  });
  assert.equal((await subir(null, 'x')).status, 401);
  const noImagen = await subir(token, 'esto no es una imagen');
  assert.equal(noImagen.status, 415);
  assert.match((await noImagen.json()).error, /imagen válida/);
  assert.equal((await subir(token, 'x', 'text/plain')).status, 415);
  assert.equal((await subir(token, 'x', 'image/png', 'otro')).status, 404);

  // Imagen propia de una estampa: exige operador y una posición de 1 a 30.
  const estampaEn = (tok, posicion, metodo = 'POST') => pedir(`/api/negocios/${id}/estampas/${posicion}`, {
    method: metodo,
    headers: { 'Content-Type': 'image/png', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
    body: metodo === 'POST' ? 'x' : undefined,
  });
  assert.equal((await estampaEn(null, 1)).status, 401);
  assert.equal((await estampaEn(null, 1, 'DELETE')).status, 401);
  assert.equal((await estampaEn(token, 31)).status, 400);
  assert.equal((await estampaEn(token, 0, 'DELETE')).status, 400);
  assert.equal((await estampaEn(token, 2)).status, 415);

  const pendientesMalo = await pedir('/api/negocios', json({ nombre: 'Café', slug: 'cafe', estampas_pendientes: 'rojo' }, token));
  assert.equal(pendientesMalo.status, 400);

  // Niveles: cada nivel pide más tarjetas que el anterior; fecha y duración válidas.
  const conNiveles = (extra) => pedir('/api/negocios', json({ nombre: 'Café', slug: 'cafe', niveles_activos: true, ...extra }, token));
  const desordenados = await conNiveles({ niveles: [{ clave: 'plata', tarjetas: 3 }, { clave: 'oro', tarjetas: 3 }] });
  assert.equal(desordenados.status, 400);
  assert.match((await desordenados.json()).error, /Oro debe pedir más tarjetas/);
  assert.equal((await conNiveles({ temporada_inicio: '2026-02-30' })).status, 400);
  assert.equal((await conNiveles({ temporada_meses: 13 })).status, 400);

  // Vista previa de estampas: con imágenes sin guardar (seguidas en el cuerpo) devuelve el PNG dibujado.
  const sharp = require('sharp');
  const cuadro = (r) => sharp({ create: { width: 300, height: 300, channels: 4, background: { r, g: 0, b: 0, alpha: 1 } } })
    .png().toBuffer();
  const [general, segunda] = await Promise.all([cuadro(200), cuadro(90)]);
  const previa = await pedir(`/api/operador/vista-previa/estampas?total=6&llenos=2&fondo=ffffff&pendientes=ocultas`
    + `&partes=sello:${general.length},2:${segunda.length}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` },
    body: Buffer.concat([general, segunda]),
  });
  assert.equal(previa.status, 200);
  assert.equal(previa.headers.get('content-type'), 'image/png');
  const incompleta = await pedir(`/api/operador/vista-previa/estampas?partes=sello:${general.length + 1}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` }, body: general,
  });
  assert.equal(incompleta.status, 400);
  assert.equal((await pedir('/api/operador/vista-previa/estampas', { method: 'POST' })).status, 401);
  assert.equal((await pedir('/img/qr-ejemplo.png')).status, 200);
  for (const wallet of ['apple', 'google']) {
    const insignia = await pedir(`/insignias/agregar-${wallet}-wallet.svg`);
    assert.equal(insignia.status, 200, wallet);
    assert.match(insignia.headers.get('content-type'), /image\/svg\+xml/);
  }

  // Reinicio por inactividad, foto de fondo y suscripción: se validan antes de tocar la BD.
  const negocioCon = (extra) => pedir('/api/negocios', json({ nombre: 'Café', slug: 'cafe', ...extra }, token));
  assert.equal((await negocioCon({ inactividad_meses: 0 })).status, 400);
  assert.equal((await negocioCon({ inactividad_meses: 37 })).status, 400);
  assert.equal((await negocioCon({ fondo_estampas_efecto: 'neon' })).status, 400);
  assert.equal((await negocioCon({ suscripcion_plan: 'mensual' })).status, 400);
  const fechaMala = await negocioCon({ suscripcion_inicio: '2026-13-01' });
  assert.equal(fechaMala.status, 400);
  assert.match((await fechaMala.json()).error, /inicio de la suscripción/);
  assert.equal((await subir(token, 'x', 'image/jpeg', 'fondo')).status, 415);

  // Vista previa con una foto de fondo sin guardar: la esquina es la foto (verde), no el color.
  const fotoVerde = await sharp({ create: { width: 900, height: 300, channels: 3, background: { r: 0, g: 200, b: 0 } } }).jpeg().toBuffer();
  const conFoto = await pedir(`/api/operador/vista-previa/estampas?total=4&llenos=1&fondo=000000&efecto=nitida&partes=fondo:${fotoVerde.length}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` },
    body: fotoVerde,
  });
  assert.equal(conFoto.status, 200);
  const esquina = await sharp(Buffer.from(await conFoto.arrayBuffer())).extract({ left: 2, top: 2, width: 1, height: 1 }).raw().toBuffer();
  assert.ok(esquina[1] > 180 && esquina[0] < 30, `esquina ${[...esquina]}`);

  // Programa de puntos: tipo, catálogo y reglas se validan antes de tocar la BD.
  assert.equal((await negocioCon({ tipo_programa: 'millas' })).status, 400);
  assert.equal((await negocioCon({ colones_por_punto: 0 })).status, 400);
  assert.equal((await negocioCon({ premios_puntos: [{ nombre: '', puntos: 10 }] })).status, 400);
  assert.equal((await negocioCon({ premios_puntos: [{ nombre: 'Café', puntos: 0 }] })).status, 400);
  assert.equal((await negocioCon({ premios_puntos: Array.from({ length: 13 }, (_, i) => ({ nombre: 'P' + i, puntos: i + 1 })) })).status, 400);
  assert.equal((await negocioCon({ puntos_espera_minutos: 2000 })).status, 400);
  const nivelesPuntos = await negocioCon({ niveles_activos: true, niveles: [{ clave: 'plata', puntos: 900 }, { clave: 'oro', puntos: 800 }] });
  assert.equal(nivelesPuntos.status, 400);
  assert.match((await nivelesPuntos.json()).error, /Oro debe pedir más puntos/);
  // Sumar y canjear puntos exige sesión de staff (el token de operador no sirve).
  const cid = '22222222-2222-4222-8222-222222222222';
  assert.equal((await pedir(`/api/clientes/${cid}/puntos`, json({ monto: 5000 }))).status, 401);
  assert.equal((await pedir(`/api/clientes/${cid}/canje-puntos`, json({ premio_id: 'x' }, token))).status, 401);

  // Cashback: el % y el saldo mínimo se validan antes de tocar la BD; usar saldo exige staff.
  assert.equal((await negocioCon({ cashback_porcentaje: 0.2 })).status, 400);
  assert.equal((await negocioCon({ cashback_porcentaje: 60 })).status, 400);
  assert.equal((await negocioCon({ cashback_porcentaje: 2.55 })).status, 400); // un decimal como máximo
  assert.equal((await negocioCon({ cashback_minimo: 0 })).status, 400);
  assert.equal((await negocioCon({ sorpresas_probabilidad: 60 })).status, 400);
  assert.equal((await negocioCon({ sorpresas_premios: ['x'.repeat(61)] })).status, 400);
  assert.match((await (await negocioCon({ sorpresas_activas: true, sorpresas_premios: [] })).json()).error, /al menos un premio sorpresa/);
  const nivelesCompras = await negocioCon({ niveles_activos: true, niveles: [{ clave: 'plata', compras: 90000 }, { clave: 'oro', compras: 80000 }] });
  assert.match((await nivelesCompras.json()).error, /Oro debe pedir más compras/);
  assert.equal((await pedir(`/api/clientes/${cid}/usar-saldo`, json({ monto: 500 }, token))).status, 401);
  assert.equal((await pedir(`/api/clientes/${cid}/sorpresas/${cid}/entregar`, json({}, token))).status, 401);
  // Vista previa de una tarjeta de cashback: el porcentaje escrito sobre el color (o la foto).
  const previaCashback = await pedir('/api/operador/vista-previa/estampas?tipo=cashback&porcentaje=2.5&fondo=000000', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` }, body: Buffer.alloc(0),
  });
  assert.equal(previaCashback.status, 200);
  const previaPortada = await pedir('/api/operador/vista-previa/estampas?tipo=cashback&texto=0&fondo=000000', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` }, body: Buffer.alloc(0),
  });
  assert.equal(previaPortada.status, 200);

  // Un token de operador no sirve como staff.
  assert.equal((await pedir('/api/staff/yo', { headers: { Authorization: `Bearer ${token}` } })).status, 401);
});

test('Apple web service rechaza passTypeIdentifier ajeno', async () => {
  const r = await pedir('/api/wallet/apple/v1/devices/abc/registrations/pass.otro.tipo/serial', json({ pushToken: 'x' }));
  assert.equal(r.status, 404);
  assert.equal((await pedir('/api/wallet/apple/v1/log', json({ logs: ['prueba'] }))).status, 200);
});

test('análisis: exige sesión y el rol se valida', async () => {
  assert.equal((await pedir('/api/staff/analisis')).status, 401);
  assert.equal((await pedir('/api/operador/analisis')).status, 401);
  assert.equal((await pedir('/api/operador/negocios/11111111-1111-4111-8111-111111111111/analisis')).status, 401);
  assert.equal((await pedir('/staff/analisis')).status, 200);

  const login = await pedir('/api/operador/login', json({ password: process.env.OPERADOR_PASSWORD }));
  const { token } = await login.json();
  const id = '11111111-1111-4111-8111-111111111111';
  const crear = await pedir(`/api/negocios/${id}/staff`, json({ usuario: 'x', password: '12345678', rol: 'jefe' }, token));
  assert.equal(crear.status, 400);
  const cambiar = await pedir(`/api/staff/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ rol: 'jefe' }),
  });
  assert.equal(cambiar.status, 400);
  assert.equal((await pedir(`/api/operador/negocios/no-es-uuid/analisis`, { headers: { Authorization: `Bearer ${token}` } })).status, 404);
});

test('login sin cuerpo responde 401, no 500', async () => {
  assert.equal((await pedir('/api/operador/login', { method: 'POST' })).status, 401);
  assert.equal((await pedir('/api/staff/login', { method: 'POST' })).status, 401);
});

test('JSON inválido devuelve 400 en español', async () => {
  const r = await pedir('/api/operador/login', json('{no es json'));
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /JSON/);
});

test('si la base de datos falla, el error es genérico y en español', async () => {
  const r = await pedir('/api/negocios/podosport');
  assert.equal(r.status, 500);
  assert.equal((await r.json()).error, 'Ocurrió un error inesperado. Intente de nuevo.');
});

test('enlace a la tarjeta: un token mal formado se rechaza sin tocar la base de datos', async () => {
  for (const cuerpo of [{}, { token: 'corto' }, { token: 'x'.repeat(42) + '!' }, { token: 123 }]) {
    const r = await pedir('/api/negocios/podosport/tarjeta', json(cuerpo));
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /enlace no es válido/);
  }
});

test('insignias de nivel para las páginas', async () => {
  const r = await pedir('/img/insignias/diamante.svg');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(await r.text(), /^<svg/);
  assert.equal((await pedir('/img/insignias/platino.svg')).status, 404);
  assert.equal((await pedir('/img/insignias/oro.png')).status, 404);
});

test('operador: temporada festiva y prueba gratuita (validaciones e imágenes)', async () => {
  const { token } = await (await pedir('/api/operador/login', json({ password: 'operador-prueba' }))).json();
  const alta = (extra) => pedir('/api/negocios', json({ nombre: 'Café', slug: 'cafe', ...extra }, token));
  assert.match((await (await alta({ festivo: 'carnaval' })).json()).error, /temporada festiva no es válida/);
  assert.equal((await alta({ festivo: 'navidad', festivo_inicio: '2026-13-01' })).status, 400);
  assert.match((await (await alta({ festivo: 'navidad', festivo_inicio: '2026-12-10', festivo_fin: '2026-12-01' })).json()).error,
    /terminar después/);
  assert.equal((await alta({ prueba_dias: 0 })).status, 400);
  assert.equal((await alta({ prueba_dias: 91 })).status, 400);

  // Catálogo de festividades (con sus fechas sugeridas) y sus imágenes.
  assert.equal((await pedir('/api/operador/festivos')).status, 401);
  const catalogo = await (await pedir('/api/operador/festivos', { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.ok(catalogo.festivos.some((f) => f.clave === 'navidad' && f.sugerencia.inicio.endsWith('-12-01')));
  const sello = await pedir('/img/festivos/navidad/sello.png');
  assert.equal(sello.status, 200);
  assert.equal(sello.headers.get('content-type'), 'image/png');
  assert.equal((await pedir('/img/festivos/carnaval/sello.png')).status, 404);
  assert.equal((await pedir('/img/festivos/navidad/logo.png')).status, 404);

  // Imágenes propias de una festividad: exigen operador, festividad y tipo válidos, y una imagen.
  const id = '11111111-1111-4111-8111-111111111111';
  const festiva = (tok, clave, tipo) => pedir(`/api/negocios/${id}/festivos/${clave}/${tipo}`, {
    method: 'POST', headers: { 'Content-Type': 'image/png', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: 'x',
  });
  assert.equal((await festiva(null, 'navidad', 'logo')).status, 401);
  assert.equal((await festiva(token, 'carnaval', 'logo')).status, 404);
  assert.equal((await festiva(token, 'navidad', 'final')).status, 404);
  assert.equal((await festiva(token, 'navidad', 'sello')).status, 415);

  // Vista previa con la festividad: el PNG cambia respecto de la tarjeta normal.
  const previa = async (extra) => {
    const r = await pedir(`/api/operador/vista-previa/estampas?total=6&llenos=2&fondo=1a1a2e${extra}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body: '',
    });
    assert.equal(r.status, 200);
    return Buffer.from(await r.arrayBuffer());
  };
  const [normal, navidad] = await Promise.all([previa(''), previa('&festivo=navidad&festivo_colores=1')]);
  assert.ok(!normal.equals(navidad));
});

test('ruta de emprendedores: exige sesión y valida antes de tocar la base de datos', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  // Poner la estampa del puesto y el resumen del organizador exigen sesión de staff.
  assert.equal((await pedir('/api/clientes/22222222-2222-4222-8222-222222222222/parada', { method: 'POST' })).status, 401);
  assert.equal((await pedir('/api/staff/ruta')).status, 401);
  // Los puestos solo los maneja el operador.
  assert.equal((await pedir(`/api/negocios/${id}/paradas`, json({ nombre: 'Pulseras X' }))).status, 401);
  const { token } = await (await pedir('/api/operador/login', json({ password: 'operador-prueba' }))).json();
  const auth = { Authorization: `Bearer ${token}` };
  assert.equal((await pedir(`/api/negocios/${id}/paradas/no-es-id`, { method: 'DELETE', headers: auth })).status, 404);
  assert.equal((await pedir(`/api/negocios/${id}/paradas/aaaa0001/logo`, { method: 'POST', headers: { ...auth, 'Content-Type': 'image/png' } })).status, 415);
  assert.equal((await pedir('/api/negocios/no-uuid/paradas', json({ nombre: 'X' }, token))).status, 404);
  // El tipo de programa acepta la ruta (y sigue rechazando lo desconocido).
  assert.match((await (await pedir('/api/negocios', json({ nombre: 'Café', slug: 'cafe', tipo_programa: 'rifa' }, token))).json()).error,
    /estampas, puntos, cashback o ruta/);
});

test('promociones: la página existe y la administración exige sesión', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const pagina = await pedir('/celicsa/promos');
  assert.equal(pagina.status, 200);
  assert.match(await pagina.text(), /promos\.js/);
  // Sin sesión, nada de la administración responde.
  for (const ruta of ['', '/analisis', '/pedidos', '/pedidos.csv', '/enlace?o=nfc']) {
    assert.equal((await pedir(`/api/promos/admin/${id}${ruta}`)).status, 401, ruta);
  }
  assert.equal((await pedir(`/api/promos/admin/${id}/promos`, json({ titulo: '2x1' }))).status, 401);
  assert.equal((await pedir(`/api/promos/admin/${id}/vendedores`, json({ nombre: 'Carlos', telefono: '88887777' }))).status, 401);
  // Con sesión de operador, el id se valida antes de tocar la base de datos.
  const { token } = await (await pedir('/api/operador/login', json({ password: 'operador-prueba' }))).json();
  assert.equal((await pedir('/api/promos/admin/no-uuid', { headers: { Authorization: `Bearer ${token}` } })).status, 404);
});

test('puntos para empresas: importar y anular exigen sesión', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const cliente = '22222222-2222-4222-8222-222222222222';
  assert.equal((await pedir('/staff/importar')).status, 200);
  assert.equal((await pedir(`/api/puntos/${id}/importar/compras?probar=1`, { method: 'POST', body: 'a,b' })).status, 401);
  assert.equal((await pedir(`/api/puntos/${id}/importaciones`)).status, 401);
  assert.equal((await pedir(`/api/clientes/${cliente}/compras`)).status, 401);
  assert.equal((await pedir(`/api/clientes/${cliente}/compras/${cliente}/anular`, json({ motivo: 'x' }))).status, 401);
  const { token } = await (await pedir('/api/operador/login', json({ password: 'operador-prueba' }))).json();
  assert.equal((await pedir('/api/puntos/no-uuid/importaciones', { headers: { Authorization: `Bearer ${token}` } })).status, 404);
});

test('tarjetas NFC: un enlace mal formado muestra "no está activa"; la administración es solo del operador', async () => {
  const r = await pedir('/t/no-vale');
  assert.equal(r.status, 404);
  assert.match(await r.text(), /no está activa/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const id = '11111111-1111-4111-8111-111111111111';
  assert.equal((await pedir(`/api/nfc/${id}`)).status, 401);
  assert.equal((await pedir(`/api/nfc/${id}/tarjetas`, json({ nombre: 'Mostrador', destino_tipo: 'lealtad' }))).status, 401);
  const { token } = await (await pedir('/api/operador/login', json({ password: 'operador-prueba' }))).json();
  assert.equal((await pedir('/api/nfc/no-uuid', { headers: { Authorization: `Bearer ${token}` } })).status, 404);
});

test('quitar estampas, puntos o saldo exige sesión de staff', async () => {
  const cliente = '22222222-2222-4222-8222-222222222222';
  assert.equal((await pedir(`/api/clientes/${cliente}/quitar`, json({ cantidad: 1, motivo: 'error' }))).status, 401);
  assert.equal((await pedir('/api/clientes/no-uuid/quitar', json({ cantidad: 1, motivo: 'error' }))).status, 401);
});

test('promociones: las categorías se administran con sesión', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.equal((await pedir(`/api/promos/admin/${id}/categorias`, json({ nombre: 'Cervezas' }))).status, 401);
  assert.equal((await pedir(`/api/promos/admin/${id}/categorias-orden`, json({ ids: [] }))).status, 401);
  assert.equal((await pedir(`/api/promos/admin/${id}/categorias/${id}`, { method: 'DELETE' })).status, 401);
});
