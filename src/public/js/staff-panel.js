// RF-05 / RF-06: escanear QR → ver cliente → sumar sello o canjear premio.
(function () {
  const { $, api, mensaje, toast, aplicarMarca, circulosSellos, listaRuta, almacen, descargar, el, insigniaNivel } = window.NT;
  const token = almacen.leer('nt_staff_token');
  if (!token) return location.replace('/staff/login');

  let negocio = null;
  let cliente = null;
  let rol = 'staff'; // el administrador puede registrar compras sobre el tope
  let parada = null; // ruta de emprendedores: el puesto de este usuario (null = organizador)
  let lector = null;
  let ocupado = false;

  function salir() {
    almacen.borrar('nt_staff_token');
    location.replace('/staff/login');
  }
  $('#salir').addEventListener('click', salir);

  async function llamar(ruta, opciones = {}) {
    try {
      return await api(ruta, { ...opciones, token });
    } catch (e) {
      if (e.status === 401) salir();
      throw e;
    }
  }

  // --- Escáner -------------------------------------------------------------
  async function iniciarCamara() {
    mensaje($('#error-camara'), '');
    $('#activar-camara').hidden = true;
    if (!window.Html5Qrcode) return;
    try {
      lector = lector || new window.Html5Qrcode('lector', { verbose: false });
      await lector.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: (ancho, alto) => { const lado = Math.floor(Math.min(ancho, alto) * 0.7); return { width: lado, height: lado }; } },
        (texto) => alLeer(texto),
        () => {} // cada cuadro sin QR llama aquí; se ignora
      );
    } catch (e) {
      const sinHttps = !window.isSecureContext;
      mensaje($('#error-camara'), sinHttps
        ? 'La cámara solo funciona con HTTPS. Escriba el código manualmente.'
        : 'No se pudo usar la cámara. Revise el permiso del navegador o escriba el código.', 'aviso');
      $('#activar-camara').hidden = false;
    }
  }
  $('#activar-camara').addEventListener('click', iniciarCamara);

  function pausarCamara() {
    try { if (lector?.isScanning) lector.pause(true); } catch { /* ya pausado */ }
  }
  function reanudarCamara() {
    try { lector?.resume(); } catch { /* no estaba pausado */ }
  }

  async function alLeer(texto) {
    if (ocupado) return;
    ocupado = true;
    pausarCamara();
    if (navigator.vibrate) navigator.vibrate(60);
    await buscar(texto.trim());
    ocupado = false;
  }

  $('#form-manual').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const codigo = $('#codigo').value.trim().toUpperCase();
    if (!codigo) return;
    pausarCamara();
    await buscar(codigo);
  });

  // --- Cliente -------------------------------------------------------------
  async function buscar(codigo) {
    mensaje($('#error'), '');
    try {
      const r = await llamar(`/api/clientes/${encodeURIComponent(codigo)}`);
      mostrarCliente(r.cliente);
    } catch (e) {
      mensaje($('#error'), e.message);
      toast(e.message, 'error');
      setTimeout(reanudarCamara, 1500);
    }
  }

  // Nivel de la temporada (solo si el negocio usa niveles), en tarjetas o en puntos.
  function pintarNivel() {
    const nivel = cliente.nivel;
    $('#nivel').hidden = !nivel;
    if (!nivel) return;
    // Con cashback, la meta es lo comprado en la temporada: "Faltan ₡68 000 en compras".
    const cuanto = nivel.unidad === 'compras' ? `₡${numero(nivel.faltan)} en compras`
      : `${numero(nivel.faltan)} ${nivel.unidad === 'puntos'
        ? (nivel.faltan === 1 ? 'punto' : 'puntos') : (nivel.faltan === 1 ? 'tarjeta' : 'tarjetas')}`;
    $('#nivel').replaceChildren(
      el('strong', {}, insigniaNivel(nivel.nivel.clave, 30), `Nivel ${nivel.nivel.nombre}`),
      el('br'),
      el('small', {}, nivel.siguiente
        ? `${nivel.faltan === 1 ? 'Falta' : 'Faltan'} ${cuanto} para ${nivel.siguiente.nombre} · temporada hasta el ${nivel.fin}`
        : `Nivel máximo · temporada hasta el ${nivel.fin}`),
      ...(nivel.unidad !== 'tarjetas' && nivel.premio ? [el('br'), el('small', {}, `Beneficio: ${nivel.premio}`)] : []));
  }

  const numero = (n) => Number(n).toLocaleString('es-CR');
  // "12 500", "12.500" o "₡12500" → 12500
  const leerMonto = (texto) => Number.parseInt(String(texto).replace(/\D/g, ''), 10) || 0;

  // --- Programa de puntos ------------------------------------------------------
  function pintarPuntos() {
    const p = cliente.puntos;
    for (const id of ['#sellos', '#sumar', '#canjear', '#premio', '#form-usar-saldo']) $(id).hidden = true;
    $('#bloque-puntos').hidden = false;
    $('#bloque-catalogo').hidden = false;
    $('#sumar-puntos').textContent = '+ Sumar puntos';
    $('#contador').replaceChildren(numero(p.puntos), ' ', el('small', {}, p.puntos === 1 ? 'punto' : 'puntos'));
    $('#factura-opcional').textContent = p.factura_obligatoria ? '(obligatorio)' : '(opcional)';
    $('#factura').required = p.factura_obligatoria;
    $('#canjeados').textContent = `Premios canjeados: ${cliente.premios_canjeados}`;
    pintarNivel();
    calcularVistaPuntos();
    cargarCompras();
    $('#catalogo').replaceChildren(...(p.premios.length ? p.premios.map(filaPremio)
      : [el('p', { class: 'suave' }, 'El negocio todavía no tiene premios en el catálogo.')]));
  }

  // --- Últimas compras (puntos y cashback) ----------------------------------------
  // El administrador puede anular una (devolución o error al digitar): pide el motivo y
  // confirma; se restan los puntos o el saldo y la factura queda libre para registrarla bien.
  const fechaCompra = (iso) => new Date(iso).toLocaleString('es-CR', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  async function cargarCompras() {
    const id = cliente.id;
    $('#bloque-compras').hidden = true;
    let r;
    try {
      r = await llamar(`/api/clientes/${id}/compras`);
    } catch {
      return; // no es crítico: el resto del panel sigue funcionando
    }
    if (!cliente || cliente.id !== id || !r.compras.length) return;
    const ganado = (c) => (cliente.cashback ? colones(c.cantidad) : `${numero(c.cantidad)} pts`);
    $('#compras').replaceChildren(...r.compras.map((c) => {
      const fila = el('div', { class: `compra${c.anulada ? ' anulada' : ''}` },
        el('span', {}, el('strong', {}, colones(c.monto)), ' · +', ganado(c), el('br'),
          el('small', { class: 'suave' }, [fechaCompra(c.creado_en), c.factura && `Fact. ${c.factura}`, c.registro].filter(Boolean).join(' · ')),
          c.anulada ? [el('br'), el('small', { class: 'anulada-motivo' }, `Anulada: ${c.motivo || ''}`)] : null));
      if (r.puede_anular && !c.anulada) {
        const boton = el('button', { class: 'boton chico secundario', type: 'button' }, 'Anular');
        boton.addEventListener('click', () => {
          const motivo = el('input', { type: 'text', maxlength: 200, placeholder: 'Motivo (ej. devolución)', 'aria-label': 'Motivo de la anulación' });
          const confirmar = el('button', { class: 'boton chico peligro', type: 'button' }, 'Anular compra');
          confirmar.addEventListener('click', async () => {
            if (!motivo.value.trim()) return toast('Escriba el motivo de la anulación.', 'error');
            confirmar.disabled = true;
            try {
              const a = await llamar(`/api/clientes/${id}/compras/${c.id}/anular`, { metodo: 'POST', cuerpo: { motivo: motivo.value.trim() } });
              toast(`Compra anulada: -${cliente.cashback ? colones(a.puntos_restados) : `${numero(a.puntos_restados)} puntos`}`, 'exito');
              actualizar(a);
            } catch (e) {
              toast(e.message, 'error');
              confirmar.disabled = false;
            }
          });
          fila.append(el('div', { class: 'anular-form' }, motivo, confirmar));
          boton.remove();
          motivo.focus();
        });
        fila.append(boton);
      }
      return fila;
    }));
    $('#bloque-compras').hidden = false;
  }

  // --- Programa de cashback ----------------------------------------------------
  // Mismo formulario de compra que los puntos; en vez del catálogo, "Usar saldo".
  const colones = (n) => `₡${numero(n)}`;
  function pintarCashback() {
    const c = cliente.cashback;
    for (const id of ['#sellos', '#sumar', '#canjear', '#premio', '#bloque-catalogo']) $(id).hidden = true;
    $('#bloque-puntos').hidden = false;
    $('#form-usar-saldo').hidden = false;
    $('#sumar-puntos').textContent = '+ Sumar cashback';
    $('#contador').replaceChildren(colones(c.saldo), ' ', el('small', {}, 'de saldo'));
    $('#factura-opcional').textContent = c.factura_obligatoria ? '(obligatorio)' : '(opcional)';
    $('#factura').required = c.factura_obligatoria;
    $('#canjeados').textContent = `Veces que usó su saldo: ${cliente.premios_canjeados}`;
    pintarNivel();
    calcularVistaPuntos();
    reiniciarUsoSaldo();
    cargarCompras();
    $('#monto-saldo').disabled = !c.puede_usar;
    $('#usar-todo').disabled = !c.puede_usar;
    $('#vista-saldo').textContent = c.puede_usar
      ? `Disponible: ${colones(c.saldo)}. El resto de la compra se paga normal.`
      : c.minimo && c.saldo > 0
        ? `Podrá usarlo cuando llegue a ${colones(c.minimo)} (le faltan ${colones(c.faltan_para_usar)}).`
        : 'Todavía no tiene saldo para usar.';
  }

  // Usar el saldo pide confirmación con un segundo toque, como los canjes.
  let usoArmado = false;
  function reiniciarUsoSaldo() {
    usoArmado = false;
    $('#usar-saldo').textContent = 'Usar saldo';
    $('#usar-saldo').disabled = !cliente?.cashback?.puede_usar;
  }
  $('#usar-todo').addEventListener('click', () => {
    $('#monto-saldo').value = numero(cliente.cashback.saldo);
    reiniciarUsoSaldo();
  });
  $('#monto-saldo').addEventListener('input', reiniciarUsoSaldo);
  $('#form-usar-saldo').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const c = cliente.cashback;
    const monto = leerMonto($('#monto-saldo').value);
    if (!monto) return toast('Escriba cuánto del saldo va a usar.', 'error');
    if (monto > c.saldo) return toast(`El cliente solo tiene ${colones(c.saldo)}.`, 'error');
    if (!usoArmado) {
      usoArmado = true;
      $('#usar-saldo').textContent = `Confirmar ${colones(monto)}`;
      setTimeout(() => { if (usoArmado) reiniciarUsoSaldo(); }, 5000);
      return;
    }
    $('#usar-saldo').disabled = true;
    try {
      const r = await llamar(`/api/clientes/${cliente.id}/usar-saldo`, { metodo: 'POST', cuerpo: { monto } });
      cliente = r.cliente;
      $('#monto-saldo').value = '';
      pintarCashback();
      toast(`Descuente ${colones(r.usado)} de la compra ✓ (le quedan ${colones(r.puntos_actuales)})`, 'exito');
    } catch (e) {
      toast(e.message, 'error');
      reiniciarUsoSaldo();
    }
  });

  // Cuántos puntos o cuánto cashback daría el monto escrito (el servidor hace la cuenta de verdad).
  function calcularVistaPuntos() {
    const p = cliente?.puntos || cliente?.cashback;
    if (!p) return;
    const monto = leerMonto($('#monto').value);
    const partes = [`Regla: ${p.regla}.`];
    if (cliente.cashback) {
      const dara = Math.floor((monto * p.porcentaje) / 100 + 1e-9);
      if (monto) partes.push(dara ? `Esta compra suma ${colones(dara)} de saldo.` : 'Ese monto es muy bajo para sumar cashback.');
    } else {
      const dara = Math.floor(monto / p.colones_por_punto);
      if (monto) partes.push(dara ? `Esta compra suma ${numero(dara)} ${dara === 1 ? 'punto' : 'puntos'}.` : 'Ese monto no alcanza para un punto.');
    }
    if (p.tope_compra && monto > p.tope_compra) {
      partes.push(rol === 'administrador'
        ? `Supera el tope de ₡${numero(p.tope_compra)}: como administrador puede registrarla.`
        : `Supera el tope de ₡${numero(p.tope_compra)}: solo un administrador puede registrarla.`);
    }
    $('#vista-puntos').textContent = partes.join(' ');
  }
  $('#monto').addEventListener('input', calcularVistaPuntos);

  $('#form-puntos').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const boton = $('#sumar-puntos');
    const monto = leerMonto($('#monto').value);
    if (!monto) return toast('Escriba el monto de la compra.', 'error');
    if ((cliente.puntos || cliente.cashback).factura_obligatoria && !$('#factura').value.trim()) {
      return toast('Escriba el número de factura.', 'error');
    }
    boton.disabled = true; // evita sumar dos veces por un doble toque
    try {
      const r = await llamar(`/api/clientes/${cliente.id}/puntos`, {
        metodo: 'POST', cuerpo: { monto, factura: $('#factura').value.trim() || null },
      });
      cliente = r.cliente;
      $('#monto').value = '';
      $('#factura').value = '';
      const nivel = r.subio_de_nivel && r.cliente?.nivel?.nivel;
      const subio = nivel ? ` · ¡Subió a nivel ${nivel.nombre}!` : '';
      if (cliente.cashback) {
        pintarCashback();
        toast(`+${colones(r.puntos_sumados)} de cashback ✓ (saldo ${colones(r.puntos_actuales)})${subio}`, 'exito');
      } else {
        pintarPuntos();
        toast(`+${numero(r.puntos_sumados)} puntos ✓ (lleva ${numero(r.puntos_actuales)})${subio}`, 'exito');
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setTimeout(() => { boton.disabled = false; }, 1200);
    }
  });

  // Cada premio con su botón; el canje pide confirmación con un segundo toque.
  function filaPremio(premio) {
    const boton = el('button', { class: 'boton chico', type: 'button' }, 'Canjear');
    boton.disabled = !premio.alcanza;
    let armado = false;
    boton.addEventListener('click', async () => {
      if (!armado) {
        armado = true;
        boton.textContent = 'Confirmar';
        boton.className = 'boton chico exito';
        setTimeout(() => { if (armado) { armado = false; boton.textContent = 'Canjear'; boton.className = 'boton chico'; } }, 5000);
        return;
      }
      boton.disabled = true;
      try {
        const r = await llamar(`/api/clientes/${cliente.id}/canje-puntos`, { metodo: 'POST', cuerpo: { premio_id: premio.id } });
        cliente = r.cliente;
        pintarPuntos();
        toast(`Entregue: ${r.premio} ✓ (quedan ${numero(r.puntos_actuales)} puntos)`, 'exito');
      } catch (e) {
        toast(e.message, 'error');
        boton.disabled = false;
      }
    });
    return el('div', { class: `fila-premio${premio.alcanza ? '' : ' no-alcanza'}` },
      el('span', {}, el('strong', {}, premio.nombre), el('br'), el('small', { class: 'suave' }, `${numero(premio.puntos)} puntos`)),
      boton);
  }

  // --- Premios sorpresa ----------------------------------------------------------
  // Los que el cliente ganó al azar y faltan por entregar. nuevaId: la que acaba de salir.
  function pintarSorpresas(nuevaId = null) {
    const lista = cliente.sorpresas || [];
    $('#sorpresas').hidden = !lista.length;
    $('#sorpresas').replaceChildren(...lista.map((s) => filaSorpresa(s, s.id === nuevaId)));
  }

  function filaSorpresa(sorpresa, nueva) {
    const boton = el('button', { class: 'boton chico exito', type: 'button' }, 'Entregar');
    let armado = false;
    boton.addEventListener('click', async () => {
      if (!armado) { // dos toques, como el canje
        armado = true;
        boton.textContent = 'Confirmar';
        setTimeout(() => { if (armado) { armado = false; boton.textContent = 'Entregar'; } }, 5000);
        return;
      }
      boton.disabled = true;
      try {
        const r = await llamar(`/api/clientes/${cliente.id}/sorpresas/${sorpresa.id}/entregar`, { metodo: 'POST' });
        cliente = r.cliente;
        pintarSellos();
        toast(`Premio sorpresa entregado ✓ (${r.premio})`, 'exito');
      } catch (e) {
        toast(e.message, 'error');
        boton.disabled = false;
      }
    });
    return el('div', { class: `fila-premio${nueva ? ' nueva' : ''}` },
      el('span', {}, el('strong', {}, `🎁 ${sorpresa.premio}`), el('br'),
        el('small', { class: 'suave' }, `Premio sorpresa · salió en la estampa ${sorpresa.estampa}`)),
      boton);
  }

  // --- Ruta de emprendedores ---------------------------------------------------
  // El usuario de un puesto pone SU estampa; el organizador (sin puesto) entrega el premio.
  function pintarRuta() {
    const r = cliente.ruta;
    $('#bloque-puntos').hidden = true;
    $('#sellos').hidden = false;
    $('#contador').replaceChildren(String(r.visitadas.length), ' ', el('small', {}, `de ${r.total} puestos`));
    $('#sellos').replaceChildren(listaRuta(r));
    const puedePoner = Boolean(r.mi_parada) && !r.ya_visitada;
    $('#sumar').hidden = !puedePoner;
    if (r.mi_parada) $('#sumar').textContent = `+ Poner estampa de ${r.mi_parada.nombre}`;
    const aviso = r.mi_parada
      ? (r.ya_visitada ? `✓ Ya tiene la estampa de ${r.mi_parada.nombre}.` : '')
      : (r.canjeado ? '' : r.premio_disponible ? '' : `Le faltan ${r.meta - r.visitadas.length} puestos para el premio.`);
    mensaje($('#aviso-ruta'), aviso, r.ya_visitada ? 'exito' : 'aviso');
    $('#premio').hidden = !(r.premio_disponible || r.canjeado);
    $('#premio').textContent = r.canjeado ? '✓ Ya retiró el premio de la ruta.'
      : r.premio_disponible ? (r.mi_parada ? `🎉 ¡Completó la ruta! El premio se retira en ${negocio.nombre}.`
        : `🎉 Ruta completa. Premio: ${cliente.descripcion_premio}`) : '';
    // Solo el organizador entrega el premio.
    $('#canjear').hidden = !(r.premio_disponible && !r.mi_parada);
    reiniciarCanje();
    $('#canjeados').textContent = '';
    $('#nivel').hidden = true;
  }

  // --- Quitar (solo el administrador) -------------------------------------------
  // Para corregir un error: quita estampas, puntos o saldo, o en la ruta la estampa de un puesto.
  function pintarQuitar() {
    const caja = $('#bloque-quitar');
    const hay = cliente.ruta ? cliente.ruta.visitadas.length > 0
      : cliente.cashback ? cliente.cashback.saldo > 0
        : cliente.puntos ? cliente.puntos.puntos > 0 : cliente.sellos_actuales > 0;
    caja.hidden = rol !== 'administrador' || !hay;
    if (caja.hidden) return caja.replaceChildren();
    const que = cliente.ruta ? 'una estampa de la ruta' : cliente.cashback ? 'saldo' : cliente.puntos ? 'puntos' : 'estampas';
    const abrir = el('button', { class: 'enlace-boton', type: 'button' }, `Quitar ${que}…`);
    caja.replaceChildren(abrir);
    abrir.addEventListener('click', () => {
      const motivo = el('input', { type: 'text', maxlength: 200, placeholder: 'Motivo (ej. se sumó de más)', 'aria-label': 'Motivo' });
      let control;
      if (cliente.ruta) {
        control = el('select', { 'aria-label': 'Puesto' }, ...cliente.ruta.visitadas.map((p) => el('option', { value: p.id }, p.nombre)));
      } else {
        const max = cliente.cashback ? cliente.cashback.saldo : cliente.puntos ? cliente.puntos.puntos : cliente.sellos_actuales;
        control = el('input', { type: 'number', min: 1, max, value: 1, inputmode: 'numeric', 'aria-label': 'Cantidad', style: 'max-width:7rem' });
      }
      const etiqueta = cliente.ruta ? 'Puesto' : cliente.cashback ? 'Saldo a quitar (₡)' : cliente.puntos ? 'Puntos a quitar' : 'Estampas a quitar';
      const confirmar = el('button', { class: 'boton chico peligro', type: 'button' }, 'Quitar');
      confirmar.addEventListener('click', async () => {
        if (!motivo.value.trim()) return toast('Escriba el motivo.', 'error');
        const cuerpo = { motivo: motivo.value.trim() };
        if (cliente.ruta) cuerpo.parada = control.value;
        else cuerpo.cantidad = leerMonto(control.value);
        if (!cliente.ruta && !cuerpo.cantidad) return toast('Escriba cuánto quiere quitar.', 'error');
        confirmar.disabled = true;
        try {
          const r = await llamar(`/api/clientes/${cliente.id}/quitar`, { metodo: 'POST', cuerpo });
          toast('Listo: se quitó y quedó anotado con el motivo', 'exito');
          actualizar(r);
        } catch (e) {
          toast(e.message, 'error');
          confirmar.disabled = false;
        }
      });
      caja.replaceChildren(el('div', { class: 'quitar-form' },
        el('label', {}, etiqueta), control, motivo,
        el('div', { class: 'fila' }, confirmar, el('button', { class: 'boton chico secundario', type: 'button', onclick: pintarQuitar }, 'Cancelar'))));
      motivo.focus();
    });
  }

  function pintarSellos(nuevaSorpresa = null) {
    pintarSorpresas(nuevaSorpresa);
    pintarQuitar();
    if (cliente.ruta) return pintarRuta();
    mensaje($('#aviso-ruta'), '');
    if (cliente.puntos) return pintarPuntos();
    if (cliente.cashback) return pintarCashback();
    $('#bloque-puntos').hidden = true;
    for (const id of ['#sellos', '#sumar']) $(id).hidden = false;
    const meta = cliente.sellos_para_premio;
    $('#contador').replaceChildren(String(cliente.sellos_actuales), ' ', el('small', {}, `de ${meta} sellos`));
    $('#sellos').replaceChildren(circulosSellos(Math.min(cliente.sellos_actuales, meta), meta));
    const disponible = cliente.sellos_actuales >= meta;
    $('#premio').hidden = !disponible;
    $('#premio').textContent = disponible ? `🎉 Premio disponible: ${cliente.descripcion_premio}` : '';
    $('#canjear').hidden = !disponible;
    reiniciarCanje();
    $('#canjeados').textContent = `Premios canjeados: ${cliente.premios_canjeados}`;
    pintarNivel();
  }

  function mostrarCliente(datos) {
    cliente = datos;
    $('#seccion-escaner').hidden = true;
    $('#seccion-cliente').hidden = false;
    $('#cliente-codigo').textContent = cliente.codigo_qr;
    $('#bloque-compras').hidden = true;
    $('#cliente-nombre').textContent = cliente.nombre;
    // Clientes que son negocios: el nombre comercial (y su cédula) debajo del nombre.
    const comercial = [cliente.codigo_externo && `Cliente N.º ${cliente.codigo_externo}`,
      cliente.nombre_comercial !== cliente.nombre ? cliente.nombre_comercial : null, cliente.identificacion && `Céd. ${cliente.identificacion}`].filter(Boolean).join(' · ');
    $('#cliente-comercial').textContent = comercial;
    $('#cliente-comercial').hidden = !comercial;
    $('#codigo').value = '';
    pintarSellos();
    window.scrollTo({ top: 0 });
  }

  $('#otro').addEventListener('click', () => {
    cliente = null;
    mensaje($('#error'), '');
    $('#seccion-cliente').hidden = true;
    $('#seccion-escaner').hidden = false;
    reanudarCamara();
  });

  // Aplica la respuesta de sumar/canjear a la vista (trae el cliente al día, con su nivel).
  function actualizar(r) {
    if (r.cliente) cliente = r.cliente;
    else Object.assign(cliente, {
      sellos_actuales: r.sellos_actuales, premios_canjeados: r.premios_canjeados, sellos_para_premio: r.sellos_para_premio,
    });
    pintarSellos(r.sorpresa?.id);
  }

  $('#sumar').addEventListener('click', async () => {
    const boton = $('#sumar');
    boton.disabled = true; // evita sumar dos sellos por un doble toque
    try {
      if (cliente.ruta) {
        const r = await llamar(`/api/clientes/${cliente.id}/parada`, { metodo: 'POST' });
        actualizar(r);
        toast(r.premio_disponible ? `¡Estampa puesta! Completó la ruta 🎉` : `Estampa de ${r.parada.nombre} ✓ (${r.sellos_actuales}/${r.total_paradas})`, 'exito');
        return;
      }
      const r = await llamar(`/api/clientes/${cliente.id}/sello`, { metodo: 'POST' });
      actualizar(r);
      if (r.sorpresa) {
        // Salió un premio sorpresa en esta estampa: que el staff no se lo pierda.
        toast(`🎁 ¡Premio sorpresa! Entréguele: ${r.sorpresa.premio}`, 'exito');
        navigator.vibrate?.([120, 60, 120]);
      } else {
        toast(r.premio_disponible ? '¡Sello sumado! Premio disponible 🎉' : `Sello sumado ✓ (${r.sellos_actuales}/${r.sellos_para_premio})`, 'exito');
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setTimeout(() => { boton.disabled = false; }, 1200);
    }
  });

  // Canje en dos pasos: el primer toque pide confirmación.
  let confirmando = false;
  function reiniciarCanje() {
    confirmando = false;
    $('#canjear').textContent = 'Canjear premio';
  }
  $('#canjear').addEventListener('click', async () => {
    const boton = $('#canjear');
    if (!confirmando) {
      confirmando = true;
      boton.textContent = `Confirmar: entregar ${cliente.descripcion_premio}`;
      setTimeout(() => { if (confirmando) reiniciarCanje(); }, 5000);
      return;
    }
    boton.disabled = true;
    try {
      const r = await llamar(`/api/clientes/${cliente.id}/canje`, { metodo: 'POST' });
      actualizar(r);
      const nivel = r.subio_de_nivel && r.cliente?.nivel?.nivel;
      toast(nivel ? `Premio canjeado ✓ ¡Subió a nivel ${nivel.nombre}!` : 'Premio canjeado ✓', 'exito');
      if (cliente.ruta) cargarResumenRuta();
    } catch (e) {
      toast(e.message, 'error');
      reiniciarCanje();
    } finally {
      boton.disabled = false;
    }
  });

  // Resumen de la ruta (organizador): visitas de cada puesto y premios entregados.
  async function cargarResumenRuta() {
    try {
      const r = await llamar('/api/staff/ruta');
      const dato = (valor, texto) => el('div', { class: 'dato-ruta' }, el('strong', {}, numero(valor)), el('span', {}, texto));
      const mayor = Math.max(1, ...r.paradas.map((p) => p.visitas));
      $('#resumen-ruta').replaceChildren(
        el('div', { class: 'datos-ruta' },
          dato(r.inscritos, 'personas inscritas'),
          dato(r.completaron, r.meta >= r.total ? 'completaron la ruta' : `llegaron a ${r.meta} puestos`),
          dato(r.premios_entregados, 'premios entregados')),
        el('h4', { style: 'margin:1rem 0 0.4rem' }, 'Visitas por emprendimiento'),
        ...r.paradas.map((p) => el('div', { class: 'barra-ruta' },
          el('span', { class: 'nombre' }, p.logo_url ? el('img', { src: p.logo_url, alt: '' }) : null, p.nombre),
          el('span', { class: 'pista' }, el('i', { style: `width:${Math.round((p.visitas / mayor) * 100)}%` })),
          el('span', { class: 'cuanto' }, numero(p.visitas), p.primeras ? el('small', {}, ` · ${numero(p.primeras)} empezaron aquí`) : null))));
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  $('#recargar-ruta').addEventListener('click', cargarResumenRuta);

  // --- Exportación ---------------------------------------------------------
  async function exportar(tipo) {
    try {
      await descargar(`/api/negocios/${encodeURIComponent(negocio.slug)}/clientes/export?tipo=${tipo}`, token);
    } catch (e) {
      toast(e.message, 'error');
    }
  }
  $('#exportar-clientes').addEventListener('click', () => exportar('clientes'));
  $('#exportar-eventos').addEventListener('click', () => exportar('eventos'));

  // --- Inicio --------------------------------------------------------------
  llamar('/api/staff/yo')
    .then((r) => {
      negocio = r.negocio;
      aplicarMarca(negocio);
      $('#titulo').textContent = negocio.nombre;
      document.title = `Staff · ${negocio.nombre}`;
      rol = r.staff.rol;
      $('#ir-analisis').hidden = rol !== 'administrador'; // solo el dueño ve el análisis
      // y los mensajes a clientes, si Nanotap los activó para el negocio
      $('#ir-mensajes').hidden = rol !== 'administrador' || !negocio.notificaciones_activas;
      $('#ir-promos').hidden = rol !== 'administrador' || !negocio.promos_activas;
      if (negocio.pide_codigo_cliente) {
        $('label[for="codigo"]').replaceChildren('Código de cliente, cédula o código de la tarjeta');
        $('#codigo').placeholder = '1043';
      } else if (negocio.clientes_empresa) {
        $('label[for="codigo"]').replaceChildren('Código de la tarjeta o cédula del local ', el('span', { class: 'opcional' }, '(basta con los 8 caracteres del final del código)'));
        $('#codigo').placeholder = 'D5471AC9 o 3-101-123456';
      }
      $('#ir-importar').hidden = rol !== 'administrador' || !['puntos', 'cashback'].includes(negocio.tipo_programa);
      if (negocio.tipo_programa === 'puntos') {
        document.title = `Staff · ${negocio.nombre} · Puntos`;
        $('#exportar-eventos').textContent = 'Historial de puntos';
      }
      if (negocio.tipo_programa === 'ruta') {
        parada = r.staff.parada;
        // El puesto ve su nombre arriba; el organizador, el resumen de la ruta.
        $('#titulo').textContent = parada ? `${parada.nombre} · ${negocio.nombre}` : negocio.nombre;
        document.title = `Staff · ${parada ? parada.nombre : negocio.nombre} · Ruta`;
        $('#exportar-eventos').textContent = 'Historial de estampas';
        if (rol === 'administrador') { $('#seccion-ruta').hidden = false; cargarResumenRuta(); }
        if (!parada && rol !== 'administrador') {
          mensaje($('#error'), 'Este usuario no tiene un emprendimiento asignado: solo puede entregar el premio de la ruta.', 'aviso');
        }
      }
      if (negocio.tipo_programa === 'cashback') {
        document.title = `Staff · ${negocio.nombre} · Cashback`;
        $('#exportar-eventos').textContent = 'Historial de cashback';
      }
      iniciarCamara();
    })
    .catch((e) => mensaje($('#error'), e.message));
})();
