// Ejecuta schema.sql en un Postgres embebido (PGlite) y prueba las funciones
// de sellos/canjes: atomicidad, aislamiento por negocio y "restar, no resetear".
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let db;
let negocioA;
let negocioB;
let cliente;

before(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  db = new PGlite();
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8');
  await db.exec(sql);
  await db.exec(sql); // debe ser re-ejecutable

  negocioA = (await db.query(
    `insert into negocios (nombre, slug, sellos_para_premio) values ('Café A', 'cafe-a', 3) returning id`
  )).rows[0].id;
  negocioB = (await db.query(
    `insert into negocios (nombre, slug) values ('Café B', 'cafe-b') returning id`
  )).rows[0].id;
  cliente = (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr, acepto_terminos)
     values ($1, 'Ana', '88887777', 'ana@example.com', 'CAF-2026-AAAAAAAA', true) returning id`,
    [negocioA]
  )).rows[0].id;
  await db.query(
    `insert into wallet_passes (cliente_id, plataforma, serial_number, ultima_actualizacion)
     values ($1, 'apple', 'serial-1', now() - interval '1 day')`,
    [cliente]
  );
});

async function rpc(fn, clienteId, negocioId) {
  const r = await db.query(`select ${fn}($1, $2, null) as r`, [clienteId, negocioId]);
  return r.rows[0].r;
}

test('sumar_sello incrementa, registra evento y marca el pass como modificado', async () => {
  const r = await rpc('sumar_sello', cliente, negocioA);
  assert.equal(r.sellos_actuales, 1);
  assert.equal(r.premio_disponible, false);
  const eventos = await db.query(`select tipo from sellos_eventos where cliente_id = $1`, [cliente]);
  assert.deepEqual(eventos.rows.map((e) => e.tipo), ['sello']);
  const pass = await db.query(
    `select ultima_actualizacion > now() - interval '1 minute' as reciente from wallet_passes where cliente_id = $1`,
    [cliente]
  );
  assert.equal(pass.rows[0].reciente, true);
});

test('sumar_sello rechaza clientes de otro negocio', async () => {
  await assert.rejects(rpc('sumar_sello', cliente, negocioB), /cliente_de_otro_negocio/);
});

test('canjear_premio exige sellos suficientes', async () => {
  await assert.rejects(rpc('canjear_premio', cliente, negocioA), /sellos_insuficientes/);
});

test('canjear_premio resta el umbral sin perder sellos extra', async () => {
  for (let i = 0; i < 3; i++) await rpc('sumar_sello', cliente, negocioA); // total 4, meta 3
  const r = await rpc('canjear_premio', cliente, negocioA);
  assert.equal(r.sellos_actuales, 1);
  assert.equal(r.premios_canjeados, 1);
  const canjes = await db.query(
    `select count(*)::int as n from sellos_eventos where cliente_id = $1 and tipo = 'canje'`,
    [cliente]
  );
  assert.equal(canjes.rows[0].n, 1);
});

test('negocio inactivo no puede sumar sellos', async () => {
  await db.query(`update negocios set activo = false where id = $1`, [negocioA]);
  await assert.rejects(rpc('sumar_sello', cliente, negocioA), /negocio_inactivo/);
  await db.query(`update negocios set activo = true where id = $1`, [negocioA]);
});

test('cliente inexistente', async () => {
  await assert.rejects(
    rpc('sumar_sello', '00000000-0000-0000-0000-000000000000', negocioA),
    /cliente_no_encontrado/
  );
});

test('encolar_sync_negocio encola los passes del negocio', async () => {
  const r = await db.query(`select encolar_sync_negocio($1) as n`, [negocioA]);
  assert.equal(r.rows[0].n, 1);
  await db.query(`select encolar_sync_negocio($1)`, [negocioA]); // upsert, sin duplicar
  const cola = await db.query(`select count(*)::int as n from wallet_sync_pendientes`);
  assert.equal(cola.rows[0].n, 1);
});

test('vista negocios_resumen cuenta clientes', async () => {
  const r = await db.query(`select slug, total_clientes from negocios_resumen order by slug`);
  assert.deepEqual(r.rows, [
    { slug: 'cafe-a', total_clientes: 1 },
    { slug: 'cafe-b', total_clientes: 0 },
  ]);
});

test('análisis del negocio: cifras, serie, horarios, personas y aislamiento', async () => {
  const neg = (await db.query(
    `insert into negocios (nombre, slug, sellos_para_premio) values ('Pan C', 'pan-c', 3) returning id`
  )).rows[0].id;
  const ana = (await db.query(
    `insert into staff (negocio_id, usuario, password_hash, nombre, rol) values ($1, 'ana', 'x', 'Ana', 'administrador') returning id`,
    [neg]
  )).rows[0].id;
  const nuevo = (await db.query(
    `insert into clientes (negocio_id, nombre, primer_apellido, telefono, correo, codigo_qr, creado_en, fecha_nacimiento)
     values ($1, 'Luis', 'Mora', '81111111', 'l@x.com', 'PAN-1', now() - interval '3 days',
             make_date(1990, extract(month from now() at time zone 'America/Costa_Rica')::int, 5)) returning id`,
    [neg]
  )).rows[0].id;
  const viejo = (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr, creado_en, sellos_actuales)
     values ($1, 'Eva', '82222222', 'e@x.com', 'PAN-2', now() - interval '80 days', 2) returning id`,
    [neg]
  )).rows[0].id;
  await db.query(
    `insert into sellos_eventos (cliente_id, staff_id, tipo, creado_en) values
       ($1, $2, 'sello', now() - interval '2 days'), ($1, $2, 'sello', now() - interval '1 day'),
       ($1, $2, 'canje', now() - interval '1 day'), ($3, $2, 'sello', now() - interval '60 days')`,
    [nuevo, ana, viejo]
  );

  const r = (await db.query(
    `select analisis_negocio($1, now() - interval '30 days', now(), 'day', now() - interval '10 days', now() + interval '80 days') as r`,
    [neg]
  )).rows[0].r;
  assert.deepEqual(
    { ...r.resumen, iphone: undefined },
    { clientes_total: 2, clientes_nuevos: 1, clientes_activos: 1, recurrentes: 1, sellos: 2, canjes: 1,
      premios_pendientes: 0, sin_volver: 0, iphone: undefined }
  );
  assert.equal(r.serie.length, 31); // un punto por día, aunque no haya movimiento
  assert.equal(r.serie.reduce((t, p) => t + p.sellos, 0), 2);
  assert.equal(r.horario.reduce((t, h) => t + h.sellos, 0), 2);
  assert.deepEqual(r.staff, [{ nombre: 'Ana', usuario: 'ana', sellos: 2, canjes: 1, monto: 0 }]);
  assert.deepEqual(r.mejores.map((c) => [c.nombre, c.sellos]), [['Luis Mora', 2]]);
  assert.deepEqual(r.en_riesgo.map((c) => c.nombre), ['Eva']); // último sello hace 60 días
  assert.deepEqual(r.cumpleanos.map((c) => [c.nombre, c.dia]), [['Luis Mora', 5]]);
  assert.deepEqual(r.niveles, [{ canjes: 0, clientes: 1 }, { canjes: 1, clientes: 1 }]);
  // Solo cuenta sus propios clientes (los de Café A no aparecen).
  assert.ok(!r.mejores.some((c) => c.telefono === '88887777'));

  const o = (await db.query(`select analisis_operador(now() - interval '30 days', now(), 'week') as r`)).rows[0].r;
  const pan = o.negocios.find((n) => n.slug === 'pan-c');
  assert.equal(pan.sellos, 2);
  assert.equal(pan.clientes, 2);
  assert.ok(o.resumen.sellos >= 2);
  assert.equal(o.resumen.negocios, (await db.query(`select count(*)::int n from negocios`)).rows[0].n);
});

