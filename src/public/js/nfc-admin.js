// Tarjetas NFC con enlace redirigible (panel del operador).
//   NT.nfcAdmin.montar(contenedor, { negocioId, token, alNoAutorizado })
// Crear tarjetas, cambiar a dónde llevan, apagarlas, ver sus toques y guardar la contraseña
// con la que se protegen (se pone con NFC Tools). En Android con Chrome se pueden grabar desde aquí.
(function () {
  const { el, api, toast, mensaje } = window.NT;
  const numero = new Intl.NumberFormat('es-CR');
  const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic'];
  const fechaCorta = (iso) => { const [, m, d] = iso.split('-').map(Number); return `${d} ${MESES[m - 1]}`; };
  const haceCuanto = (iso) => {
    if (!iso) return 'nunca';
    const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (min < 60) return `hace ${Math.max(1, min)} min`;
    if (min < 1440) return `hace ${Math.round(min / 60)} h`;
    const dias = Math.round(min / 1440);
    return dias === 1 ? 'ayer' : `hace ${dias} días`;
  };
  const puedeGrabar = 'NDEFReader' in window; // Web NFC: Chrome en Android

  function montar(contenedor, { negocioId, token, alNoAutorizado = () => {} }) {
    const raiz = `/api/nfc/${negocioId}`;
    let estado = null;
    let periodo = '30d';

    async function llamar(ruta, opciones = {}) {
      try {
        return await api(`${raiz}${ruta}`, { ...opciones, token });
      } catch (e) {
        if (e.status === 401) alNoAutorizado();
        throw e;
      }
    }
    const copiar = (texto, aviso) => navigator.clipboard.writeText(texto)
      .then(() => toast(aviso, 'exito'), () => window.prompt('Copie:', texto));

    // Descripción corta del destino de una tarjeta.
    function describir(t) {
      const tipo = estado.tipos[t.destino_tipo];
      if (t.destino_tipo === 'instagram') return `${tipo}: @${t.destino}`;
      if (t.destino_tipo === 'whatsapp') return `${tipo}: ${t.destino}`;
      if (t.destino_tipo === 'promos') {
        const vend = estado.vendedores.find((x) => x.codigo === t.destino_extra);
        return vend ? `${tipo} (vendedor: ${vend.nombre})` : tipo;
      }
      if (t.destino_tipo === 'resenas' || t.destino_tipo === 'url') return `${tipo}: ${t.destino.replace(/^https:\/\//, '').slice(0, 40)}`;
      return tipo;
    }

    // Campos del destino según el tipo elegido. Devuelve { nodo, valores() }.
    function camposDestino(t) {
      const tipo = el('select', {}, ...Object.entries(estado.tipos).map(([k, texto]) => el('option', { value: k, selected: (t?.destino_tipo || 'resenas') === k }, texto)));
      const destino = el('input', { type: 'text', maxlength: 500 });
      const mensajeWa = el('input', { type: 'text', maxlength: 300, placeholder: 'Hola, vengo de su tarjeta…' });
      const vendedor = el('select', {}, el('option', { value: '' }, 'Ninguno: el cliente elige'),
        ...estado.vendedores.filter((x) => x.activo).map((x) => el('option', { value: x.codigo, selected: t?.destino_extra === x.codigo }, x.nombre)));
      const etiquetaDestino = el('label', {});
      const ayuda = el('p', { class: 'ayuda' });
      const campoDestino = el('div', { class: 'campo' }, etiquetaDestino, destino, ayuda);
      const campoMensaje = el('div', { class: 'campo' }, el('label', {}, 'Mensaje (opcional)'), mensajeWa);
      const campoVendedor = el('div', { class: 'campo' }, el('label', {}, 'Vendedor ya escogido'), vendedor);
      if (t) {
        destino.value = t.destino_tipo === 'instagram' ? `@${t.destino}` : t.destino || '';
        if (t.destino_tipo === 'whatsapp') mensajeWa.value = t.destino_extra || '';
      }
      const TEXTOS = {
        resenas: ['Enlace para dejar reseñas en Google', 'https://g.page/r/…/review', 'En Google Maps: su negocio → «Pedir reseñas» o «Compartir perfil» → copiar el enlace.'],
        instagram: ['Usuario de Instagram', '@minegocio', ''],
        whatsapp: ['Número de WhatsApp', '8888 7777', ''],
        url: ['Enlace', 'https://…', 'Menú, Facebook, TikTok, un formulario…'],
      };
      function mostrar() {
        const k = tipo.value;
        campoDestino.hidden = !TEXTOS[k];
        campoMensaje.hidden = k !== 'whatsapp';
        campoVendedor.hidden = k !== 'promos';
        if (TEXTOS[k]) {
          [etiquetaDestino.textContent, destino.placeholder, ayuda.textContent] = TEXTOS[k];
          ayuda.hidden = !TEXTOS[k][2];
        }
      }
      tipo.addEventListener('change', () => { destino.value = ''; mostrar(); });
      mostrar();
      const aviso = !estado.negocio.promos_activas
        ? el('p', { class: 'ayuda' }, 'Ojo: la página de promociones de este negocio está apagada (actívela en su bloque).') : null;
      tipo.addEventListener('change', () => { if (aviso) aviso.hidden = tipo.value !== 'promos'; });
      if (aviso) aviso.hidden = tipo.value !== 'promos';
      return {
        nodo: el('div', {}, el('div', { class: 'campo' }, el('label', {}, '¿A dónde lleva?'), tipo, aviso), campoDestino, campoMensaje, campoVendedor),
        valores: () => ({
          destino_tipo: tipo.value,
          destino: TEXTOS[tipo.value] ? destino.value : null,
          destino_extra: tipo.value === 'whatsapp' ? mensajeWa.value : tipo.value === 'promos' ? (vendedor.value || null) : null,
        }),
      };
    }

    async function grabar(t) {
      try {
        toast('Acerque la tarjeta a la parte de atrás del teléfono…');
        await new window.NDEFReader().write({ records: [{ recordType: 'url', data: t.enlace }] });
        toast(`Tarjeta «${t.nombre}» grabada. Ahora póngale la contraseña con NFC Tools.`, 'exito');
      } catch (e) {
        toast(e.name === 'NotAllowedError' ? 'Permita el uso de NFC en el navegador.'
          : `No se pudo grabar (${e.message}). Si la tarjeta ya tiene contraseña, quítesela primero en NFC Tools.`, 'error');
      }
    }

    function fila(t) {
      const nodo = el('div', { class: `nfc-fila${t.activa ? '' : ' inactiva'}` });
      const verContrasena = el('code', { class: 'nfc-clave' }, '••••••••');
      let visible = false;
      const accion = (texto, alHacer, clase = 'secundario') => el('button', { class: `boton chico ${clase}`, type: 'button', onclick: alHacer }, texto);
      const editar = () => {
        const campos = camposDestino(t);
        const err = el('div', { class: 'mensaje error', hidden: true });
        const nombre = el('input', { type: 'text', maxlength: 60, value: t.nombre });
        const guardar = accion('Guardar', async () => {
          mensaje(err, '');
          try {
            await llamar(`/tarjetas/${t.id}`, { metodo: 'PATCH', cuerpo: { nombre: nombre.value, ...campos.valores() } });
            toast('Listo: el próximo toque ya va al destino nuevo', 'exito');
            await cargar();
          } catch (e) { mensaje(err, e.message); }
        }, '');
        nodo.replaceChildren(el('div', { class: 'pa-form', style: 'flex:1 1 100%' },
          el('div', { class: 'campo' }, el('label', {}, 'Nombre (dónde está)'), nombre), campos.nodo, err,
          el('div', { class: 'fila' }, guardar, accion('Cancelar', () => nodo.replaceWith(fila(t))))));
      };
      nodo.append(
        el('div', { class: 'nfc-info' },
          el('b', {}, t.nombre, t.activa ? null : el('span', { class: 'pa-estado venc', style: 'margin-left:0.4rem' }, 'Apagada')),
          el('span', { class: 'suave' }, describir(t)),
          el('span', { class: 'suave' }, el('a', { href: t.enlace, target: '_blank', rel: 'noopener', class: 'codigo' }, t.enlace.replace(/^https?:\/\//, ''))),
          el('span', { class: 'suave' }, 'Contraseña: ', verContrasena, ' ',
            el('button', {
              class: 'enlace-boton', type: 'button',
              onclick: (e) => { visible = !visible; verContrasena.textContent = visible ? (t.contrasena || '—') : '••••••••'; e.currentTarget.textContent = visible ? 'ocultar' : 'ver'; },
            }, 'ver'), ' · ',
            el('button', { class: 'enlace-boton', type: 'button', onclick: () => copiar(t.contrasena || '', 'Contraseña copiada') }, 'copiar'))),
        el('span', { class: 'pa-cifras' }, el('b', {}, numero.format(t.toques_periodo)), ` toques (${estado.dias} días) · `,
          el('b', {}, numero.format(t.toques_total)), ' en total', el('br'), `Último: ${haceCuanto(t.ultimo_toque)}`),
        el('div', { class: 'pa-acciones' },
          accion('Copiar enlace', () => copiar(t.enlace, 'Enlace copiado: grábelo en la tarjeta')),
          puedeGrabar ? accion('Grabar en tarjeta', () => grabar(t), '') : null,
          accion('Cambiar destino', editar),
          accion(t.activa ? 'Apagar' : 'Encender', async () => {
            try {
              await llamar(`/tarjetas/${t.id}`, { metodo: 'PATCH', cuerpo: { activa: !t.activa } });
              toast(t.activa ? 'Tarjeta apagada: quien la toque verá «no está activa»' : 'Tarjeta encendida', 'exito');
              await cargar();
            } catch (e) { toast(e.message, 'error'); }
          }),
          accion('Nueva contraseña', async () => {
            try {
              await llamar(`/tarjetas/${t.id}/contrasena`, { metodo: 'POST' });
              toast('Contraseña nueva guardada. Cámbiela también en la tarjeta con NFC Tools.', 'exito');
              await cargar();
            } catch (e) { toast(e.message, 'error'); }
          }),
          botonBorrar(t)));
      return nodo;
    }

    function botonBorrar(t) {
      let armado = false;
      const b = el('button', { class: 'boton chico secundario', type: 'button' }, 'Borrar');
      b.addEventListener('click', async () => {
        if (!armado) {
          armado = true;
          b.textContent = '¿Seguro? (la tarjeta dejará de funcionar)';
          b.classList.add('peligro');
          setTimeout(() => { armado = false; b.textContent = 'Borrar'; b.classList.remove('peligro'); }, 5000);
          return;
        }
        try {
          await llamar(`/tarjetas/${t.id}`, { metodo: 'DELETE' });
          toast('Tarjeta borrada', 'exito');
          await cargar();
        } catch (e) { toast(e.message, 'error'); }
      });
      return b;
    }

    function formularioNueva() {
      const nombre = el('input', { type: 'text', maxlength: 60, placeholder: 'Ej. Mostrador, Mesa, Pulpería La Esquina' });
      const cantidad = el('input', { type: 'number', min: 1, max: 50, value: 1 });
      const campos = camposDestino(null);
      const err = el('div', { class: 'mensaje error', hidden: true });
      const crear = el('button', { class: 'boton', type: 'submit' }, 'Crear');
      const form = el('form', { class: 'pa-form', novalidate: true },
        el('div', { class: 'fila' },
          el('div', { class: 'campo' }, el('label', {}, 'Nombre (dónde va a estar)'), nombre),
          el('div', { class: 'campo', style: 'max-width:9rem' }, el('label', {}, 'Cantidad'), cantidad,
            el('p', { class: 'ayuda' }, 'Varias: se numeran y comparten contraseña.'))),
        campos.nodo, err, crear);
      form.addEventListener('submit', async (evento) => {
        evento.preventDefault();
        mensaje(err, '');
        crear.disabled = true;
        try {
          const r = await llamar('/tarjetas', { metodo: 'POST', cuerpo: { nombre: nombre.value, cantidad: Number(cantidad.value) || 1, ...campos.valores() } });
          toast(r.tarjetas.length === 1 ? 'Tarjeta creada' : `${r.tarjetas.length} tarjetas creadas`, 'exito');
          await cargar();
        } catch (e) {
          mensaje(err, e.message);
        } finally {
          crear.disabled = false;
        }
      });
      return form;
    }

    const pasos = () => el('details', { class: 'tarjeta pa-detalles nfc-pasos' },
      el('summary', {}, 'Cómo grabar y proteger una tarjeta (con contraseña)'),
      el('ol', {},
        el('li', {}, puedeGrabar ? 'Toque «Grabar en tarjeta» y acerque la tarjeta al teléfono. O hágalo con NFC Tools:' : 'Instale NFC Tools (gratis, iPhone y Android).'),
        el('li', {}, 'NFC Tools → Escribir → Agregar un registro → URL / URI → pegue el enlace de la tarjeta → Escribir → acerque la tarjeta.'),
        el('li', {}, 'Para protegerla: Otros → Establecer contraseña → escriba la contraseña de esa tarjeta (está en la lista) → acerque la tarjeta.'),
        el('li', {}, 'Pruebe tocándola con otro teléfono: debe abrir el destino elegido.'),
        el('li', {}, 'Para regrabarla después: NFC Tools → Otros → Quitar contraseña. Casi nunca hace falta: el destino se cambia aquí.')),
      el('p', { class: 'ayuda' }, 'La contraseña funciona en tarjetas NTAG213, NTAG215 y NTAG216 (las más comunes). Sin ella, cualquiera con una app podría reescribir la tarjeta.'));

    async function cargar() {
      try {
        estado = await llamar(`?periodo=${periodo}`);
      } catch (e) {
        return contenedor.replaceChildren(el('div', { class: 'mensaje error' }, e.message));
      }
      const r = estado.resumen;
      const max = Math.max(1, ...r.por_dia.map((d) => d.toques));
      const periodos = el('div', { class: 'pa-periodos' }, ...[['7d', '7 días'], ['30d', '30 días'], ['90d', '90 días']].map(([k, texto]) => el('button', {
        class: `boton chico ${periodo === k ? '' : 'secundario'}`, type: 'button', onclick: () => { periodo = k; cargar(); },
      }, texto)));
      const destinos = Object.entries(r.por_destino).sort((a, b) => b[1] - a[1])
        .map(([k, n]) => `${estado.tipos[k] || k}: ${numero.format(n)}`).join(' · ');
      contenedor.replaceChildren(
        periodos,
        el('div', { class: 'tarjeta' },
          el('div', { class: 'fila', style: 'align-items:baseline;justify-content:space-between' },
            el('h3', {}, `${numero.format(r.toques)} toques en ${estado.dias} días`),
            el('span', { class: 'suave' }, destinos || 'Todavía sin toques')),
          el('div', { class: 'pa-barras', style: 'height:6rem' }, ...r.por_dia.map((d) => el('div', { class: 'pa-barra', title: `${fechaCorta(d.dia)}: ${d.toques}` },
            el('i', { class: 'visitas', style: `height:${(d.toques / max) * 100}%` }))))),
        el('details', { class: 'tarjeta pa-nueva', open: estado.tarjetas.length === 0 }, el('summary', {}, el('h3', {}, '+ Crear tarjetas')), formularioNueva()),
        pasos(),
        el('div', { class: 'tarjeta' }, el('h3', {}, `Tarjetas (${estado.tarjetas.length})`),
          el('div', { class: 'pa-lista' }, ...(estado.tarjetas.length ? estado.tarjetas.map(fila) : [el('p', { class: 'suave' }, 'Todavía no hay tarjetas.')]))));
    }

    cargar();
    return { recargar: cargar };
  }

  window.NT.nfcAdmin = { montar };
})();
