// Página pública de promociones (/{slug}/promos): la abren las tarjetas NFC y los QR.
// Lista → promoción → pedirla sola, o agregarla al carrito y pedir varias en un solo mensaje →
// elegir vendedor → WhatsApp con el mensaje listo.
// ?v=codigo: tarjeta de un vendedor (queda escogido). ?o=nfc|qr: de dónde llegó.
(function () {
  const { $, api, el, mensaje, toast, aplicarMarca, slugDeRuta, almacen } = window.NT;
  const slug = slugDeRuta();
  const base = `/api/promos/p/${encodeURIComponent(slug)}`;
  const params = new URLSearchParams(location.search);
  const origen = ['nfc', 'qr'].includes(params.get('o')) ? params.get('o') : 'enlace';

  // Número al azar de este teléfono, solo para contar visitantes únicos.
  let visitante = almacen.leer('nt_visitante');
  if (!visitante) {
    visitante = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('');
    almacen.guardar('nt_visitante', visitante);
  }
  const claveVendedor = `nt_vendedor_${slug}`;
  const claveNegocio = 'nt_negocio_cliente';
  const claveCarrito = `nt_carrito_${slug}`;
  // Llegó por el enlace (o la tarjeta NFC) de un vendedor: se recuerda, y desde entonces solo ve a ese vendedor.
  const claveVendedorFijo = `nt_vendedor_fijo_${slug}`;
  let horario = null; // {abierto, texto, proxima} o null (sin horario)
  const cerrado = () => Boolean(horario && !horario.abierto);

  let datos = null;
  let actual = null; // promoción abierta
  let cantidad = 1; // cantidad elegida en la promoción abierta
  let elegido = null; // id del vendedor, '' = sin vendedor, null = sin escoger
  let modo = 'una'; // la hoja de pedir: 'una' (la promoción abierta) o 'carrito'

  // --- Precios -------------------------------------------------------------------------
  const colones = (n) => `₡${new Intl.NumberFormat('es-CR').format(n)}`;
  const precioFinal = (p) => p.precio_oferta || p.precio || null;
  // Oferta grande y en color; el precio normal tachado al lado.
  function bloquePrecio(p, clase = '') {
    if (!p.precio && !p.precio_oferta) return null;
    return el('span', { class: `promos-precio ${clase}` },
      el('b', {}, colones(precioFinal(p))),
      p.precio && p.precio_oferta ? el('s', { 'aria-label': `antes ${colones(p.precio)}` }, colones(p.precio)) : null,
      p.precio_unidad ? el('small', {}, p.precio_unidad) : null);
  }
  const etiquetaDescuento = (p) => (p.descuento ? el('span', { class: 'promos-descuento' }, `-${p.descuento} %`) : null);

  // Arte de la promoción: su foto; si no tiene, un cuadro con el título (y "PDF" si es un PDF).
  function arte(p, clase) {
    const dibujo = p.imagen_url ? el('img', { class: `promos-arte ${clase}`, src: p.imagen_url, alt: p.titulo, loading: 'lazy' })
      : el('div', { class: `promos-arte promos-arte-texto ${clase}` },
        p.pdf_url ? el('span', { class: 'promos-etiqueta-pdf' }, 'PDF') : null,
        el('strong', {}, p.titulo));
    return el('div', { class: 'promos-arte-caja' }, dibujo, etiquetaDescuento(p));
  }

  // --- Carrito (guardado en este teléfono) ---------------------------------------------
  let carrito = new Map(); // id de la promoción → cantidad
  function cargarCarrito() {
    try {
      const guardado = JSON.parse(almacen.leer(claveCarrito) || '[]');
      // Solo las promociones que siguen visibles.
      carrito = new Map(guardado.filter(([id, n]) => datos.promos.some((p) => p.id === id) && Number.isInteger(n) && n > 0));
    } catch {
      carrito = new Map();
    }
    guardarCarrito();
  }
  function guardarCarrito() {
    almacen.guardar(claveCarrito, JSON.stringify([...carrito]));
    const total = [...carrito.values()].reduce((s, n) => s + n, 0);
    $('#ver-carrito').hidden = total === 0;
    $('#carrito-cuenta').textContent = String(total);
    $('#ver-carrito').setAttribute('aria-label', `Ver carrito (${total})`);
  }
  const lineasCarrito = () => [...carrito].map(([id, n]) => ({ promo: datos.promos.find((p) => p.id === id), cantidad: n })).filter((l) => l.promo);

  function pintarCarrito() {
    const lineas = lineasCarrito();
    const conPrecio = lineas.length && lineas.every((l) => precioFinal(l.promo));
    const total = conPrecio ? lineas.reduce((s, l) => s + precioFinal(l.promo) * l.cantidad, 0) : null;
    $('#hoja-carrito').replaceChildren(...lineas.map(({ promo, cantidad: n }) => el('div', { class: 'promos-linea' },
      el('div', { class: 'promos-linea-info' }, el('b', {}, promo.titulo),
        precioFinal(promo) ? el('small', {}, `${colones(precioFinal(promo))}${promo.precio_unidad ? ` ${promo.precio_unidad}` : ''}`) : null),
      contador(n, (nueva) => {
        if (nueva < 1) carrito.delete(promo.id); else carrito.set(promo.id, nueva);
        guardarCarrito();
        if (!carrito.size) return cerrarHoja();
        pintarCarrito();
      }, { quitar: true }))),
    total ? el('div', { class: 'promos-total' }, el('span', {}, 'Total aproximado'), el('b', {}, colones(total))) : null);
  }

  // − cantidad + ; con quitar, en 1 el "−" quita la promoción del carrito.
  function contador(n, alCambiar, { quitar = false } = {}) {
    return el('div', { class: 'promos-contador', role: 'group', 'aria-label': 'Cantidad' },
      el('button', { type: 'button', 'aria-label': n === 1 && quitar ? 'Quitar' : 'Uno menos', disabled: n <= 1 && !quitar, onclick: () => alCambiar(n - 1) }, n === 1 && quitar ? '×' : '−'),
      el('span', { 'aria-live': 'polite' }, String(n)),
      el('button', { type: 'button', 'aria-label': 'Uno más', disabled: n >= 99, onclick: () => alCambiar(n + 1) }, '+'));
  }

  // --- Lista ---------------------------------------------------------------------------
  function pintarLista() {
    const n = datos.negocio;
    $('#titulo').textContent = n.titulo || 'Promociones para su negocio';
    $('#subtitulo').textContent = n.subtitulo || 'Elija una y pídala directo a su vendedor por WhatsApp.';
    if (n.portada_url && n.portada_texto === false) {
      // Solo la foto, completa, sin el título ni la franja oscura encima.
      $('#portada').replaceChildren(el('img', { class: 'promos-portada-foto', src: n.portada_url, alt: n.nombre }));
      $('#portada').classList.add('solo-foto');
    } else if (n.portada_url) {
      $('#portada').style.backgroundImage = `url("${n.portada_url.replace(/"/g, '%22')}")`;
      $('#portada').classList.add('con-foto');
    }
    // Con 2 o más promociones aparece el buscador; con categorías, sus botones.
    $('#filtros').hidden = datos.promos.length < 2;
    $('#chips').hidden = !datos.categorias.length;
    $('#vacio').hidden = datos.promos.length > 0;
    pintarChips();
    pintarGrid();
  }

  // --- Buscador y categorías ---------------------------------------------------------
  // Sin tildes ni mayúsculas: "cafe" encuentra "Café".
  const normalizar = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  let texto = '';
  let categoria = null; // null = todas
  const nombreCategoria = (id) => datos.categorias.find((c) => c.id === id)?.nombre || null;

  function pintarChips() {
    const chip = (id, nombre) => el('button', {
      class: `promos-chip${categoria === id ? ' activo' : ''}`, type: 'button', 'aria-pressed': categoria === id ? 'true' : 'false',
      onclick: () => { categoria = id; pintarChips(); pintarGrid(); },
    }, nombre);
    $('#chips').replaceChildren(chip(null, 'Todas'), ...datos.categorias.map((c) => chip(c.id, c.nombre)));
  }

  function pintarGrid() {
    const palabras = normalizar(texto).split(/\s+/).filter(Boolean);
    const lista = datos.promos.filter((p) => {
      if (categoria && p.categoria_id !== categoria) return false;
      const donde = normalizar([p.titulo, p.descripcion, nombreCategoria(p.categoria_id)].join(' '));
      return palabras.every((w) => donde.includes(w));
    });
    $('#grid').replaceChildren(...lista.map((p) => el('button', {
      class: 'promos-tarjeta', type: 'button', onclick: () => abrir(p, true),
    }, arte(p, 'chica'),
    nombreCategoria(p.categoria_id) ? el('span', { class: 'promos-tarjeta-categoria' }, nombreCategoria(p.categoria_id)) : null,
    el('span', { class: 'promos-tarjeta-titulo' }, p.titulo),
    bloquePrecio(p, 'chico'),
    p.vigencia ? el('span', { class: 'promos-tarjeta-vigencia' }, p.vigencia) : null)));
    const filtrando = Boolean(palabras.length || categoria);
    $('#sin-resultados').hidden = !(filtrando && !lista.length && datos.promos.length);
    $('#sin-resultados-texto').textContent = texto.trim()
      ? `No encontramos promociones con «${texto.trim()}»${categoria ? ` en ${nombreCategoria(categoria)}` : ''}.`
      : 'No hay promociones en esta categoría.';
  }

  // Lo buscado se anota (sin datos personales) cuando la persona deja de escribir, una vez por término.
  const anotados = new Set();
  let espera = null;
  $('#buscar').addEventListener('input', () => {
    texto = $('#buscar').value;
    pintarGrid();
    clearTimeout(espera);
    espera = setTimeout(() => {
      const t = texto.trim().toLowerCase();
      if (t.length < 2 || anotados.has(t)) return;
      anotados.add(t);
      api(`${base}/busqueda`, { metodo: 'POST', cuerpo: { termino: t, visitante } }).catch(() => {});
    }, 1500);
  });
  $('#buscar').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.currentTarget.blur(); });
  $('#ver-todas').addEventListener('click', () => {
    texto = '';
    categoria = null;
    $('#buscar').value = '';
    pintarChips();
    pintarGrid();
  });

  function mostrar(vista) {
    $('#lista').hidden = vista !== 'lista';
    $('#detalle').hidden = vista !== 'detalle';
    $('#atras').hidden = vista !== 'detalle';
    window.scrollTo(0, 0);
  }

  // --- Una promoción -------------------------------------------------------------------
  function pintarCantidad() {
    $('#detalle-cantidad').replaceChildren(contador(cantidad, (n) => { cantidad = n; pintarCantidad(); }));
    const ya = carrito.get(actual.id);
    $('#agregar').textContent = ya ? `Agregar (lleva ${ya})` : 'Agregar al carrito';
  }

  function abrir(p, empujar) {
    actual = p;
    cantidad = 1;
    $('#detalle-arte').replaceChildren(arte(p, 'grande'));
    $('#detalle-titulo').textContent = p.titulo;
    $('#detalle-precio').replaceChildren(...[bloquePrecio(p, 'grande'),
      p.precio && p.precio_oferta ? el('span', { class: 'promos-ahorro' }, `Ahorra ${colones(p.precio - p.precio_oferta)}`) : null].filter(Boolean));
    $('#detalle-precio').hidden = !p.precio && !p.precio_oferta;
    $('#detalle-vigencia').textContent = p.vigencia;
    $('#detalle-vigencia').hidden = !p.vigencia;
    $('#detalle-descripcion').textContent = p.descripcion || '';
    $('#detalle-pdf').hidden = !p.pdf_url;
    if (p.pdf_url) $('#detalle-pdf').href = p.pdf_url;
    pintarCantidad();
    document.title = `${p.titulo} · ${datos.negocio.nombre}`;
    if (empujar) history.pushState({ promo: p.id }, '', `#${p.id}`);
    mostrar('detalle');
    api(`${base}/vista`, { metodo: 'POST', cuerpo: { promo_id: p.id, visitante } }).catch(() => {});
  }

  function volver() {
    actual = null;
    document.title = `Promociones · ${datos.negocio.nombre}`;
    cerrarHoja();
    mostrar('lista');
  }

  // Atrás del teléfono: de la promoción vuelve a la lista (y cierra la hoja si está abierta).
  window.addEventListener('popstate', () => {
    const id = location.hash.slice(1);
    const p = id && datos?.promos.find((x) => x.id === id);
    if (p) abrir(p, false);
    else if (datos) volver();
  });
  $('#atras').addEventListener('click', () => history.back());

  $('#agregar').addEventListener('click', () => {
    carrito.set(actual.id, Math.min(99, (carrito.get(actual.id) || 0) + cantidad));
    guardarCarrito();
    toast(`${cantidad > 1 ? `${cantidad} × ` : ''}${actual.titulo} · en el carrito`, 'exito');
    cantidad = 1;
    pintarCantidad();
  });

  // --- Elegir vendedor y pedir -----------------------------------------------------------
  const iniciales = (nombre) => nombre.split(/\s+/).filter(Boolean).slice(0, 2).map((x) => x[0].toUpperCase()).join('');

  function opcion(valor, titulo, detalle, sigla) {
    return el('button', {
      class: `promos-vendedor${elegido === valor ? ' elegido' : ''}${valor === '' ? ' sin' : ''}`,
      type: 'button', role: 'radio', 'aria-checked': elegido === valor ? 'true' : 'false',
      onclick: () => { elegido = valor; pintarVendedores(); },
    }, el('i', { 'aria-hidden': 'true' }, sigla), el('span', {}, el('b', {}, titulo), detalle ? el('small', {}, detalle) : null),
    el('em', { 'aria-hidden': 'true' }, elegido === valor ? '✓' : ''));
  }

  function pintarVendedores() {
    const lista = datos.vendedores.map((x) => opcion(x.id, x.nombre, x.zona, iniciales(x.nombre)));
    if (datos.negocio.con_numero_general) {
      lista.push(opcion('', 'No tengo vendedor asignado', `Le atiende el equipo de ventas de ${datos.negocio.nombre}`, '?'));
    }
    $('#vendedores').replaceChildren(...lista);
    const nombre = datos.vendedores.find((x) => x.id === elegido)?.nombre.split(' ')[0];
    const todo = modo === 'carrito' && carrito.size > 1;
    $('#escribir').textContent = nombre ? `${todo ? 'Pedir todo a' : 'Escribirle a'} ${nombre}` : (todo ? 'Pedir todo por WhatsApp' : 'Escribir por WhatsApp');
    // Fuera de horario el botón queda apagado (el servidor tampoco lo dejaría pasar).
    $('#escribir').disabled = cerrado();
    if (cerrado()) $('#escribir').textContent = 'Pedidos fuera de horario';
  }

  function abrirHoja(nuevoModo) {
    modo = nuevoModo;
    mensaje($('#error-hoja'), '');
    const hayLista = datos.vendedores.length > 0;
    // Sin vendedores registrados: va directo al número general (no hay nada que elegir).
    if (!hayLista) elegido = '';
    $('#vendedores').hidden = !hayLista;
    $('#hoja-carrito').hidden = modo !== 'carrito';
    if (modo === 'carrito') pintarCarrito();
    $('#hoja-titulo').textContent = modo === 'carrito' ? 'Su pedido' : (hayLista ? '¿Quién es su vendedor?' : `Escríbale a ${datos.negocio.nombre}`);
    $('#hoja-ayuda').textContent = modo === 'carrito'
      ? (hayLista ? 'Revise las cantidades y elija a su vendedor: le llega todo en un solo mensaje.' : 'Revise las cantidades: se abre WhatsApp con todo el pedido.')
      : (hayLista ? 'Su mensaje le llega directo por WhatsApp.' : 'Se abre WhatsApp con su mensaje listo.');
    $('#negocio-cliente').value = almacen.leer(claveNegocio) || '';
    pintarVendedores();
    if (cerrado()) mensaje($('#error-hoja'), textoCerrado(), 'aviso');
    $('#hoja').hidden = false;
    $('#hoja-fondo').hidden = false;
    document.body.classList.add('sin-scroll');
  }
  function cerrarHoja() {
    $('#hoja').hidden = true;
    $('#hoja-fondo').hidden = true;
    document.body.classList.remove('sin-scroll');
  }
  $('#pedir').addEventListener('click', () => abrirHoja('una'));
  $('#ver-carrito').addEventListener('click', () => abrirHoja('carrito'));
  $('#cancelar').addEventListener('click', cerrarHoja);
  $('#hoja-fondo').addEventListener('click', cerrarHoja);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#hoja').hidden) cerrarHoja(); });

  $('#escribir').addEventListener('click', async () => {
    if (cerrado()) return mensaje($('#error-hoja'), textoCerrado());
    if (elegido === null) return mensaje($('#error-hoja'), 'Elija a su vendedor de la lista.');
    const items = modo === 'carrito'
      ? lineasCarrito().map((l) => ({ promo_id: l.promo.id, cantidad: l.cantidad }))
      : [{ promo_id: actual.id, cantidad }];
    if (!items.length) return mensaje($('#error-hoja'), 'Su carrito está vacío.');
    const boton = $('#escribir');
    const negocioCliente = $('#negocio-cliente').value.trim();
    boton.disabled = true;
    try {
      const r = await api(`${base}/pedido`, {
        metodo: 'POST',
        cuerpo: { items, vendedor_id: elegido || null, negocio_cliente: negocioCliente, visitante, origen },
      });
      // Se recuerdan para la próxima vez en este teléfono; el carrito ya pedido se vacía.
      almacen.guardar(claveVendedor, elegido);
      if (negocioCliente) almacen.guardar(claveNegocio, negocioCliente);
      if (modo === 'carrito') {
        carrito.clear();
        guardarCarrito();
      }
      location.href = r.url;
    } catch (e) {
      mensaje($('#error-hoja'), e.message);
    } finally {
      boton.disabled = false;
    }
  });

  // --- Horario de pedidos -------------------------------------------------------------
  const punto = (t) => (t.endsWith('.') ? t : `${t}.`);
  const textoCerrado = () => `En este momento no se reciben pedidos. Horario: ${punto(horario.texto)}${horario.proxima ? ` Puede enviarlo ${punto(horario.proxima)}` : ''}`;
  function pintarHorario() {
    $('#aviso-horario').hidden = !cerrado();
    if (cerrado()) {
      $('#aviso-horario').replaceChildren(el('b', {}, 'Pedidos fuera de horario. '),
        `Puede ver las promociones y armar su carrito; lo envía ${punto(horario.proxima || 'en el próximo horario de atención')} Horario: ${punto(horario.texto)}`);
    }
    $('#pedir').disabled = cerrado();
    $('#pedir').textContent = cerrado() ? 'Pedidos fuera de horario' : 'Pedir por WhatsApp';
  }

  // --- Carga ---------------------------------------------------------------------
  const consulta = new URLSearchParams({ o: origen, visitante });
  const vendedorUrl = params.get('v');
  if (vendedorUrl) almacen.guardar(claveVendedorFijo, vendedorUrl);
  const vendedorFijo = vendedorUrl || almacen.leer(claveVendedorFijo);
  if (vendedorFijo) consulta.set('v', vendedorFijo);
  api(`${base}?${consulta}`)
    .then((r) => {
      datos = r;
      const n = r.negocio;
      horario = n.horario || null;
      // El vendedor del enlace ya no está: vuelve a ver la lista completa la próxima vez.
      if (vendedorFijo && !r.vendedor_de_tarjeta) almacen.borrar(claveVendedorFijo);
      aplicarMarca({ color_primario: n.color_primario, color_secundario: n.color_secundario });
      document.querySelector('meta[name="theme-color"]').content = '#ffffff';
      document.title = `Promociones · ${n.nombre}`;
      if (n.logo_url) {
        $('#logo').src = n.logo_url;
        $('#logo').alt = n.nombre;
        $('#logo').hidden = false;
      } else {
        $('#nombre-cabeza').textContent = n.nombre;
        $('#nombre-cabeza').hidden = false;
      }
      // Vendedor: el de la tarjeta que tocó; si no, el que eligió la última vez (si sigue activo).
      const recordado = almacen.leer(claveVendedor);
      if (r.vendedor_de_tarjeta) {
        elegido = r.vendedor_de_tarjeta;
        almacen.guardar(claveVendedor, elegido);
      } else if (recordado !== null && (recordado === '' ? n.con_numero_general : r.vendedores.some((x) => x.id === recordado))) {
        elegido = recordado;
      }
      cargarCarrito();
      pintarHorario();
      $('#carga').hidden = true;
      pintarLista();
      // Si llegó con #promo (ej. compartieron el enlace), se abre esa promoción.
      const p = r.promos.find((x) => x.id === location.hash.slice(1));
      if (p) {
        history.replaceState(null, '', location.pathname + location.search);
        history.pushState({ promo: p.id }, '', `#${p.id}`);
        abrir(p, false);
      } else {
        mostrar('lista');
      }
    })
    .catch((e) => {
      $('#carga').hidden = true;
      $('#caja-error').hidden = false;
      mensaje($('#error-carga'), e.message);
    });
})();