test('reiniciar_inactivos: vuelve a cero a quien no viene, respeta a los demás y encola su tarjeta', async () => {
  const negocio = (await db.query(
    `insert into negocios (nombre, slug, sellos_para_premio, inactividad_meses) values ('Café C', 'cafe-c', 5, 1) returning id`
  )).rows[0].id;
  const nuevo = async (negocioId, telefono, sellos, dias) => (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr, sellos_actuales, ultima_actividad)
     values ($1, 'X', $2, 'x@example.com', $3, $4, now() - make_interval(days => $5::int)) returning id`,
    [negocioId, telefono, `CAF-2026-${telefono}`, sellos, dias]
  )).rows[0].id;
  const ausente = await nuevo(negocio, '11110001', 3, 45);
  const reciente = await nuevo(negocio, '11110002', 3, 10);
  const enCero = await nuevo(negocio, '11110003', 0, 90);
  const sinReinicio = await nuevo(negocioB, '11110004', 2, 400); // su negocio no lo usa
  await db.query(`insert into wallet_passes (cliente_id, plataforma, serial_number) values ($1, 'apple', 'serial-ausente')`, [ausente]);

  assert.equal((await db.query('select reiniciar_inactivos() as n')).rows[0].n, 1);
  const sellos = async (id) => (await db.query('select sellos_actuales from clientes where id = $1', [id])).rows[0].sellos_actuales;
  assert.equal(await sellos(ausente), 0);
  assert.equal(await sellos(reciente), 3);
  assert.equal(await sellos(enCero), 0);
  assert.equal(await sellos(sinReinicio), 2);
  const eventos = await db.query('select cliente_id, tipo from sellos_eventos where tipo = $1', ['reinicio']);
  assert.deepEqual(eventos.rows, [{ cliente_id: ausente, tipo: 'reinicio' }]);
  const cola = await db.query('select plataforma from wallet_sync_pendientes where cliente_id = $1', [ausente]);
  assert.deepEqual(cola.rows, [{ plataforma: 'apple' }]);
  assert.equal((await db.query('select reiniciar_inactivos() as n')).rows[0].n, 0); // ya está en cero

  // Un sello cuenta como actividad: vuelve a empezar el plazo.
  await rpc('sumar_sello', ausente, negocio);
  const actividad = await db.query(
    `select ultima_actividad > now() - interval '1 minute' as reciente from clientes where id = $1`, [ausente]
  );
  assert.equal(actividad.rows[0].reciente, true);
});

test('el plazo de inactividad guardado en días se pasa a meses al volver a correr el esquema', async () => {
  await db.exec('alter table negocios add column inactividad_dias integer');
  await db.query(`update negocios set inactividad_dias = 730, inactividad_meses = null where slug = 'cafe-b'`);
  await db.exec(fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8'));
  const r = await db.query(`select inactividad_meses from negocios_resumen where slug = 'cafe-b'`);
  assert.equal(r.rows[0].inactividad_meses, 24);
  const columna = await db.query(
    `select 1 from information_schema.columns where table_name = 'negocios' and column_name = 'inactividad_dias'`
  );
  assert.equal(columna.rows.length, 0);
});

test('programa de puntos: monto → puntos, factura única, tope, espera, canje del catálogo y aislamiento', async () => {
  const negocio = (await db.query(
    `insert into negocios (nombre, slug, tipo_programa, colones_por_punto, puntos_tope_compra, premios_puntos)
     values ('Tienda P', 'tienda-p', 'puntos', 1000, 50000,
             '[{"id":"cafe","nombre":"Café","puntos":5},{"id":"postre","nombre":"Postre","puntos":40}]') returning id`
  )).rows[0].id;
  const cli = (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr) values ($1, 'Pía', '22220001', 'p@example.com', 'TIE-2026-PPPP') returning id`,
    [negocio]
  )).rows[0].id;
  const sumar = async (monto, factura = null, sinTope = false) =>
    (await db.query('select sumar_puntos($1, $2, null, $3, $4, $5) as r', [cli, negocio, monto, factura, sinTope])).rows[0].r;
  const canjear = async (premio) => (await db.query('select canjear_puntos($1, $2, null, $3) as r', [cli, negocio, premio])).rows[0].r;

  const r = await sumar(12500, ' fe-001 ');
  assert.deepEqual([r.puntos_sumados, r.puntos_actuales], [12, 12]); // ₡12 500 → 12 puntos (hacia abajo)
  await assert.rejects(sumar(3000, 'FE-001'), /factura_repetida/);   // misma factura, aunque cambie el formato
  await assert.rejects(sumar(500), /monto_insuficiente/);
  await assert.rejects(sumar(0), /monto_invalido/);
  await assert.rejects(sumar(60000), /monto_sobre_tope/);            // sobre el tope: solo un administrador
  assert.equal((await sumar(60000, null, true)).puntos_actuales, 72);

  await db.query('update negocios set puntos_espera_minutos = 10, puntos_factura_obligatoria = true where id = $1', [negocio]);
  await assert.rejects(sumar(2000, 'FE-777'), /compra_muy_seguida/);
  await db.query(`update sellos_eventos set creado_en = now() - interval '1 hour' where cliente_id = $1`, [cli]);
  await assert.rejects(sumar(2000), /factura_requerida/);
  assert.equal((await sumar(2000, 'FE-777')).puntos_actuales, 74);

  const canje = await canjear('postre');
  assert.deepEqual([canje.puntos_actuales, canje.premio, canje.puntos_usados], [34, 'Postre', 40]);
  await assert.rejects(canjear('no-existe'), /premio_no_encontrado/);
  await assert.rejects(canjear('postre'), /puntos_insuficientes/);

  // Un negocio de puntos no acepta estampas, y uno de estampas no acepta puntos.
  await assert.rejects(db.query('select sumar_sello($1, $2, null)', [cli, negocio]), /programa_de_puntos/);
  await assert.rejects(db.query('select sumar_puntos($1, $2, null, 5000)', [cliente, negocioA]), /programa_de_estampas/);
  // Otro negocio no puede tocar a este cliente.
  await assert.rejects(db.query('select sumar_puntos($1, $2, null, 5000)', [cli, negocioB]), /cliente_de_otro_negocio/);

  const ganados = (await db.query(`select puntos_ganados($1, now() - interval '1 day', now() + interval '1 minute') as n`, [cli])).rows[0].n;
  assert.equal(ganados, 74); // los canjes no restan a lo ganado en la temporada
  const historial = await db.query(`select tipo, cantidad, monto, factura, premio from sellos_eventos where cliente_id = $1 order by creado_en, tipo`, [cli]);
  assert.deepEqual(historial.rows.map((e) => e.tipo).sort(), ['canje_puntos', 'puntos', 'puntos', 'puntos']);
  assert.ok(historial.rows.some((e) => e.factura === 'FE-001' && e.monto === 12500 && e.cantidad === 12));
});

