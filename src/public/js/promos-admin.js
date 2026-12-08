// Panel de promociones con pedido por WhatsApp (administrador del negocio y operador).
//   NT.promosAdmin.montar(contenedor, { negocioId, token, operador, alNoAutorizado })
// Pestañas: Promociones, Vendedores, Análisis, Historial y Ajustes. Todo texto de la base
// de datos se inserta como texto (el() de comun.js).
(function () {
  const { el, api, toast, mensaje, descargar } = window.NT;
  const numero = new Intl.NumberFormat('es-CR');
  const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic'];
  const ESTADOS = { visible: ['Visible', 'ok'], programada: ['Programada', 'prog'], vencida: ['Vencida', 'venc'], oculta: ['Oculta', 'venc'] };
  const ORIGENES = { nfc: 'Tarjeta NFC', qr: 'QR', enlace: 'Enlace' };
  const PERIODOS = [['7d', '7 días'], ['30d', '30 días'], ['90d', '90 días']];

  const fechaCorta = (iso) => {
    if (!iso) return '';
    const [, m, d] = iso.split('-').map(Number);
    return `${d} ${MESES[m - 1]}`;
  };
  const fechaHora = (iso) => new Intl.DateTimeFormat('es-CR', { timeZone: 'America/Costa_Rica', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const vigencia = (p) => (p.inicio || p.fin ? `${p.inicio ? fechaCorta(p.inicio) : 'Ya'} → ${p.fin ? fechaCorta(p.fin) : 'sin fin'}` : 'Siempre');
  const iniciales = (nombre) => nombre.split(/\s+/).filter(Boolean).slice(0, 2).map((x) => x[0].toUpperCase()).join('');
  const telefonoBonito = (t) => (t.length === 8 ? `${t.slice(0, 4)}-${t.slice(4)}` : `+${t}`);
  const colones = (n) => `₡${numero.format(n)}`;
  // Precio en la lista del panel: la oferta y el normal tachado.
  const precioCorto = (p) => (p.precio || p.precio_oferta ? [
    el('b', {}, colones(p.precio_oferta || p.precio)),
    p.precio && p.precio_oferta ? el('s', {}, colones(p.precio)) : null,
    p.precio_unidad ? ` ${p.precio_unidad}` : null] : null);
  const normalizar = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const cambio = (actual, anterior) => {
    if (!anterior) return actual ? 'nuevo' : '';
    const p = Math.round(((actual - anterior) / anterior) * 100);
    return `${p >= 0 ? '▲' : '▼'} ${Math.abs(p)} %`;
  };

  function montar(contenedor, { negocioId, token, operador = false, alNoAutorizado = () => {} }) {
    const raiz = `/api/promos/admin/${negocioId}`;
    let estado = null; // respuesta de GET /admin/:id
    let pestana = 'promos';
    let periodo = '30d';
    let paginaHistorial = 1;
    let filtroTexto = ''; // filtro de la lista de promociones del panel
    let filtroCategoria = ''; // '' = todas, 'sin' = sin categoría
    const nombreCategoria = (id) => estado.categorias.find((c) => c.id === id)?.nombre || null;

    async function llamar(ruta, opciones = {}) {
      try {
        return await api(`${raiz}${ruta}`, { ...opciones, token });
      } catch (e) {
        if (e.status === 401) alNoAutorizado();
        throw e;
      }
    }
    async function subir(ruta, archivo) {
      const r = await fetch(`${raiz}${ruta}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': archivo.type || 'application/octet-stream' }, body: archivo,
      }).catch(() => { throw new Error('No hay conexión. Revise su internet e intente de nuevo.'); });
      const datos = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(datos.error || 'No se pudo subir el archivo.');
      return datos;
    }

    const error = el('div', { class: 'mensaje error', hidden: true });
    const cuerpo = el('div', { class: 'pa-cuerpo' });
    const tabs = el('div', { class: 'pa-tabs', role: 'tablist' });
    const enlaces = el('div', { class: 'pa-enlaces' });
    contenedor.replaceChildren(enlaces, tabs, error, cuerpo);

    function pintarTabs() {
      const lista = [['promos', 'Promociones'], ['vendedores', 'Vendedores'], ['analisis', 'Análisis'], ['historial', 'Historial'], ['ajustes', 'Ajustes']];
      tabs.replaceChildren(...lista.map(([clave, texto]) => el('button', {
        class: `pa-tab${pestana === clave ? ' activa' : ''}`, type: 'button', role: 'tab', 'aria-selected': pestana === clave ? 'true' : 'false',
        onclick: () => { pestana = clave; pintarTabs(); pintar(); },
      }, texto)));
    }

    // Enlaces de la página: para tarjetas NFC y para QR (cada uno cuenta su origen en el análisis).
    function pintarEnlaces() {
      const url = `${location.origin}/${estado.negocio.slug}/promos`;
      const avisoInactivas = operador && !estado.ajustes.promos_activas
        ? el('div', { class: 'mensaje aviso fila', style: 'align-items:center;justify-content:space-between' },
          el('span', {}, 'La página está apagada: quien abre el enlace ve «no está disponible» y el administrador del negocio no puede editarla.'),
          el('button', {
            class: 'boton chico', type: 'button',
            onclick: async (evento) => {
              const boton = evento.currentTarget; // después del await, currentTarget ya es null
              boton.disabled = true;
              try {
                await llamar('/ajustes', { metodo: 'PATCH', cuerpo: { promos_activas: true } });
                toast('Página de promociones activada', 'exito');
                await cargar();
              } catch (e) {
                toast(e.message, 'error');
                boton.disabled = false;
              }
            },
          }, 'Activar ahora')) : null;
      enlaces.replaceChildren(...[avisoInactivas].filter(Boolean), el('div', { class: 'fila pa-fila-enlace' },
        el('span', { class: 'suave' }, 'Página de promociones: ', el('a', { href: url, target: '_blank', rel: 'noopener' }, url.replace(/^https?:\/\//, ''))),
        botonEnlace('Enlace para tarjetas NFC', { o: 'nfc' }),
        botonEnlace('QR para imprimir', { o: 'qr' }, true)));
    }

    // Copia el enlace (NFC) o descarga el QR (impreso); con v = el de un vendedor.
    function botonEnlace(texto, consulta, conQr = false, archivo = 'qr-promociones') {
      return el('button', {
        class: 'boton chico secundario', type: 'button',
        onclick: async () => {
          try {
            const r = await llamar(`/enlace?${new URLSearchParams(consulta)}`);
            if (conQr) {
              const a = el('a', { href: r.qr, download: `${archivo}.png` });
              document.body.append(a);
              a.click();
              a.remove();
              toast('QR descargado', 'exito');
            } else {
              await navigator.clipboard.writeText(r.url).then(() => toast('Enlace copiado: grábelo en la tarjeta NFC', 'exito'),
                () => window.prompt('Copie este enlace para la tarjeta NFC:', r.url));
            }
          } catch (e) { toast(e.message, 'error'); }
        },
      }, texto);
    }

    async function cargar() {
      try {
        estado = await llamar('');
        mensaje(error, '');
        pintarEnlaces();
        pintarTabs();
        pintar();
      } catch (e) {
        mensaje(error, e.message);
      }
    }

    function pintar() {
      if (pestana === 'promos') return pintarPromos();
      if (pestana === 'vendedores') return pintarVendedores();
      if (pestana === 'analisis') return pintarAnalisis();
      if (pestana === 'historial') return pintarHistorial();
      return pintarAjustes();
    }

    // --- Promociones --------------------------------------------------------------
    function campo(etiqueta, control, ayuda) {
      return el('div', { class: 'campo' }, el('label', {}, etiqueta), control, ayuda ? el('p', { class: 'ayuda' }, ayuda) : null);
    }

    // Formulario de una promoción (nueva si p es null). Al guardar sube la foto y el PDF elegidos.
    function formularioPromo(p, alTerminar) {
      const titulo = el('input', { type: 'text', maxlength: 80, value: p?.titulo || '', placeholder: 'Ej. 2x1 en cajas de 24' });
      const descripcion = el('textarea', { rows: 3, maxlength: 800, placeholder: 'Detalles, condiciones, productos incluidos…' });
      descripcion.value = p?.descripcion || '';
      const inicio = el('input', { type: 'date', value: p?.inicio || '' });
      const fin = el('input', { type: 'date', value: p?.fin || '' });
      const foto = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
      const pdf = el('input', { type: 'file', accept: 'application/pdf' });
      const precio = el('input', { type: 'text', inputmode: 'numeric', placeholder: 'Ej. 15000', value: p?.precio ?? '' });
      const oferta = el('input', { type: 'text', inputmode: 'numeric', placeholder: 'Ej. 12500', value: p?.precio_oferta ?? '' });
      const unidad = el('input', { type: 'text', maxlength: 20, placeholder: 'Ej. por caja', value: p?.precio_unidad || '' });
      const categoria = el('select', {}, el('option', { value: '' }, 'Sin categoría'),
        ...estado.categorias.map((c) => el('option', { value: c.id, selected: p?.categoria_id === c.id }, c.nombre)));
      const propio = el('textarea', { rows: 2, maxlength: 500, placeholder: estado.ajustes.promos_mensaje || estado.mensaje_predeterminado });
      propio.value = p?.mensaje || '';
      const err = el('div', { class: 'mensaje error', hidden: true });
      const guardar = el('button', { class: 'boton', type: 'submit' }, p ? 'Guardar cambios' : 'Publicar promoción');
      const quitar = (tipo, texto) => el('button', {
        class: 'boton chico secundario', type: 'button',
        onclick: async () => {
          try {
            await llamar(`/promos/${p.id}/archivo?tipo=${tipo}`, { metodo: 'DELETE' });
            toast(`${texto} quitado`, 'exito');
            await cargar();
          } catch (e) { toast(e.message, 'error'); }
        },
      }, `Quitar ${texto.toLowerCase()}`);

      const form = el('form', { class: 'pa-form', novalidate: true },
        el('div', { class: 'fila' }, campo('Título', titulo), campo('Categoría', categoria, estado.categorias.length ? null : 'Créelas abajo, en «Categorías».')),
        el('div', { class: 'fila' }, campo('Desde (opcional)', inicio), campo('Hasta (opcional)', fin)),
        el('div', { class: 'fila' },
          campo('Precio normal ₡ (opcional)', precio, 'Con descuento, se ve tachado.'),
          campo('Precio con descuento ₡ (opcional)', oferta, 'El que paga el cliente; se ve grande y en color.'),
          campo('Unidad (opcional)', unidad)),
        campo('Descripción (opcional)', descripcion),
        el('div', { class: 'fila' },
          campo(p?.imagen_url ? 'Cambiar la foto' : 'Foto', foto, 'JPG, PNG o WebP. Se ve en la lista y en grande al abrirla.'),
          campo(p?.pdf_url ? 'Cambiar el PDF' : 'PDF (opcional)', pdf, 'Catálogo o volante, hasta 15 MB. Aparece el botón «Ver el PDF».')),
        p?.imagen_url || p?.pdf_url ? el('div', { class: 'fila', style: 'margin:-0.4rem 0 0.8rem' },
          p.imagen_url ? quitar('imagen', 'Foto') : null, p.pdf_url ? quitar('pdf', 'PDF') : null) : null,
        el('details', { class: 'pa-detalles', open: Boolean(p?.mensaje) },
          el('summary', {}, 'Mensaje de WhatsApp propio para esta promoción'),
          campo('Mensaje', propio, `Si lo deja vacío se usa el de Ajustes. Puede usar ${estado.etiquetas.join(', ')}.`)),
        err,
        el('div', { class: 'fila' }, guardar, p ? el('button', { class: 'boton secundario', type: 'button', onclick: alTerminar }, 'Cancelar') : null));

      form.addEventListener('submit', async (evento) => {
        evento.preventDefault();
        mensaje(err, '');
        if (!titulo.value.trim()) return mensaje(err, 'Escriba el título de la promoción.');
        if (!p && !foto.files[0] && !pdf.files[0] && !descripcion.value.trim()) {
          return mensaje(err, 'Suba una foto o un PDF, o escriba una descripción.');
        }
        guardar.disabled = true;
        try {
          const datos = { titulo: titulo.value, descripcion: descripcion.value, inicio: inicio.value || null, fin: fin.value || null, mensaje: propio.value, categoria_id: categoria.value || null,
            precio: precio.value.trim() || null, precio_oferta: oferta.value.trim() || null, precio_unidad: unidad.value };
          const r = p ? await llamar(`/promos/${p.id}`, { metodo: 'PATCH', cuerpo: datos })
            : await llamar('/promos', { metodo: 'POST', cuerpo: datos });
          const problemas = [];
          if (foto.files[0]) await subir(`/promos/${r.promo.id}/archivo?tipo=imagen`, foto.files[0]).catch((e) => problemas.push(`La foto: ${e.message}`));
          if (pdf.files[0]) await subir(`/promos/${r.promo.id}/archivo?tipo=pdf`, pdf.files[0]).catch((e) => problemas.push(`El PDF: ${e.message}`));
          if (problemas.length) toast(problemas.join(' '), 'error');
          else toast(p ? 'Promoción guardada' : 'Promoción publicada', 'exito');
          await cargar();
        } catch (e) {
          mensaje(err, e.message);
        } finally {
          guardar.disabled = false;
        }
      });
      return form;
    }

    async function mover(i, paso) {
      const ids = estado.promos.map((p) => p.id);
      [ids[i], ids[i + paso]] = [ids[i + paso], ids[i]];
      try {
        await llamar('/promos-orden', { metodo: 'POST', cuerpo: { ids } });
        await cargar();
      } catch (e) { toast(e.message, 'error'); }
    }

    // Borrar en dos toques (el segundo dentro de 5 segundos).
    function botonBorrar(alConfirmar, texto = 'Borrar') {
      let armado = false;
      const b = el('button', { class: 'boton chico secundario', type: 'button' }, texto);
      b.addEventListener('click', async () => {
        if (!armado) {
          armado = true;
          b.textContent = '¿Seguro? Toque otra vez';
          b.classList.add('peligro');
          setTimeout(() => { armado = false; b.textContent = texto; b.classList.remove('peligro'); }, 5000);
          return;
        }
        try { await alConfirmar(); } catch (e) { toast(e.message, 'error'); }
      });
      return b;
    }

    function filaPromo(p, i) {
      const [textoEstado, claseEstado] = ESTADOS[p.estado];
      const mini = p.imagen_url ? el('img', { class: 'pa-mini', src: p.imagen_url, alt: '' })
        : el('div', { class: 'pa-mini pa-mini-texto' }, p.pdf_url ? 'PDF' : 'Texto');
      const fila = el('div', { class: 'pa-promo' });
      const editar = () => fila.replaceChildren(formularioPromo(p, () => fila.replaceWith(filaPromo(p, i))));
      const ver = el('div', { class: 'pa-promo-info' },
        el('b', {}, p.titulo, nombreCategoria(p.categoria_id) ? el('span', { class: 'pa-categoria' }, nombreCategoria(p.categoria_id)) : null),
        el('span', { class: 'suave' }, `${vigencia(p)} · ${p.pdf_url ? (p.imagen_url ? 'Foto y PDF' : 'PDF') : p.imagen_url ? 'Foto' : 'Solo texto'}`),
        precioCorto(p) ? el('span', { class: 'pa-precio' }, ...precioCorto(p)) : null);
      fila.append(mini, ver,
        el('span', { class: `pa-estado ${claseEstado}` }, textoEstado),
        el('span', { class: 'pa-cifras', title: 'Últimos 30 días' }, el('b', {}, numero.format(p.vistas_30d)), ' vistas · ', el('b', {}, numero.format(p.pedidos_30d)), ' pedidos'),
        el('div', { class: 'pa-acciones' },
          el('button', { class: 'boton chico secundario', type: 'button', disabled: i === 0, 'aria-label': 'Subir', onclick: () => mover(i, -1) }, '↑'),
          el('button', { class: 'boton chico secundario', type: 'button', disabled: i === estado.promos.length - 1, 'aria-label': 'Bajar', onclick: () => mover(i, 1) }, '↓'),
          el('button', { class: 'boton chico secundario', type: 'button', onclick: editar }, 'Editar'),
          el('button', {
            class: 'boton chico secundario', type: 'button',
            onclick: async () => {
              try {
                await llamar(`/promos/${p.id}`, { metodo: 'PATCH', cuerpo: { activa: !p.activa } });
                toast(p.activa ? 'Promoción oculta' : 'Promoción visible', 'exito');
                await cargar();
              } catch (e) { toast(e.message, 'error'); }
            },
          }, p.activa ? 'Ocultar' : 'Mostrar'),
          botonBorrar(async () => {
            await llamar(`/promos/${p.id}`, { metodo: 'DELETE' });
            toast('Promoción borrada (su historial se conserva)', 'exito');
            await cargar();
          })));
      return fila;
    }

    function pintarPromos() {
      const nueva = el('details', { class: 'tarjeta pa-nueva', open: estado.promos.length === 0 },
        el('summary', {}, el('h3', {}, '+ Nueva promoción')), formularioPromo(null));
      const contenedorLista = el('div', { class: 'pa-lista' });
      const buscar = el('input', { type: 'search', placeholder: 'Buscar por título o descripción', value: filtroTexto, 'aria-label': 'Buscar promociones' });
      const categoria = el('select', { 'aria-label': 'Filtrar por categoría' },
        el('option', { value: '' }, 'Todas las categorías'),
        ...estado.categorias.map((c) => el('option', { value: c.id, selected: filtroCategoria === c.id }, c.nombre)),
        el('option', { value: 'sin', selected: filtroCategoria === 'sin' }, 'Sin categoría'));
      const conteo = el('span', { class: 'suave' });
      const filtrando = () => Boolean(filtroTexto.trim() || filtroCategoria);
      function pintarLista() {
        const palabras = normalizar(filtroTexto).split(/\s+/).filter(Boolean);
        const filas = [];
        estado.promos.forEach((p, i) => {
          if (filtroCategoria === 'sin' ? p.categoria_id : filtroCategoria && p.categoria_id !== filtroCategoria) return;
          const donde = normalizar(`${p.titulo} ${p.descripcion || ''}`);
          if (!palabras.every((w) => donde.includes(w))) return;
          filas.push(filaPromo(p, i));
        });
        conteo.textContent = filtrando() ? `${filas.length} de ${estado.promos.length}` : '';
        contenedorLista.replaceChildren(...(filas.length ? filas : [el('p', { class: 'suave' },
          estado.promos.length ? 'Ninguna promoción coincide con el filtro.' : 'Todavía no hay promociones. Publique la primera arriba.')]));
      }
      buscar.addEventListener('input', () => { filtroTexto = buscar.value; pintarLista(); });
      categoria.addEventListener('change', () => { filtroCategoria = categoria.value; pintarLista(); });
      pintarLista();
      cuerpo.replaceChildren(nueva, el('div', { class: 'tarjeta' },
        el('h3', {}, 'Promociones'),
        el('p', { class: 'suave' }, 'Se muestran en este orden. Con fechas, aparecen y se ocultan solas (hora de Costa Rica). Las cifras son de los últimos 30 días.'),
        estado.promos.length > 1 ? el('div', { class: 'fila pa-filtro' }, buscar, categoria, conteo) : null,
        contenedorLista),
      tarjetaCategorias());
    }

    // --- Categorías ---------------------------------------------------------------------
    function tarjetaCategorias() {
      const nombre = el('input', { type: 'text', maxlength: 30, placeholder: 'Ej. Cervezas, Refrescos, Combos' });
      const err = el('div', { class: 'mensaje error', hidden: true });
      const agregar = el('button', { class: 'boton', type: 'submit' }, 'Agregar');
      const form = el('form', { class: 'fila', novalidate: true, style: 'align-items:flex-end' }, el('div', { class: 'campo', style: 'margin:0' }, el('label', {}, 'Nueva categoría'), nombre), agregar);
      form.addEventListener('submit', async (evento) => {
        evento.preventDefault();
        mensaje(err, '');
        agregar.disabled = true;
        try {
          await llamar('/categorias', { metodo: 'POST', cuerpo: { nombre: nombre.value } });
          toast('Categoría agregada', 'exito');
          await cargar();
        } catch (e) {
          mensaje(err, e.message);
          agregar.disabled = false;
        }
      });
      async function moverCategoria(i, paso) {
        const ids = estado.categorias.map((c) => c.id);
        [ids[i], ids[i + paso]] = [ids[i + paso], ids[i]];
        try {
          await llamar('/categorias-orden', { metodo: 'POST', cuerpo: { ids } });
          await cargar();
        } catch (e) { toast(e.message, 'error'); }
      }
      const filaCategoria = (c, i) => {
        const nodo = el('div', { class: 'pa-cat' });
        const renombrar = () => {
          const campoNombre = el('input', { type: 'text', maxlength: 30, value: c.nombre, 'aria-label': 'Nombre de la categoría' });
          const guardar = el('button', { class: 'boton chico', type: 'button' }, 'Guardar');
          guardar.addEventListener('click', async () => {
            try {
              await llamar(`/categorias/${c.id}`, { metodo: 'PATCH', cuerpo: { nombre: campoNombre.value } });
              toast('Nombre guardado', 'exito');
              await cargar();
            } catch (e) { toast(e.message, 'error'); }
          });
          nodo.replaceChildren(campoNombre, guardar, el('button', { class: 'boton chico secundario', type: 'button', onclick: () => nodo.replaceWith(filaCategoria(c, i)) }, 'Cancelar'));
          campoNombre.focus();
        };
        nodo.append(
          el('span', { class: 'pa-cat-nombre' }, el('b', {}, c.nombre), el('span', { class: 'suave' }, ` · ${c.promos} ${c.promos === 1 ? 'promoción' : 'promociones'}`)),
          el('div', { class: 'pa-acciones' },
            el('button', { class: 'boton chico secundario', type: 'button', disabled: i === 0, 'aria-label': 'Subir', onclick: () => moverCategoria(i, -1) }, '↑'),
            el('button', { class: 'boton chico secundario', type: 'button', disabled: i === estado.categorias.length - 1, 'aria-label': 'Bajar', onclick: () => moverCategoria(i, 1) }, '↓'),
            el('button', { class: 'boton chico secundario', type: 'button', onclick: renombrar }, 'Cambiar nombre'),
            botonBorrar(async () => {
              await llamar(`/categorias/${c.id}`, { metodo: 'DELETE' });
              toast('Categoría borrada (sus promociones quedaron sin categoría)', 'exito');
              await cargar();
            })));
        return nodo;
      };
      return el('div', { class: 'tarjeta' },
        el('h3', {}, 'Categorías'),
        el('p', { class: 'suave' }, 'El cliente las ve como botones para filtrar, en este orden. Solo aparecen las que tienen alguna promoción visible.'),
        el('div', { class: 'pa-lista' }, ...(estado.categorias.length ? estado.categorias.map(filaCategoria)
          : [el('p', { class: 'suave' }, 'Todavía no hay categorías.')])),
        el('div', { style: 'margin-top:0.75rem' }, form), err);
    }

    // --- Vendedores ------------------------------------------------------------------
    function formularioVendedor(x, alTerminar) {
      const nombre = el('input', { type: 'text', maxlength: 60, value: x?.nombre || '', placeholder: 'Ej. Carlos Mora' });
      const zona = el('input', { type: 'text', maxlength: 40, value: x?.zona || '', placeholder: 'Ej. Ruta Norte' });
      const telefono = el('input', { type: 'tel', inputmode: 'tel', value: x?.telefono || '', placeholder: '8888 7777' });
      const err = el('div', { class: 'mensaje error', hidden: true });
      const guardar = el('button', { class: 'boton', type: 'submit' }, x ? 'Guardar' : 'Agregar vendedor');
      const form = el('form', { class: 'pa-form', novalidate: true },
        el('div', { class: 'fila' }, campo('Nombre', nombre), campo('Zona o ruta (opcional)', zona),
          campo('WhatsApp', telefono, 'Número de Costa Rica (8 dígitos) o con código de país.')),
        err, el('div', { class: 'fila' }, guardar, x ? el('button', { class: 'boton secundario', type: 'button', onclick: alTerminar }, 'Cancelar') : null));
      form.addEventListener('submit', async (evento) => {
        evento.preventDefault();
        mensaje(err, '');
        guardar.disabled = true;
        try {
          const datos = { nombre: nombre.value, zona: zona.value, telefono: telefono.value };
          if (x) await llamar(`/vendedores/${x.id}`, { metodo: 'PATCH', cuerpo: datos });
          else await llamar('/vendedores', { metodo: 'POST', cuerpo: datos });
          toast(x ? 'Vendedor guardado' : 'Vendedor agregado', 'exito');
          await cargar();
        } catch (e) {
          mensaje(err, e.message);
        } finally {
          guardar.disabled = false;
        }
      });
      return form;
    }

    function filaVendedor(x) {
      const fila = el('div', { class: `pa-vendedor${x.activo ? '' : ' inactivo'}` });
      const editar = () => fila.replaceChildren(formularioVendedor(x, () => fila.replaceWith(filaVendedor(x))));
      const archivo = `qr-${x.nombre.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-')}`;
      fila.append(
        el('i', { 'aria-hidden': 'true' }, iniciales(x.nombre)),
        el('div', { class: 'pa-promo-info' }, el('b', {}, x.nombre),
          el('span', { class: 'suave' }, [x.zona, telefonoBonito(x.telefono), x.activo ? null : 'Inactivo: no aparece en la lista'].filter(Boolean).join(' · '))),
        el('span', { class: 'pa-cifras', title: 'Últimos 30 días' }, el('b', {}, numero.format(x.pedidos_30d)), ' pedidos · ',
          el('b', {}, numero.format(x.visitas_30d)), ' visitas por su tarjeta'),
        el('div', { class: 'pa-acciones' },
          botonEnlace('Enlace NFC', { o: 'nfc', v: x.codigo }),
          botonEnlace('QR', { o: 'qr', v: x.codigo }, true, archivo),
          el('button', { class: 'boton chico secundario', type: 'button', onclick: editar }, 'Editar'),
          el('button', {
            class: 'boton chico secundario', type: 'button',
            onclick: async () => {
              try {
                await llamar(`/vendedores/${x.id}`, { metodo: 'PATCH', cuerpo: { activo: !x.activo } });
                toast(x.activo ? 'Vendedor desactivado' : 'Vendedor activado', 'exito');
                await cargar();
              } catch (e) { toast(e.message, 'error'); }
            },
          }, x.activo ? 'Desactivar' : 'Activar'),
          botonBorrar(async () => {
            await llamar(`/vendedores/${x.id}`, { metodo: 'DELETE' });
            toast('Vendedor borrado (su historial se conserva)', 'exito');
            await cargar();
          })));
      return fila;
    }

    function pintarVendedores() {
      const general = estado.ajustes.promos_whatsapp;
      cuerpo.replaceChildren(
        el('div', { class: 'tarjeta' }, el('h3', {}, 'Agregar vendedor'), formularioVendedor(null)),
        el('div', { class: 'tarjeta' },
          el('h3', {}, 'Vendedores'),
          el('p', { class: 'suave' }, 'Cada vendedor tiene su enlace y su QR: quien toca su tarjeta NFC lo tiene ya escogido, y esas visitas cuentan para él. ',
            general ? `Quien no tiene vendedor le escribe al número general (${telefonoBonito(general)}).`
              : 'Sin número general (en Ajustes), la opción «No tengo vendedor» no aparece.'),
          el('div', { class: 'pa-lista' }, ...(estado.vendedores.length ? estado.vendedores.map(filaVendedor)
            : [el('p', { class: 'suave' }, 'Todavía no hay vendedores.')]))));
    }

    // --- Análisis --------------------------------------------------------------------
    function selectorPeriodo(alCambiar) {
      return el('div', { class: 'pa-periodos', role: 'group', 'aria-label': 'Período' }, ...PERIODOS.map(([clave, texto]) => el('button', {
        class: `boton chico ${periodo === clave ? '' : 'secundario'}`, type: 'button', 'aria-pressed': periodo === clave ? 'true' : 'false',
        onclick: () => { periodo = clave; paginaHistorial = 1; alCambiar(); },
      }, texto)));
    }

    function ranking(titulo, filas, vacio) {
      const max = Math.max(1, ...filas.map((f) => f.valor));
      return el('div', { class: 'tarjeta' }, el('h3', {}, titulo),
        filas.length ? el('div', { class: 'pa-ranking' }, ...filas.map((f) => el('div', { class: 'pa-rk' },
          el('span', { class: 'pa-rk-nombre' }, f.nombre),
          el('div', { class: 'pa-pista', 'aria-hidden': 'true' }, el('i', { style: `width:${(f.valor / max) * 100}%` })),
          el('span', { class: 'pa-rk-valor' }, el('b', {}, numero.format(f.valor)), f.extra ? el('small', {}, f.extra) : null))))
          : el('p', { class: 'suave' }, vacio));
    }

    async function pintarAnalisis() {
      const caja = el('div', {}, el('p', { class: 'suave' }, 'Cargando…'));
      cuerpo.replaceChildren(selectorPeriodo(pintarAnalisis), caja);
      let a;
      try {
        a = await llamar(`/analisis?periodo=${periodo}`);
      } catch (e) {
        return caja.replaceChildren(el('div', { class: 'mensaje error' }, e.message));
      }
      const conversion = a.visitas ? `${(Math.round((a.pedidos / a.visitas) * 1000) / 10).toLocaleString('es-CR')} %` : '—';
      const kpi = (valor, texto, extra) => el('div', { class: 'pa-kpi' }, el('b', {}, valor), el('span', {}, texto), extra ? el('small', {}, extra) : null);
      const maxDia = Math.max(1, ...a.por_dia.map((d) => d.visitas));
      const barras = el('div', { class: 'pa-barras' }, ...a.por_dia.map((d) => el('div', {
        class: 'pa-barra', title: `${fechaCorta(d.dia)}: ${d.visitas} visitas, ${d.pedidos} pedidos`,
      }, el('i', { class: 'visitas', style: `height:${(d.visitas / maxDia) * 100}%` }), el('i', { class: 'pedidos', style: `height:${(d.pedidos / maxDia) * 100}%` }))));
      const origen = a.por_origen;
      const totalOrigen = Math.max(1, origen.nfc + origen.qr + origen.enlace);
      caja.replaceChildren(
        el('div', { class: 'pa-kpis' },
          kpi(numero.format(a.visitas), 'visitas a la página', cambio(a.visitas, a.anterior.visitas)),
          kpi(numero.format(a.visitantes), 'personas distintas', cambio(a.visitantes, a.anterior.visitantes)),
          kpi(numero.format(a.pedidos), 'pedidos por WhatsApp', cambio(a.pedidos, a.anterior.pedidos)),
          kpi(conversion, 'de las visitas terminan en pedido', a.negocios ? `${numero.format(a.negocios)} negocios dieron su nombre` : null)),
        el('div', { class: 'tarjeta' }, el('h3', {}, 'Visitas y pedidos por día'),
          barras,
          el('div', { class: 'pa-leyenda' }, el('span', {}, el('i', { class: 'visitas' }), 'Visitas'), el('span', {}, el('i', { class: 'pedidos' }), 'Pedidos'),
            el('span', { class: 'suave' }, `${fechaCorta(a.por_dia[0]?.dia)} → ${fechaCorta(a.por_dia.at(-1)?.dia)}`))),
        el('div', { class: 'pa-dos' },
          ranking('Pedidos por promoción', a.por_promo.map((p) => ({ nombre: p.titulo, valor: p.pedidos, extra: ` · ${numero.format(p.vistas)} vistas` })), 'Todavía no hay pedidos en este período.'),
          ranking('Pedidos por vendedor', [
            ...a.por_vendedor.map((x) => ({ nombre: x.nombre, valor: x.pedidos, extra: x.visitas ? ` · ${numero.format(x.visitas)} visitas por su tarjeta` : '' })),
            ...(a.pedidos_sin_vendedor ? [{ nombre: 'Sin vendedor', valor: a.pedidos_sin_vendedor }] : []),
          ], 'Todavía no hay pedidos en este período.')),
        el('div', { class: 'pa-dos' },
          ranking('Pedidos por categoría', porCategoria(a.por_promo), estado.categorias.length ? 'Todavía no hay pedidos en este período.' : 'Cree categorías en la pestaña Promociones para ver esto.'),
          masBuscado(a)),
        el('div', { class: 'tarjeta' }, el('h3', {}, '¿Cómo llegan?'),
          el('div', { class: 'pa-ranking' }, ...[['nfc', origen.nfc], ['qr', origen.qr], ['enlace', origen.enlace]].map(([k, n]) => el('div', { class: 'pa-rk' },
            el('span', { class: 'pa-rk-nombre' }, ORIGENES[k]),
            el('div', { class: 'pa-pista', 'aria-hidden': 'true' }, el('i', { style: `width:${(n / totalOrigen) * 100}%` })),
            el('span', { class: 'pa-rk-valor' }, el('b', {}, numero.format(n)), el('small', {}, ` · ${Math.round((n / totalOrigen) * 100)} %`))))),
          el('p', { class: 'suave', style: 'margin:0.75rem 0 0' }, 'Un pedido es cuando el cliente toca «Escribir por WhatsApp»: no se sabe si envió el mensaje ni si compró.')));
    }

    // Pedidos por categoría: se suman los de sus promociones (las borradas no tienen categoría).
    function porCategoria(porPromo) {
      if (!estado.categorias.length) return [];
      const deLaPromo = new Map(estado.promos.map((p) => [p.id, p.categoria_id]));
      const suma = new Map();
      for (const p of porPromo) {
        const nombre = nombreCategoria(deLaPromo.get(p.promo_id)) || 'Sin categoría';
        suma.set(nombre, (suma.get(nombre) || 0) + p.pedidos);
      }
      return [...suma].filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]).map(([nombre, valor]) => ({ nombre, valor }));
    }

    // Lo más buscado; se marca lo que no se parece a ninguna promoción actual (lo que buscan y no encuentran).
    function masBuscado(a) {
      const textos = estado.promos.map((p) => normalizar(`${p.titulo} ${p.descripcion || ''} ${nombreCategoria(p.categoria_id) || ''}`));
      const encuentra = (t) => normalizar(t).split(/\s+/).filter(Boolean).every((w) => textos.some((x) => x.includes(w)));
      const max = Math.max(1, ...a.mas_buscado.map((b) => b.veces));
      return el('div', { class: 'tarjeta' }, el('h3', {}, `Lo más buscado (${numero.format(a.busquedas)} búsquedas)`),
        a.mas_buscado.length ? el('div', { class: 'pa-ranking' }, ...a.mas_buscado.map((b) => el('div', { class: 'pa-rk' },
          el('span', { class: 'pa-rk-nombre' }, b.termino),
          el('div', { class: 'pa-pista', 'aria-hidden': 'true' }, el('i', { style: `width:${(b.veces / max) * 100}%` })),
          el('span', { class: 'pa-rk-valor' }, el('b', {}, numero.format(b.veces)),
            encuentra(b.termino) ? null : el('small', { class: 'pa-sin-resultado' }, ' · no hay promoción')))))
          : el('p', { class: 'suave' }, 'Todavía nadie ha usado el buscador en este período.'),
        a.mas_buscado.some((b) => !encuentra(b.termino))
          ? el('p', { class: 'ayuda', style: 'margin:0.6rem 0 0' }, '«No hay promoción»: lo buscan y hoy no encuentran nada. Puede ser una buena promoción para publicar.') : null);
    }

    // --- Historial ---------------------------------------------------------------------
    async function pintarHistorial() {
      const caja = el('div', { class: 'tarjeta' }, el('p', { class: 'suave' }, 'Cargando…'));
      const exportar = el('button', {
        class: 'boton chico secundario', type: 'button',
        onclick: () => descargar(`${raiz}/pedidos.csv?periodo=${periodo}`, token).catch((e) => toast(e.message, 'error')),
      }, 'Exportar a Excel (CSV)');
      cuerpo.replaceChildren(el('div', { class: 'fila', style: 'justify-content:space-between;align-items:center' }, selectorPeriodo(pintarHistorial), exportar), caja);
      let r;
      try {
        r = await llamar(`/pedidos?periodo=${periodo}&pagina=${paginaHistorial}`);
      } catch (e) {
        return caja.replaceChildren(el('div', { class: 'mensaje error' }, e.message));
      }
      const filas = r.pedidos.map((f) => el('tr', {},
        el('td', {}, fechaHora(f.creado_en)),
        el('td', {}, f.negocio_cliente || el('span', { class: 'suave' }, '—')),
        el('td', {}, el('div', { class: 'pa-items' }, ...f.items.map((i) => el('span', {}, el('b', {}, `${i.cantidad} ×`), ` ${i.titulo}`)))),
        el('td', {}, f.vendedor_nombre || el('span', { class: 'suave' }, 'Sin vendedor')),
        el('td', {}, ORIGENES[f.origen] || 'Enlace')));
      const paginas = r.paginas > 1 ? el('div', { class: 'fila', style: 'align-items:center;margin-top:0.75rem' },
        el('button', { class: 'boton chico secundario', type: 'button', disabled: r.pagina <= 1, onclick: () => { paginaHistorial -= 1; pintarHistorial(); } }, '‹ Anterior'),
        el('span', { class: 'suave' }, `Página ${r.pagina} de ${r.paginas}`),
        el('button', { class: 'boton chico secundario', type: 'button', disabled: r.pagina >= r.paginas, onclick: () => { paginaHistorial += 1; pintarHistorial(); } }, 'Siguiente ›')) : null;
      caja.replaceChildren(
        el('h3', {}, `Pedidos por WhatsApp (${numero.format(r.total)})`),
        r.total ? el('div', { class: 'tabla-scroll' }, el('table', {},
          el('thead', {}, el('tr', {}, ...['Fecha', 'Negocio del cliente', 'Promociones', 'Vendedor', 'Llegó por'].map((t) => el('th', {}, t)))),
          el('tbody', {}, ...filas))) : el('p', { class: 'suave' }, 'Todavía no hay pedidos en este período.'),
        ...[paginas].filter(Boolean));
    }

    // --- Ajustes ------------------------------------------------------------------------
    function pintarAjustes() {
      const a = estado.ajustes;
      const titulo = el('input', { type: 'text', maxlength: 60, value: a.promos_titulo || '', placeholder: 'Promociones para su negocio' });
      const subtitulo = el('input', { type: 'text', maxlength: 120, value: a.promos_subtitulo || '', placeholder: 'Elija una y pídala directo a su vendedor por WhatsApp.' });
      const whatsapp = el('input', { type: 'tel', inputmode: 'tel', value: a.promos_whatsapp || '', placeholder: '2222 0000' });
      const plantilla = el('textarea', { rows: 3, maxlength: 500, placeholder: estado.mensaje_predeterminado });
      plantilla.value = a.promos_mensaje || '';
      const muestra = el('div', { class: 'pa-muestra' });
      const verMuestra = () => {
        const base = plantilla.value.trim() || estado.mensaje_predeterminado;
        muestra.textContent = base.replace(/\{vendedor\}/g, 'Carlos').replace(/\{negocio\}/g, 'Pulpería La Esquina')
          .replace(/\{promocion\}/g, estado.promos[0]?.titulo || '2x1 en cajas de 24').replace(/\{vigencia\}/g, ' (vigente hasta el 15 de diciembre)');
      };
      plantilla.addEventListener('input', verMuestra);
      verMuestra();
      const activas = el('input', { type: 'checkbox', checked: a.promos_activas });
      const conTexto = el('input', { type: 'checkbox', checked: a.promos_portada_texto !== false });
      // Horario de pedidos: lunes a viernes 8 a 5 y sábado 8 a 12, si todavía no tiene uno.
      const h = a.promos_horario || { activo: false, dias: { 1: { desde: '08:00', hasta: '17:00' }, 2: { desde: '08:00', hasta: '17:00' }, 3: { desde: '08:00', hasta: '17:00' }, 4: { desde: '08:00', hasta: '17:00' }, 5: { desde: '08:00', hasta: '17:00' }, 6: { desde: '08:00', hasta: '12:00' } } };
      const usarHorario = el('input', { type: 'checkbox', checked: Boolean(h.activo) });
      const NOMBRES_DIA = ['Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
      const filasDia = NOMBRES_DIA.map((nombre, i) => {
        const d = h.dias[i + 1] || h.dias[String(i + 1)];
        const abre = el('input', { type: 'checkbox', checked: Boolean(d), 'aria-label': `Se reciben pedidos el ${nombre.toLowerCase()}` });
        const desde = el('input', { type: 'time', value: d?.desde || '08:00', 'aria-label': `${nombre}, desde` });
        const hasta = el('input', { type: 'time', value: d?.hasta || '17:00', 'aria-label': `${nombre}, hasta` });
        const ajustar = () => { desde.disabled = !abre.checked; hasta.disabled = !abre.checked; };
        abre.addEventListener('change', ajustar);
        ajustar();
        return { nodo: el('div', { class: 'pa-dia' }, el('label', { class: 'casilla' }, abre, ` ${nombre}`), desde, el('span', { class: 'suave' }, 'a'), hasta), abre, desde, hasta };
      });
      const cajaHorario = el('div', { class: 'pa-horario' }, ...filasDia.map((f) => f.nodo));
      const verHorario = () => { cajaHorario.hidden = !usarHorario.checked; };
      usarHorario.addEventListener('change', verHorario);
      verHorario();
      const err = el('div', { class: 'mensaje error', hidden: true });
      const guardar = el('button', { class: 'boton', type: 'submit' }, 'Guardar ajustes');
      const portada = el('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp' });
      portada.addEventListener('change', async () => {
        if (!portada.files[0]) return;
        try {
          await subir('/portada', portada.files[0]);
          toast('Portada guardada', 'exito');
          await cargar();
        } catch (e) { toast(e.message, 'error'); }
      });

      const form = el('form', { class: 'tarjeta pa-form', novalidate: true },
        el('h3', {}, 'Página de promociones'),
        operador ? el('label', { class: 'casilla' }, activas, ' Página activa (el cliente la ve y el administrador del negocio puede editarla)') : null,
        el('div', { class: 'fila' }, campo('Título (opcional)', titulo), campo('Subtítulo (opcional)', subtitulo)),
        el('label', { class: 'casilla campo' }, conTexto, ' Mostrar el título y el subtítulo sobre la foto de portada (si lo quita, se ve solo la foto, completa)'),
        campo('WhatsApp general de ventas', whatsapp, 'Para quien no tiene vendedor asignado. Si lo deja vacío, el cliente tiene que elegir un vendedor.'),
        el('fieldset', { class: 'campo' }, el('legend', {}, 'Horario de pedidos'),
          el('label', { class: 'casilla' }, usarHorario, ' Recibir pedidos por WhatsApp solo en este horario (hora de Costa Rica)'),
          el('p', { class: 'ayuda' }, 'Fuera de horario el cliente ve las promociones y arma su carrito, pero no puede enviar el pedido: la página le dice cuándo puede hacerlo.'),
          cajaHorario),
        campo('Mensaje de WhatsApp', plantilla, `Si lo deja vacío se usa el de arriba en gris. Puede usar ${estado.etiquetas.join(', ')}. Las oraciones con un dato que el cliente no escribió (ej. su negocio) se quitan solas.`),
        el('p', { class: 'suave', style: 'margin-bottom:0.3rem' }, 'Así llega:'), muestra,
        err, guardar);
      form.addEventListener('submit', async (evento) => {
        evento.preventDefault();
        mensaje(err, '');
        guardar.disabled = true;
        try {
          const cuerpoAjustes = { promos_titulo: titulo.value, promos_subtitulo: subtitulo.value, promos_whatsapp: whatsapp.value, promos_mensaje: plantilla.value };
          if (operador) cuerpoAjustes.promos_activas = activas.checked;
          cuerpoAjustes.promos_portada_texto = conTexto.checked;
          cuerpoAjustes.promos_horario = {
            activo: usarHorario.checked,
            dias: Object.fromEntries(filasDia.map((f, i) => [i + 1, f]).filter(([, f]) => f.abre.checked)
              .map(([d, f]) => [d, { desde: f.desde.value, hasta: f.hasta.value }])),
          };
          await llamar('/ajustes', { metodo: 'PATCH', cuerpo: cuerpoAjustes });
          toast('Ajustes guardados', 'exito');
          await cargar();
        } catch (e) {
          mensaje(err, e.message);
        } finally {
          guardar.disabled = false;
        }
      });

      cuerpo.replaceChildren(form, el('div', { class: 'tarjeta' },
        el('h3', {}, 'Foto de portada'),
        el('p', { class: 'suave' }, 'Va arriba de las promociones, con el título encima. Si no sube una, se usa el color del negocio.'),
        a.promos_portada_url ? el('img', { class: 'pa-portada', src: a.promos_portada_url, alt: 'Portada actual' }) : null,
        campo(a.promos_portada_url ? 'Cambiar la portada' : 'Subir portada', portada),
        a.promos_portada_url ? el('button', {
          class: 'boton chico secundario', type: 'button',
          onclick: async () => {
            try { await llamar('/portada', { metodo: 'DELETE' }); toast('Portada quitada', 'exito'); await cargar(); } catch (e) { toast(e.message, 'error'); }
          },
        }, 'Quitar portada') : null));
    }

    cargar();
    return { recargar: cargar };
  }

  window.NT.promosAdmin = { montar };
})();