test('programa de cashback: % de la compra como saldo, mínimo para usarlo, uso parcial y aislamiento', async () => {
  const negocio = (await db.query(
    `insert into negocios (nombre, slug, tipo_programa, cashback_porcentaje, cashback_minimo)
     values ('Tienda C', 'tienda-c', 'cashback', 2.5, 1000) returning id`
  )).rows[0].id;
  const cli = (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr) values ($1, 'Caro', '22220002', 'c@example.com', 'TIE-2026-CCCC') returning id`,
    [negocio]
  )).rows[0].id;
  const sumar = async (monto, factura = null) =>
    (await db.query('select sumar_puntos($1, $2, null, $3, $4) as r', [cli, negocio, monto, factura])).rows[0].r;
  const usar = async (monto, clienteId = cli, negocioId = negocio) =>
    (await db.query('select usar_cashback($1, $2, null, $3) as r', [clienteId, negocioId, monto])).rows[0].r;

  const r = await sumar(12999, 'F-1');
  assert.deepEqual([r.puntos_sumados, r.puntos_actuales], [324, 324]); // 2,5 % de ₡12 999 = ₡324,97 → ₡324
  await assert.rejects(sumar(30), /monto_sin_cashback/);                 // ₡0,75 no alcanza para ₡1
  await assert.rejects(sumar(5000, 'f-1'), /factura_repetida/);          // las reglas de compra son las mismas de los puntos
  await assert.rejects(usar(100), /saldo_bajo_minimo/);                  // ₡324 todavía no llega al mínimo de ₡1 000

  await sumar(40000); // + ₡1 000
  const uso = await usar(500);
  assert.deepEqual([uso.usado, uso.puntos_actuales, uso.premios_canjeados], [500, 824, 1]);
  await assert.rejects(usar(100), /saldo_bajo_minimo/);                  // bajó del mínimo: tiene que volver a llegar
  await db.query('update negocios set cashback_minimo = null where id = $1', [negocio]);
  await assert.rejects(usar(900), /saldo_insuficiente/);                 // nunca más de lo que tiene
  await assert.rejects(usar(0), /monto_invalido/);
  assert.equal((await usar(824)).puntos_actuales, 0);

  // Cashback no acepta estampas ni catálogo; puntos y estampas no aceptan usar saldo; otro negocio no toca al cliente.
  await assert.rejects(db.query('select sumar_sello($1, $2, null)', [cli, negocio]), /programa_de_puntos/);
  await assert.rejects(db.query(`select canjear_puntos($1, $2, null, 'x')`, [cli, negocio]), /programa_sin_catalogo/);
  await assert.rejects(usar(10, cliente, negocioA), /programa_sin_cashback/);
  await assert.rejects(usar(10, cli, negocioB), /cliente_de_otro_negocio/);

  const comprado = (await db.query(`select compras_en_rango($1, now() - interval '1 day', now() + interval '1 minute') as n`, [cli])).rows[0].n;
  assert.equal(Number(comprado), 52999); // para los niveles: lo comprado, sin restar lo usado
  const usos = await db.query(`select cantidad, monto, premio from sellos_eventos where cliente_id = $1 and tipo = 'canje_puntos' order by creado_en`, [cli]);
  assert.deepEqual(usos.rows.map((e) => [e.cantidad, e.monto]), [[-500, 500], [-824, 824]]);
  await assert.rejects(db.query(`update negocios set cashback_porcentaje = 60 where id = $1`, [negocio]), /check/);
});

test('enlaces a la tarjeta: token único y se borran con el cliente', async () => {
  const id = (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr) values ($1, 'Eli', '22220003', 'e@example.com', 'CAF-2026-EEEE') returning id`,
    [negocioA]
  )).rows[0].id;
  const enlace = `insert into enlaces_tarjeta (cliente_id, token_hash, expira_en) values ($1, $2, now() + interval '1 day')`;
  await db.query(enlace, [id, 'hash-1']);
  await assert.rejects(db.query(enlace, [id, 'hash-1'])); // el mismo token no puede repetirse
  await db.query('delete from clientes where id = $1', [id]);
  assert.equal((await db.query('select count(*)::int n from enlaces_tarjeta')).rows[0].n, 0);
});

test('premios sorpresa: al azar, nunca al completar, uno por tarjeta, tope al mes y entrega', async () => {
  await db.query('select setseed(0.42)'); // el azar de random() se repite igual en cada corrida
  const n = (await db.query(
    `insert into negocios (nombre, slug, sellos_para_premio, sorpresas_activas, sorpresas_probabilidad, sorpresas_premios)
     values ('Sorpresas', 'sorpresas', 5, true, 50, '["Café gratis", "Postre"]') returning id`)).rows[0].id;
  const nuevo = async (tel) => (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr) values ($1, 'S', $2, 's@example.com', $3) returning id`,
    [n, tel, `SOR-${tel}`])).rows[0].id;
  const sello = async (c) => (await db.query('select sumar_sello($1, $2, null) r', [c, n])).rows[0].r;
  const canje = (c) => db.query('select canjear_premio($1, $2, null)', [c, n]);

  // Varias tarjetas completas: como mucho una sorpresa por tarjeta y nunca en la 5.ª estampa.
  const c = await nuevo('33330001');
  let total = 0;
  for (let tarjeta = 0; tarjeta < 6; tarjeta++) {
    const enEsta = [];
    for (let i = 0; i < 5; i++) {
      const r = await sello(c);
      if (r.sorpresa) enEsta.push(r.sorpresa);
    }
    assert.ok(enEsta.length <= 1, 'máximo una por tarjeta');
    assert.ok(enEsta.every((s) => s.estampa < 5 && ['Café gratis', 'Postre'].includes(s.premio)));
    total += enEsta.length;
    await canje(c);
  }
  assert.ok(total >= 1, 'con 50 % salió al menos una');
  const pendientes = (await db.query(
    'select id, premio from premios_sorpresa where cliente_id = $1 and entregado_en is null order by creado_en', [c])).rows;
  assert.equal(pendientes.length, total);
  assert.equal((await db.query('select sorpresa_pendiente from clientes where id = $1', [c])).rows[0].sorpresa_pendiente,
    pendientes.at(-1).premio); // la más reciente, para la tarjeta

  // Entrega: otro negocio no puede, y dos veces tampoco.
  await assert.rejects(db.query('select entregar_sorpresa($1, $2, null)', [pendientes[0].id, negocioB]), /cliente_de_otro_negocio/);
  await db.query('select entregar_sorpresa($1, $2, null)', [pendientes[0].id, n]);
  await assert.rejects(db.query('select entregar_sorpresa($1, $2, null)', [pendientes[0].id, n]), /sorpresa_ya_entregada/);
  for (const p of pendientes.slice(1)) await db.query('select entregar_sorpresa($1, $2, null)', [p.id, n]);
  assert.equal((await db.query('select sorpresa_pendiente from clientes where id = $1', [c])).rows[0].sorpresa_pendiente, null);

  // Tope del mes: con el tope ya alcanzado no sale ninguna más, aunque la probabilidad sea alta.
  await db.query('update negocios set sorpresas_tope_mes = $2 where id = $1', [n, total]);
  const otro = await nuevo('33330002');
  for (let i = 0; i < 4; i++) assert.equal((await sello(otro)).sorpresa, null);

  // Desactivadas: nunca.
  await db.query('update negocios set sorpresas_tope_mes = null, sorpresas_activas = false where id = $1', [n]);
  const tercero = await nuevo('33330003');
  for (let i = 0; i < 4; i++) assert.equal((await sello(tercero)).sorpresa, null);
});

test('estampa sorpresa: se recuerda la posición y se borra al canjear', async () => {
  await db.query('select setseed(0.1)');
  const n = (await db.query(
    `insert into negocios (nombre, slug, sellos_para_premio, sorpresas_activas, sorpresas_probabilidad, sorpresas_premios)
     values ('Pos', 'pos', 30, true, 50, '["Regalo"]') returning id`)).rows[0].id;
  const c = (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr) values ($1, 'P', '44440001', 'p@example.com', 'POS-1') returning id`,
    [n])).rows[0].id;
  let sorpresa = null;
  for (let i = 0; i < 20 && !sorpresa; i++) sorpresa = (await db.query('select sumar_sello($1, $2, null) r', [c, n])).rows[0].r.sorpresa;
  assert.ok(sorpresa, 'con 50 % y 20 estampas salió');
  assert.equal((await db.query('select sorpresa_estampa from clientes where id = $1', [c])).rows[0].sorpresa_estampa, sorpresa.estampa);
  await db.query('update clientes set sellos_actuales = 30 where id = $1', [c]);
  await db.query('select canjear_premio($1, $2, null)', [c, n]);
  assert.equal((await db.query('select sorpresa_estampa from clientes where id = $1', [c])).rows[0].sorpresa_estampa, null);
});

test('mensajes a los clientes: hay que activarlos, 4 al mes, uno por día y los cancelados no cuentan', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug) values ('Mensajes', 'mensajes') returning id`)).rows[0].id;
  const crear = async (cuando, mensaje = 'Hola') => (await db.query(
    'select crear_notificacion($1, null, $2, $3, $4::timestamptz, 4) as r', [n, 'Título', mensaje, cuando])).rows[0].r;
  assert.equal((await crear('2030-12-01T15:00:00Z')).error, 'no_activas');
  await db.query('update negocios set notificaciones_activas = true where id = $1', [n]);

  // Diciembre en Costa Rica (UTC-6): el 1 a las 00:30 CR es el 1 a las 06:30 UTC.
  const primera = await crear('2030-12-01T06:30:00Z');
  assert.equal(primera.ok, true);
  assert.equal((await crear('2030-12-01T20:00:00Z')).error, 'mismo_dia', 'otro el mismo día (en Costa Rica)');
  for (const dia of ['05', '10', '20']) assert.equal((await crear(`2030-12-${dia}T15:00:00Z`)).ok, true);
  assert.equal((await crear('2030-12-28T15:00:00Z')).error, 'tope_mes');
  // El 30 de noviembre a las 23:00 en Costa Rica cuenta para noviembre, no para diciembre.
  assert.equal((await crear('2030-12-01T05:00:00Z')).ok, true);
  // Cancelar uno libera el cupo.
  await db.query(`update notificaciones set estado = 'cancelada' where id = $1`, [primera.id]);
  assert.equal((await crear('2030-12-28T15:00:00Z')).ok, true);

  // El worker toma solo las que ya toca enviar, y una sola vez.
  await db.query(`update notificaciones set programada_para = now() - interval '1 minute' where id = $1`,
    [(await crear('2031-01-03T15:00:00Z')).id]);
  const tomadas = (await db.query('select * from tomar_notificaciones_pendientes(5)')).rows;
  assert.equal(tomadas.length, 1);
  assert.equal(tomadas[0].estado, 'enviando');
  assert.equal((await db.query('select * from tomar_notificaciones_pendientes(5)')).rows.length, 0);
  await assert.rejects(crear('2031-02-01T15:00:00Z', 'x'.repeat(151)), /check/);

  // Sin límite (tope null): ni 4 al mes ni uno por día.
  const libre = (cuando) => db.query('select crear_notificacion($1, null, $2, $3, $4::timestamptz, null) as r', [n, null, 'Hola', cuando]).then((r) => r.rows[0].r);
  for (const hora of ['14', '15', '16', '17', '18', '19']) assert.equal((await libre(`2030-12-28T${hora}:00:00Z`)).ok, true, hora);
});

test('ruta de emprendedores: cada puesto pone su estampa, en el orden de la visita, una vez y sin repetir', async () => {
  const paradas = JSON.stringify([
    { id: 'aaaa0001', nombre: 'Pulseras X' }, { id: 'aaaa0002', nombre: 'Verduras Fit' }, { id: 'aaaa0003', nombre: 'Café' },
  ]);
  const n = (await db.query(
    `insert into negocios (nombre, slug, tipo_programa, sellos_para_premio, ruta_paradas)
     values ('La Cabaña', 'cabana', 'ruta', 10, $1::jsonb) returning id`, [paradas])).rows[0].id;
  const staff = async (usuario, parada) => (await db.query(
    `insert into staff (negocio_id, usuario, password_hash, parada_id) values ($1, $2, 'x', $3) returning id`,
    [n, usuario, parada])).rows[0].id;
  const pulseras = await staff('pulseras', 'aaaa0001');
  const verduras = await staff('verduras', 'aaaa0002');
  const cafe = await staff('cafe', 'aaaa0003');
  const organizador = await staff('cabana', null);
  const persona = async (tel) => (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr) values ($1, 'P', $2, 'p@example.com', $3) returning id`,
    [n, tel, `CAB-${tel}`])).rows[0].id;
  const poner = async (c, s) => (await db.query('select sumar_parada($1, $2, $3) r', [c, n, s])).rows[0].r;
  const canjear = async (c, s) => (await db.query('select canjear_premio($1, $2, $3) r', [c, n, s])).rows[0].r;
  const visitas = async (c) => (await db.query('select ruta_visitas from clientes where id = $1', [c])).rows[0].ruta_visitas;

  // María empieza en Pulseras X; José en Verduras Fit.
  const maria = await persona('55550001');
  const jose = await persona('55550002');
  let r = await poner(maria, pulseras);
  assert.deepEqual(r.parada, { id: 'aaaa0001', nombre: 'Pulseras X' });
  assert.equal(r.sellos_actuales, 1);
  assert.equal(r.total_paradas, 3);
  assert.equal(r.sellos_para_premio, 3, 'la meta nunca pasa de la cantidad de puestos');
  await poner(jose, verduras);
  await poner(jose, pulseras);
  await poner(maria, cafe);
  assert.deepEqual(await visitas(maria), ['aaaa0001', 'aaaa0003']);
  assert.deepEqual(await visitas(jose), ['aaaa0002', 'aaaa0001']);

  // El mismo puesto no puede poner dos veces; el organizador (sin puesto) no pone estampas.
  await assert.rejects(poner(maria, pulseras), /parada_ya_visitada/);
  await assert.rejects(poner(maria, organizador), /staff_sin_parada/);
  // Un usuario de otro negocio tampoco.
  await assert.rejects(db.query('select sumar_parada($1, $2, $3)', [maria, negocioA, pulseras]), /cliente_de_otro_negocio/);
  // En la ruta no se usa sumar_sello.
  await assert.rejects(rpc('sumar_sello', maria, n), /programa_de_ruta/);
  // Un puesto que ya no está en la ruta no puede poner su estampa.
  const viejo = await staff('viejo', 'ffff9999');
  await assert.rejects(poner(jose, viejo), /parada_no_encontrada/);

  // El premio: con la meta completa y una sola vez; la tarjeta queda completa.
  await assert.rejects(canjear(maria, organizador), /sellos_insuficientes/);
  r = await poner(maria, verduras);
  assert.equal(r.premio_disponible, true);
  r = await canjear(maria, organizador);
  assert.equal(r.premios_canjeados, 1);
  assert.equal(r.sellos_actuales, 3, 'no se restan estampas');
  assert.deepEqual(await visitas(maria), ['aaaa0001', 'aaaa0003', 'aaaa0002']);
  await assert.rejects(canjear(maria, organizador), /ruta_ya_canjeada/);

  // El evento anota qué puesto puso cada estampa.
  const eventos = (await db.query(`select parada from sellos_eventos where cliente_id = $1 and tipo = 'sello' order by creado_en`, [jose])).rows;
  assert.deepEqual(eventos.map((e) => e.parada), ['aaaa0002', 'aaaa0001']);

  // Resumen para el organizador.
  const resumen = (await db.query('select resumen_ruta($1) r', [n])).rows[0].r;
  assert.equal(resumen.inscritos, 2);
  assert.equal(resumen.completaron, 1);
  assert.equal(resumen.premios_entregados, 1);
  assert.deepEqual(resumen.visitas, { aaaa0001: 2, aaaa0002: 2, aaaa0003: 1 });
  assert.deepEqual(resumen.primeras, { aaaa0001: 1, aaaa0002: 1 });

  // La ruta no se reinicia por inactividad.
  await db.query(`update negocios set inactividad_meses = 1 where id = $1`, [n]);
  await db.query(`update clientes set ultima_actividad = now() - interval '3 months' where id = $1`, [jose]);
  await db.query('select reiniciar_inactivos()');
  assert.deepEqual(await visitas(jose), ['aaaa0002', 'aaaa0001']);
});

test('promociones: eventos, análisis por día, promoción y vendedor; el historial sobrevive a los borrados', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug, promos_activas) values ('Celicsa', 'celicsa', true) returning id`)).rows[0].id;
  const p = (await db.query(`insert into promos (negocio_id, titulo, fin) values ($1, '2x1', current_date + 5) returning id`, [n])).rows[0].id;
  const vend = (await db.query(`insert into vendedores (negocio_id, nombre, telefono, codigo) values ($1, 'Carlos Mora', '88887777', 'aaaa1111') returning id`, [n])).rows[0].id;
  // El código del vendedor no se repite dentro del negocio.
  await assert.rejects(db.query(`insert into vendedores (negocio_id, nombre, telefono, codigo) values ($1, 'Otro', '88880000', 'aaaa1111')`, [n]), /duplicate|unique/);
  await assert.rejects(db.query(`insert into promos_eventos (negocio_id, tipo) values ($1, 'clic')`, [n]), /check/);

  const ev = (tipo, extra = {}) => db.query(
    `insert into promos_eventos (negocio_id, tipo, promo_id, promo_titulo, vendedor_id, vendedor_nombre, origen, visitante, negocio_cliente, creado_en)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($10::timestamptz, now()))`,
    [n, tipo, extra.promo ? p : null, extra.promo ? '2x1' : null, extra.vend ? vend : null, extra.vend ? 'Carlos Mora' : null,
      extra.origen || null, extra.visitante || null, extra.negocio || null, extra.cuando || null]);
  await ev('visita', { origen: 'nfc', visitante: 'v1', vend: true });
  await ev('visita', { origen: 'qr', visitante: 'v2' });
  await ev('visita', { origen: 'qr', visitante: 'v2' });
  await ev('visita', { visitante: 'v3', cuando: new Date(Date.now() - 40 * 86400000).toISOString() }); // fuera del rango
  await ev('vista', { promo: true });
  await ev('pedido', { promo: true, vend: true, negocio: 'Pulpería La Esquina' });
  await ev('pedido', { promo: true, negocio: 'pulpería la esquina' }); // sin vendedor; mismo negocio escrito distinto
  const a = async () => (await db.query(`select analisis_promos($1, now() - interval '7 days', now() + interval '1 minute') r`, [n])).rows[0].r;

  let r = await a();
  assert.equal(r.visitas, 3);
  assert.equal(r.visitantes, 2);
  assert.equal(r.pedidos, 2);
  assert.equal(r.pedidos_sin_vendedor, 1);
  assert.equal(r.negocios, 1);
  assert.deepEqual(r.por_origen, { nfc: 1, qr: 2, enlace: 0 });
  assert.ok(r.por_dia.length >= 8);
  assert.equal(r.por_dia.reduce((s, d) => s + d.visitas, 0), 3);
  assert.deepEqual(r.por_promo.map((x) => [x.titulo, x.vistas, x.pedidos]), [['2x1', 1, 2]]);
  assert.deepEqual(r.por_vendedor.map((x) => [x.nombre, x.pedidos, x.visitas]), [['Carlos Mora', 1, 1]]);

  // Borrar la promoción o al vendedor no borra el historial: queda con su título y su nombre.
  await db.query(`delete from promos where id = $1`, [p]);
  await db.query(`delete from vendedores where id = $1`, [vend]);
  r = await a();
  assert.equal(r.pedidos, 2);
  assert.deepEqual(r.por_promo.map((x) => [x.titulo, x.pedidos]), [['2x1', 2]]);
  assert.deepEqual(r.por_vendedor.map((x) => [x.nombre, x.pedidos]), [['Carlos Mora', 1]]);
  assert.equal(r.pedidos_sin_vendedor, 1);

  // Otro negocio no ve nada de este.
  assert.equal((await db.query(`select analisis_promos($1, now() - interval '7 days', now()) r`, [negocioB])).rows[0].r.visitas, 0);
  // Al borrar el negocio se va todo lo suyo.
  await db.query(`delete from negocios where id = $1`, [n]);
  assert.equal((await db.query(`select count(*)::int c from promos_eventos where negocio_id = $1`, [n])).rows[0].c, 0);
});

test('puntos para empresas: anular compras, importar compras y clientes', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug, tipo_programa, colones_por_punto) values ('Distribuidora', 'distri', 'puntos', 1000) returning id`)).rows[0].id;
  const nuevo = async (tel, extra = {}) => (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr, acepto_terminos, identificacion)
     values ($1, $2, $3, $4, $5, true, $6) returning id`,
    [n, extra.nombre || 'Pulpería', tel, `${tel}@x.com`, `DIS-2026-${tel}`, extra.cedula || null])).rows[0].id;
  const c1 = await nuevo('80000001');
  await db.query(`insert into wallet_passes (cliente_id, plataforma, serial_number) values ($1, 'apple', 'serial-distri-1')`, [c1]);
  const puntos = async (c) => (await db.query(`select puntos from clientes where id = $1`, [c])).rows[0].puntos;

  // Compra normal y su anulación: resta, marca, libera la factura y no cuenta en los totales.
  await db.query(`select sumar_puntos($1, $2, null, 50000, 'fe 001')`, [c1, n]);
  const ev = (await db.query(`select id from sellos_eventos where cliente_id = $1 and tipo = 'puntos'`, [c1])).rows[0].id;
  await assert.rejects(db.query(`select anular_compra($1, $2, null, '  ')`, [ev, n]), /motivo_requerido/);
  await assert.rejects(db.query(`select anular_compra($1, $2, null, 'x')`, [ev, negocioA]), /compra_no_encontrada/);
  const a = (await db.query(`select anular_compra($1, $2, null, 'Devolución') r`, [ev, n])).rows[0].r;
  assert.equal(a.puntos_restados, 50);
  assert.equal(a.puntos_actuales, 0);
  await assert.rejects(db.query(`select anular_compra($1, $2, null, 'otra vez')`, [ev, n]), /compra_ya_anulada/);
  const marcada = (await db.query(`select anulado_en is not null a, motivo from sellos_eventos where id = $1`, [ev])).rows[0];
  assert.deepEqual(marcada, { a: true, motivo: 'Devolución' });
  assert.equal((await db.query(`select count(*)::int c from sellos_eventos where evento_anulado = $1 and tipo = 'anulacion'`, [ev])).rows[0].c, 1);
  assert.equal((await db.query(`select puntos_ganados($1, now() - interval '1 day', now() + interval '1 minute') p`, [c1])).rows[0].p, 0);
  // La factura quedó libre: se puede registrar bien.
  await db.query(`select sumar_puntos($1, $2, null, 45000, 'FE001')`, [c1, n]);
  assert.equal(await puntos(c1), 45);
  // Si ya usó los puntos, no se puede anular (quedaría en negativo).
  await db.query(`update clientes set puntos = 10 where id = $1`, [c1]);
  const ev2 = (await db.query(`select id from sellos_eventos where cliente_id = $1 and tipo = 'puntos' and anulado_en is null`, [c1])).rows[0].id;
  await assert.rejects(db.query(`select anular_compra($1, $2, null, 'x')`, [ev2, n]), /puntos_ya_usados/);
  await db.query(`update clientes set puntos = 45 where id = $1`, [c1]);

  // Importar compras: cada fila por separado, sin repetir facturas, y la tarjeta queda en cola.
  const c2 = await nuevo('80000002');
  const otro = (await db.query(`select id from clientes where negocio_id = $1 limit 1`, [negocioA])).rows[0].id;
  const filas = [
    { fila: 2, cliente_id: c1, monto: 100000, factura: 'fe-100' },
    { fila: 3, cliente_id: c2, monto: 20000, factura: 'FE-101' },
    { fila: 4, cliente_id: c2, monto: 30000, factura: 'FE001' },   // ya usada arriba
    { fila: 5, cliente_id: otro, monto: 30000, factura: 'FE-102' }, // de otro negocio
    { fila: 6, cliente_id: c2, monto: 500, factura: 'FE-103' },     // no alcanza un punto
  ];
  const lote = '33333333-3333-4333-8333-333333333333';
  const r = (await db.query(`select importar_compras($1, $2::jsonb, $3) r`, [n, JSON.stringify(filas), lote])).rows[0].r;
  assert.equal(r.aplicadas, 2);
  assert.equal(r.puntos, 120);
  assert.deepEqual(r.resultados.filter((x) => !x.ok).map((x) => [x.fila, x.error]),
    [[4, 'factura_repetida'], [5, 'cliente_no_encontrado'], [6, 'monto_insuficiente']]);
  assert.equal(await puntos(c1), 145);
  assert.equal((await db.query(`select count(*)::int c from sellos_eventos where lote = $1`, [lote])).rows[0].c, 2);
  assert.equal((await db.query(`select count(*)::int c from wallet_sync_pendientes where cliente_id = $1`, [c1])).rows[0].c, 1);
  // Subir el mismo archivo otra vez no suma nada.
  const r2 = (await db.query(`select importar_compras($1, $2::jsonb, $3) r`, [n, JSON.stringify(filas.slice(0, 2)), lote])).rows[0].r;
  assert.equal(r2.aplicadas, 0);
  assert.equal(await puntos(c1), 145);
  // En un negocio de estampas no se importan compras.
  await assert.rejects(db.query(`select importar_compras($1, '[]'::jsonb, $2)`, [negocioA, lote]), /programa_de_estampas/);

  // Importar clientes: nuevos sin consentimiento; si el teléfono existe, solo se completa lo que falta.
  const lista = [
    { fila: 2, nombre: 'Ana', telefono: '80000003', correo: null, identificacion: '3-101-123456', nombre_comercial: 'Pulpería La Esquina', codigo_qr: 'DIS-2026-NUEVO001' },
    { fila: 3, nombre: 'Otro nombre', telefono: '80000001', correo: 'nuevo@x.com', identificacion: '1-1111-1111', nombre_comercial: 'Bar El Mirador', codigo_qr: 'DIS-2026-NUEVO002' },
    { fila: 4, nombre: 'Choque', telefono: '80000004', correo: null, identificacion: null, nombre_comercial: null, codigo_qr: 'DIS-2026-NUEVO001' }, // código repetido
  ];
  const rc = (await db.query(`select importar_clientes($1, $2::jsonb) r`, [n, JSON.stringify(lista)])).rows[0].r;
  assert.equal(rc.creados, 1);
  assert.equal(rc.actualizados, 1);
  assert.deepEqual(rc.resultados.filter((x) => !x.ok).map((x) => x.fila), [4]);
  const ana = (await db.query(`select acepto_terminos, importado_en is not null imp, correo, nombre_comercial from clientes where telefono = '80000003' and negocio_id = $1`, [n])).rows[0];
  assert.deepEqual(ana, { acepto_terminos: false, imp: true, correo: null, nombre_comercial: 'Pulpería La Esquina' });
  const existente = (await db.query(`select nombre, correo, nombre_comercial, identificacion from clientes where id = $1`, [c1])).rows[0];
  assert.deepEqual(existente, { nombre: 'Pulpería', correo: '80000001@x.com', nombre_comercial: 'Bar El Mirador', identificacion: '1-1111-1111' });

  // Bitácora de importaciones.
  await db.query(`insert into importaciones (negocio_id, tipo, archivo, filas, aplicadas, con_error) values ($1, 'compras', 'enero.csv', 5, 2, 3)`, [n]);
  await assert.rejects(db.query(`insert into importaciones (negocio_id, tipo) values ($1, 'otra')`, [n]), /check/);

  // El análisis no cuenta las compras anuladas ni el evento de anulación, y suma el monto por usuario.
  const st = (await db.query(`insert into staff (negocio_id, usuario, password_hash, nombre) values ($1, 'carlos', 'x', 'Carlos') returning id`, [n])).rows[0].id;
  await db.query(`select sumar_puntos($1, $2, $3, 70000, 'FE-200')`, [c2, n, st]);
  await db.query(`select sumar_puntos($1, $2, $3, 10000, 'FE-201')`, [c2, n, st]);
  const anular = (await db.query(`select id from sellos_eventos where factura = 'FE-201'`)).rows[0].id;
  await db.query(`select anular_compra($1, $2, $3, 'Error')`, [anular, n, st]);
  const an = (await db.query(`select analisis_negocio($1, now() - interval '1 day', now() + interval '1 minute') r`, [n])).rows[0].r;
  assert.deepEqual(an.staff.map((s) => [s.usuario, s.sellos, s.monto]), [['carlos', 1, 70000]]);
});

test('tarjetas NFC: código único, toques por día y por tarjeta, y se borran con la tarjeta', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug) values ('Local NFC', 'local-nfc') returning id`)).rows[0].id;
  const nueva = async (codigo, nombre, tipo = 'resenas') => (await db.query(
    `insert into tarjetas_nfc (negocio_id, codigo, nombre, destino_tipo, destino, contrasena) values ($1, $2, $3, $4, 'https://g.page/r/x/review', 'ABCD2345') returning id`,
    [n, codigo, nombre, tipo])).rows[0].id;
  const t1 = await nueva('abcdef', 'Mostrador');
  const t2 = await nueva('ghjkmn', 'Mesa 1', 'instagram');
  await assert.rejects(nueva('abcdef', 'Repetida'), /duplicate|unique/);
  await assert.rejects(db.query(`insert into tarjetas_nfc (negocio_id, codigo, nombre, destino_tipo) values ($1, 'pqrstu', 'X', 'tiktok')`, [n]), /check/);

  const toque = (t, tipo, cuando = null) => db.query(
    `insert into tarjetas_nfc_toques (tarjeta_id, negocio_id, destino_tipo, creado_en) values ($1, $2, $3, coalesce($4::timestamptz, now()))`, [t, n, tipo, cuando]);
  await toque(t1, 'resenas');
  await toque(t1, 'resenas');
  await toque(t2, 'instagram');
  await toque(t1, 'resenas', new Date(Date.now() - 60 * 86400000).toISOString()); // fuera del período, sí en el total

  const r = (await db.query(`select resumen_tarjetas_nfc($1, now() - interval '30 days') r`, [n])).rows[0].r;
  assert.equal(r.toques, 3);
  assert.deepEqual(r.por_destino, { resenas: 2, instagram: 1 });
  assert.equal(r.por_dia.reduce((s, d) => s + d.toques, 0), 3);
  assert.ok(r.por_dia.length >= 30);
  const uno = r.por_tarjeta.find((x) => x.tarjeta_id === t1);
  assert.deepEqual([uno.periodo, uno.total], [2, 3]);
  assert.ok(uno.ultimo);

  // Otro negocio no ve estos toques; al borrar la tarjeta se van sus toques.
  assert.equal((await db.query(`select resumen_tarjetas_nfc($1, now() - interval '30 days') r`, [negocioB])).rows[0].r.toques, 0);
  await db.query(`delete from tarjetas_nfc where id = $1`, [t1]);
  assert.equal((await db.query(`select count(*)::int c from tarjetas_nfc_toques where tarjeta_id = $1`, [t1])).rows[0].c, 0);
  await db.query(`delete from negocios where id = $1`, [n]);
  assert.equal((await db.query(`select count(*)::int c from tarjetas_nfc where negocio_id = $1`, [n])).rows[0].c, 0);
});

test('quitar estampas, puntos, saldo o un puesto de la ruta: con motivo, sin negativos y fuera del análisis', async () => {
  const neg = async (slug, tipo) => (await db.query(
    `insert into negocios (nombre, slug, tipo_programa, sellos_para_premio) values ($1, $1, $2, 5) returning id`, [slug, tipo])).rows[0].id;
  const cli = async (n, tel) => (await db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr, acepto_terminos) values ($1, 'X', $2, 'x@x.com', $3, true) returning id`,
    [n, tel, `QUI-2026-${tel}`])).rows[0].id;
  const quitar = (c, n, cantidad, motivo = 'Se sumó de más', parada = null) =>
    db.query(`select quitar_saldo($1, $2, null, $3, $4, $5) r`, [c, n, cantidad, motivo, parada]).then((r) => r.rows[0].r);

  // Estampas: quita, no deja negativo y la sorpresa que queda fuera deja de dibujarse.
  const ne = await neg('quitar-estampas', 'estampas');
  const ce = await cli(ne, '70000001');
  await db.query(`update clientes set sellos_actuales = 4, sorpresa_estampa = 4 where id = $1`, [ce]);
  await assert.rejects(quitar(ce, ne, 1, '  '), /motivo_requerido/);
  await assert.rejects(quitar(ce, ne, 5), /saldo_insuficiente_para_quitar/);
  await assert.rejects(quitar(ce, ne, 0), /cantidad_invalida/);
  await assert.rejects(quitar(ce, negocioA, 1), /cliente_de_otro_negocio/);
  const r1 = await quitar(ce, ne, 2);
  assert.equal(r1.sellos_actuales, 2);
  assert.equal((await db.query(`select sorpresa_estampa from clientes where id = $1`, [ce])).rows[0].sorpresa_estampa, null);
  const ajuste = (await db.query(`select tipo, cantidad, motivo from sellos_eventos where cliente_id = $1`, [ce])).rows;
  assert.deepEqual(ajuste, [{ tipo: 'ajuste', cantidad: -2, motivo: 'Se sumó de más' }]);

  // Puntos y cashback: se resta del saldo.
  const np = await neg('quitar-puntos', 'puntos');
  const cp = await cli(np, '70000002');
  await db.query(`update clientes set puntos = 120 where id = $1`, [cp]);
  assert.equal((await quitar(cp, np, 20)).puntos_actuales, 100);
  await assert.rejects(quitar(cp, np, 101), /saldo_insuficiente_para_quitar/);
  const nc = await neg('quitar-cashback', 'cashback');
  const cc = await cli(nc, '70000003');
  await db.query(`update clientes set puntos = 5000 where id = $1`, [cc]);
  assert.equal((await quitar(cc, nc, 1500)).puntos_actuales, 3500);

  // Ruta: se quita la estampa de un puesto y las demás conservan su orden.
  const nr = (await db.query(`insert into negocios (nombre, slug, tipo_programa, sellos_para_premio, ruta_paradas)
    values ('Ruta Q', 'ruta-q', 'ruta', 3, '[{"id":"aaaaaaa1","nombre":"A"},{"id":"bbbbbbb2","nombre":"B"},{"id":"ccccccc3","nombre":"C"}]') returning id`)).rows[0].id;
  const cr = await cli(nr, '70000004');
  await db.query(`update clientes set ruta_visitas = '["ccccccc3","aaaaaaa1","bbbbbbb2"]', sellos_actuales = 3 where id = $1`, [cr]);
  await assert.rejects(quitar(cr, nr, null, 'x', 'zzzzzzz9'), /parada_no_visitada/);
  const rr = await quitar(cr, nr, null, 'Estampa equivocada', 'aaaaaaa1');
  assert.equal(rr.sellos_actuales, 2);
  assert.deepEqual((await db.query(`select ruta_visitas from clientes where id = $1`, [cr])).rows[0].ruta_visitas, ['ccccccc3', 'bbbbbbb2']);

  // Los ajustes no son visitas en el análisis.
  const an = (await db.query(`select analisis_negocio($1, now() - interval '1 day', now() + interval '1 minute') r`, [ne])).rows[0].r;
  assert.equal(an.resumen.sellos, 0);
  assert.equal(an.resumen.clientes_activos, 0);
});

test('promociones: categorías (sin repetir nombre, al borrarla las promos quedan sin categoría) y lo más buscado', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug, promos_activas) values ('Distri Cat', 'distri-cat', true) returning id`)).rows[0].id;
  const cat = async (nombre, orden) => (await db.query(`insert into promos_categorias (negocio_id, nombre, orden) values ($1, $2, $3) returning id`, [n, nombre, orden])).rows[0].id;
  const cervezas = await cat('Cervezas', 0);
  await cat('Combos', 1);
  // El nombre no se repite en el negocio (sin importar mayúsculas), pero otro negocio sí puede usarlo.
  await assert.rejects(cat('cervezas', 2), /duplicate|unique/);
  await db.query(`insert into promos_categorias (negocio_id, nombre) values ($1, 'Cervezas')`, [negocioB]);

  const p = (await db.query(`insert into promos (negocio_id, titulo, categoria_id) values ($1, '2x1', $2) returning id`, [n, cervezas])).rows[0].id;
  await db.query(`delete from promos_categorias where id = $1`, [cervezas]);
  assert.equal((await db.query(`select categoria_id from promos where id = $1`, [p])).rows[0].categoria_id, null);

  // Búsquedas: se cuentan y se agrupan sin importar mayúsculas.
  for (const t of ['Imperial', 'imperial', 'hielo', 'IMPERIAL', 'hielo', 'vino']) {
    await db.query(`insert into promos_eventos (negocio_id, tipo, termino) values ($1, 'busqueda', $2)`, [n, t]);
  }
  await assert.rejects(db.query(`insert into promos_eventos (negocio_id, tipo) values ($1, 'otra')`, [n]), /check/);
  const r = (await db.query(`select analisis_promos($1, now() - interval '1 day', now() + interval '1 minute') r`, [n])).rows[0].r;
  assert.equal(r.busquedas, 6);
  assert.deepEqual(r.mas_buscado, [{ termino: 'imperial', veces: 3 }, { termino: 'hielo', veces: 2 }, { termino: 'vino', veces: 1 }]);
  assert.equal(r.visitas, 0); // las búsquedas no son visitas
});

test('código de cliente del negocio: no se repite en el negocio y se importa con los clientes', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug, pide_codigo_cliente) values ('Celicsa C', 'celicsa-c', true) returning id`)).rows[0].id;
  const nuevo = (tel, codigo, negocioId = n) => db.query(
    `insert into clientes (negocio_id, nombre, telefono, correo, codigo_qr, acepto_terminos, codigo_externo) values ($1, 'X', $2, 'x@x.com', $3, true, $4)`,
    [negocioId, tel, `CEL-2026-${tel}`, codigo]);
  await nuevo('60000001', '1043');
  await assert.rejects(nuevo('60000002', '1043'), /duplicate|unique/);
  await nuevo('60000003', null);
  await nuevo('60000004', null); // varios sin código, sin problema
  await nuevo('60000005', '1043', negocioB); // otro negocio puede tener el mismo número

  const filas = [
    { fila: 2, nombre: 'Pulpería A', telefono: '60000006', codigo_qr: 'CEL-2026-IMP00001', codigo_externo: '2001' },
    { fila: 3, nombre: 'Repetido', telefono: '60000007', codigo_qr: 'CEL-2026-IMP00002', codigo_externo: '1043' },
    { fila: 4, nombre: 'Existente', telefono: '60000003', codigo_qr: 'CEL-2026-IMP00003', codigo_externo: '2002' },
  ];
  const r = (await db.query(`select importar_clientes($1, $2::jsonb) r`, [n, JSON.stringify(filas)])).rows[0].r;
  assert.equal(r.creados, 1);
  assert.equal(r.actualizados, 1);
  assert.match(r.resultados.find((x) => x.fila === 3).error, /codigo_externo/);
  // Al que ya existía sin código se le completa.
  assert.equal((await db.query(`select codigo_externo from clientes where negocio_id = $1 and telefono = '60000003'`, [n])).rows[0].codigo_externo, '2002');
});

test('promociones: precios en la promoción y un carrito cuenta como un pedido', async () => {
  const n = (await db.query(`insert into negocios (nombre, slug, promos_activas) values ('Carrito', 'carrito', true) returning id`)).rows[0].id;
  const nueva = async (titulo, precio, oferta) => (await db.query(
    `insert into promos (negocio_id, titulo, precio, precio_oferta) values ($1, $2, $3, $4) returning id`, [n, titulo, precio, oferta])).rows[0].id;
  const p1 = await nueva('2x1', 15000, 12500);
  const p2 = await nueva('Combo', null, 45000);
  await assert.rejects(nueva('Mala', 0, null), /check/);

  // Un carrito con dos promociones (mismo pedido_id) y un pedido suelto de antes (sin pedido_id).
  const pedido = '44444444-4444-4444-8444-444444444444';
  await db.query(`insert into promos_eventos (negocio_id, tipo, promo_id, promo_titulo, pedido_id, cantidad, vendedor_nombre, negocio_cliente)
    values ($1, 'pedido', $2, '2x1', $4, 2, 'Carlos', 'Pulpería A'), ($1, 'pedido', $3, 'Combo', $4, 1, 'Carlos', 'Pulpería A')`, [n, p1, p2, pedido]);
  await db.query(`insert into promos_eventos (negocio_id, tipo, promo_id, promo_titulo) values ($1, 'pedido', $2, '2x1')`, [n, p1]);
  await assert.rejects(db.query(`insert into promos_eventos (negocio_id, tipo, cantidad) values ($1, 'pedido', 0)`, [n]), /check/);

  const a = (await db.query(`select analisis_promos($1, now() - interval '1 day', now() + interval '1 minute') r`, [n])).rows[0].r;
  assert.equal(a.pedidos, 2); // el carrito cuenta una vez
  assert.equal(a.unidades, 4);
  assert.equal(a.pedidos_sin_vendedor, 1);
  assert.deepEqual(a.por_promo.map((x) => [x.titulo, x.pedidos, x.unidades]).sort(), [['2x1', 2, 3], ['Combo', 1, 1]]);
  assert.deepEqual(a.por_vendedor.map((x) => [x.nombre, x.pedidos]), [['Carlos', 1]]);
  assert.equal(a.por_dia.reduce((s, d) => s + d.pedidos, 0), 2);

  // Historial: cada pedido con su lista de promociones.
  const h = (await db.query(`select pedidos_promos($1, now() - interval '1 day', 50, 0) r`, [n])).rows[0].r;
  assert.equal(h.total, 2);
  const carrito = h.pedidos.find((x) => x.items.length === 2);
  assert.deepEqual(carrito.items, [{ titulo: '2x1', cantidad: 2 }, { titulo: 'Combo', cantidad: 1 }]);
  assert.equal(carrito.negocio_cliente, 'Pulpería A');
  assert.deepEqual(h.pedidos.find((x) => x.items.length === 1).items, [{ titulo: '2x1', cantidad: 1 }]);
  assert.equal((await db.query(`select pedidos_promos($1, now() - interval '1 day', 1, 1) r`, [n])).rows[0].r.pedidos.length, 1);
});
