// RF-01, RF-08, RF-09 y Ley 8968: panel del operador.
(function () {
  const { $, api, el, mensaje, toast, almacen, descargar, insigniaNivel } = window.NT;
  let token = almacen.leer('nt_operador_token');
  let negocios = [];
  let baseUrl = location.origin;
  let editando = null; // negocio en edición (null = alta)
  let seleccionado = null; // negocio abierto en el detalle

  const fecha = (iso) => (iso ? new Date(iso).toLocaleString('es-CR', { dateStyle: 'medium', timeStyle: 'short' }) : '—');

  async function llamar(ruta, opciones = {}) {
    try {
      return await api(ruta, { ...opciones, token });
    } catch (e) {
      if (e.status === 401) salir();
      throw e;
    }
  }

  function salir() {
    almacen.borrar('nt_operador_token');
    token = null;
    $('#vista-panel').hidden = true;
    $('#vista-login').hidden = false;
  }
  $('#salir').addEventListener('click', salir);

  $('#form-login').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    try {
      const r = await api('/api/operador/login', { metodo: 'POST', cuerpo: { password: $('#password').value } });
      token = r.token;
      almacen.guardar('nt_operador_token', token);
      $('#password').value = '';
      mensaje($('#error-login'), '');
      abrirPanel();
    } catch (e) {
      mensaje($('#error-login'), e.message);
    }
  });

  // Botón de confirmación en dos pasos (sin diálogos del navegador).
  function botonConfirmar(texto, textoConfirmar, accion, clase = 'peligro') {
    let armado = false;
    const boton = el('button', { class: `boton chico secundario`, type: 'button' }, texto);
    boton.addEventListener('click', async () => {
      if (!armado) {
        armado = true;
        boton.textContent = textoConfirmar;
        boton.className = `boton chico ${clase}`;
        setTimeout(() => {
          if (!armado) return;
          armado = false;
          boton.textContent = texto;
          boton.className = 'boton chico secundario';
        }, 4000);
        return;
      }
      armado = false;
      boton.disabled = true;
      try { await accion(); } finally { boton.disabled = false; }
    });
    return boton;
  }

  // --- Estado del sistema (RNF-10) -------------------------------------------
  async function cargarEstado() {
    const r = await llamar('/api/operador/estado');
    const insignia = (ok, si, no) => el('span', { class: `insignia ${ok ? 'si' : 'no'}` }, ok ? si : no);
    const certificados = r.apple.certificados.map((c) => el('li', {},
      `${c.nombre}: vence ${fecha(c.vence)} `,
      el('span', { class: `insignia ${c.dias < 30 ? 'no' : 'si'}` }, c.dias < 0 ? 'VENCIDO' : `${c.dias} días`)));
    $('#estado').replaceChildren(
      el('h2', {}, 'Estado'),
      el('p', {}, 'Apple Wallet: ', insignia(r.apple.habilitado, 'configurado', 'sin configurar'),
        '  Google Wallet: ', insignia(r.google.habilitado, 'configurado', 'sin configurar'),
        '  Actualizaciones de tarjetas pendientes: ', el('strong', {}, String(r.sincronizaciones_pendientes))),
      certificados.length ? el('ul', { class: 'suave' }, certificados) : null
    );
  }

  // --- Negocios ----------------------------------------------------------
  async function cargarNegocios() {
    const r = await llamar('/api/operador/negocios');
    negocios = r.negocios;
    baseUrl = r.base_url || baseUrl;
    $('#tabla-negocios').replaceChildren(...(negocios.length ? negocios.map(filaNegocio)
      : [el('tr', {}, el('td', { colspan: 7, class: 'suave' }, 'Todavía no hay negocios. Cree el primero.'))]));
    pintarPagos();
    if (seleccionado) {
      seleccionado = negocios.find((n) => n.id === seleccionado.id) || null;
      if (seleccionado) pintarDetalle();
    }
  }

  function filaNegocio(n) {
    const toggle = el('button', { class: 'boton chico secundario', type: 'button' }, n.activo ? 'Desactivar' : 'Activar');
    toggle.addEventListener('click', async () => {
      try {
        await llamar(`/api/negocios/${n.id}`, { metodo: 'PATCH', cuerpo: { activo: !n.activo } });
        toast(n.activo ? 'Negocio desactivado' : 'Negocio activado', 'exito');
        await cargarNegocios();
      } catch (e) { toast(e.message, 'error'); }
    });
    const prueba = estadoPrueba(n);
    return el('tr', {},
      el('td', {}, el('strong', {}, n.nombre)),
      el('td', { class: 'codigo' }, n.slug),
      el('td', {}, String(n.total_clientes)),
      el('td', {}, String(n.total_staff)),
      el('td', {}, n.tipo_programa === 'ruta'
        ? `Ruta: ${(n.ruta_paradas || []).length} emprendimientos → ${n.descripcion_premio}`
        : `${n.sellos_para_premio} sellos → ${n.descripcion_premio}`),
      el('td', {}, el('span', { class: `insignia ${n.activo ? 'si' : 'no'}` }, n.activo ? 'Activo' : 'Inactivo'),
        prueba ? el('span', { class: `insignia ${prueba.color}`, style: 'margin-left:0.3rem' }, prueba.corto) : null),
      el('td', {},
        el('button', { class: 'boton chico', type: 'button', onclick: () => abrirDetalle(n) }, 'Abrir'),
        el('button', { class: 'boton chico secundario', type: 'button', onclick: () => abrirFormNegocio(n) }, 'Editar'),
        toggle));
  }

  // --- Suscripciones y pagos ---------------------------------------------------
  // Las fechas son días (AAAA-MM-DD), sin hora: se cuentan en días del calendario local.
  const DIA_MS = 24 * 60 * 60 * 1000;
  const diaDe = (texto) => {
    const [y, m, d] = texto.split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const hoySinHora = () => {
    const h = new Date();
    return new Date(h.getFullYear(), h.getMonth(), h.getDate());
  };
  // Suma (o resta) meses sin desbordar: el 31 de marzo menos 1 mes es el 28 de febrero.
  const sumarMeses = (f, meses) => new Date(f.getFullYear(), f.getMonth() + meses,
    Math.min(f.getDate(), new Date(f.getFullYear(), f.getMonth() + meses + 1, 0).getDate()));
  const diaCorto = (texto) => diaDe(texto).toLocaleDateString('es-CR', { day: 'numeric', month: 'short', year: 'numeric' });
  const plural = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;

  // Rojo: falta menos de un mes (o ya venció). Amarillo: menos de dos. Verde: más.
  function cuentaRegresiva(vence) {
    const hoy = hoySinHora();
    const fin = diaDe(vence);
    const dias = Math.round((fin - hoy) / DIA_MS);
    if (dias < 0) return { color: 'no', texto: `Venció hace ${plural(-dias, 'día', 'días')}` };
    if (dias === 0) return { color: 'no', texto: 'Vence hoy' };
    const color = hoy >= sumarMeses(fin, -1) ? 'no' : hoy >= sumarMeses(fin, -2) ? 'aviso' : 'si';
    let meses = 0;
    while (sumarMeses(hoy, meses + 1) <= fin) meses += 1;
    const resto = Math.round((fin - sumarMeses(hoy, meses)) / DIA_MS);
    const partes = [meses && plural(meses, 'mes', 'meses'), resto && plural(resto, 'día', 'días')].filter(Boolean);
    return { color, texto: partes.join(' y '), dias };
  }

  // Prueba gratuita: cuánto le queda (o si ya venció). null = sin prueba.
  function estadoPrueba(n) {
    if (!n.prueba_hasta) return null;
    const fin = new Date(n.prueba_hasta);
    const ms = fin - Date.now();
    const hasta = fin.toLocaleDateString('es-CR', { day: 'numeric', month: 'short' });
    if (ms <= 0) return { vencida: true, color: 'no', corto: 'Prueba vencida', largo: `Venció el ${hasta}` };
    const dias = Math.ceil(ms / DIA_MS);
    return { vencida: false, color: dias <= 2 ? 'aviso' : 'si', corto: `Prueba · ${plural(dias, 'día', 'días')}`,
      largo: `Hasta el ${hasta} (${dias === 1 ? 'queda 1 día' : `quedan ${dias} días`})` };
  }

  function celdaPrueba(n, guardar) {
    const prueba = estadoPrueba(n);
    const dias = el('select', { 'aria-label': `Días de prueba de ${n.nombre}` },
      ...[3, 7, 14, 30].map((d) => el('option', { value: String(d) }, plural(d, 'día', 'días'))));
    dias.value = '7';
    const dar = el('button', { class: 'boton chico secundario', type: 'button' }, prueba && !prueba.vencida ? 'Extender' : 'Dar prueba');
    dar.addEventListener('click', () => guardar({ prueba_dias: Number(dias.value) },
      `Prueba gratuita de ${plural(Number(dias.value), 'día', 'días')}: el negocio queda activo`));
    const pago = prueba ? botonConfirmar('Ya pagó', 'Confirmar: quitar el límite',
      () => guardar({ prueba_hasta: null, ...(prueba.vencida ? { activo: true } : {}) }, 'Listo: el negocio sigue activo sin límite'), '') : null;
    return el('td', {},
      prueba ? el('div', {}, el('span', { class: `insignia ${prueba.color}` }, prueba.corto), ' ', el('span', { class: 'suave' }, prueba.largo)) : null,
      el('div', { class: 'fila', style: 'gap:0.4rem;margin-top:0.3rem;flex-wrap:nowrap' }, dias, dar, pago));
  }

  function pintarPagos() {
    // Primero los que vencen antes; los que no tienen suscripción anotada, al final.
    const orden = [...negocios].sort((a, b) => (a.suscripcion_vence || '9999').localeCompare(b.suscripcion_vence || '9999')
      || a.nombre.localeCompare(b.nombre));
    $('#tabla-pagos').replaceChildren(...(orden.length ? orden.map(filaPago)
      : [el('tr', {}, el('td', { colspan: 7, class: 'suave' }, 'Todavía no hay negocios.'))]));
  }

  function filaPago(n) {
    const guardar = async (cuerpo, aviso) => {
      try {
        await llamar(`/api/negocios/${n.id}`, { metodo: 'PATCH', cuerpo });
        toast(aviso, 'exito');
      } catch (e) { toast(e.message, 'error'); }
      await cargarNegocios(); // con error, vuelve a mostrar lo guardado
    };
    const plan = el('select', { 'aria-label': `Plan de ${n.nombre}` },
      el('option', { value: '' }, 'Sin plan'), el('option', { value: 'semestral' }, 'Semestral'), el('option', { value: 'anual' }, 'Anual'));
    plan.value = n.suscripcion_plan || '';
    plan.addEventListener('change', () => guardar({ suscripcion_plan: plan.value || null }, 'Plan guardado'));
    const inicio = el('input', { type: 'date', value: n.suscripcion_inicio || '', 'aria-label': `Inicio del período de ${n.nombre}` });
    inicio.addEventListener('change', () => guardar({ suscripcion_inicio: inicio.value || null }, 'Fecha guardada'));

    let falta;
    if (n.suscripcion_vence) {
      const cuenta = cuentaRegresiva(n.suscripcion_vence);
      falta = el('td', {}, el('span', { class: `insignia ${cuenta.color}` }, cuenta.texto),
        cuenta.dias > 31 ? el('span', { class: 'suave' }, ` (${cuenta.dias} días)`) : null);
    } else {
      falta = el('td', { class: 'suave' }, n.suscripcion_plan ? 'Falta la fecha' : n.suscripcion_inicio ? 'Falta el plan' : '—');
    }
    return el('tr', {},
      el('td', {}, el('strong', {}, n.nombre), n.activo ? null : el('span', { class: 'suave' }, ' (inactivo)')),
      el('td', {}, plan),
      el('td', {}, inicio),
      el('td', {}, n.suscripcion_vence ? diaCorto(n.suscripcion_vence) : '—'),
      falta,
      el('td', {}, n.suscripcion_vence
        ? botonConfirmar('Renovar', `Confirmar: desde el ${diaCorto(n.suscripcion_vence)}`,
          () => guardar({ suscripcion_inicio: n.suscripcion_vence }, `Renovado: nuevo período desde el ${diaCorto(n.suscripcion_vence)}`), '')
        : null),
      celdaPrueba(n, guardar));
  }

  function mostrarMiniatura(selector, url) {
    $(selector).hidden = !url;
    if (url) $(selector).src = url;
  }

  function abrirFormNegocio(n = null, { desplazar = true } = {}) {
    editando = n;
    $('#titulo-form-negocio').textContent = n ? `Editar ${n.nombre}` : 'Nuevo negocio';
    $('#n-nombre').value = n?.nombre || '';
    $('#n-slug').value = n?.slug || '';
    $('#n-slug').disabled = Boolean(n); // el slug no cambia: rompería los enlaces y QR impresos
    // Programa: estampas, puntos o cashback (antes de pintar los niveles, que dependen de él).
    const tipo = ['puntos', 'cashback', 'ruta'].includes(n?.tipo_programa) ? n.tipo_programa : 'estampas';
    document.querySelector(`input[name="n-tipo"][value="${tipo}"]`).checked = true;
    $('#n-cashback-porcentaje').value = n?.cashback_porcentaje ?? 5;
    $('#n-cashback-minimo').value = n?.cashback_minimo ?? '';
    document.querySelector(`input[name="n-cashback-franja"][value="${n?.cashback_texto_franja === false ? 'foto' : 'texto'}"]`).checked = true;
    // Premios sorpresa (solo estampas)
    $('#n-sorpresas-activas').checked = Boolean(n?.sorpresas_activas);
    $('#n-sorpresas-premios').value = (Array.isArray(n?.sorpresas_premios) ? n.sorpresas_premios : []).join('\n');
    $('#n-sorpresas-probabilidad').value = n?.sorpresas_probabilidad ?? 5;
    $('#n-sorpresas-tope').value = n?.sorpresas_tope_mes ?? '';
    $('#n-sorpresa').value = '';
    $('#n-sorpresa-quitar').checked = false;
    mostrarMiniatura('#n-sorpresa-actual', n?.sorpresa_estampa_url);
    $('#n-sorpresa-quitar-fila').hidden = !n?.sorpresa_estampa_url;
    $('#n-sorpresa-aviso').hidden = true;
    mostrarSorpresas();
    $('#n-colones-punto').value = n?.colones_por_punto || 1000;
    $('#n-puntos-barra').checked = n?.puntos_barra !== false;
    $('#n-catalogo').replaceChildren(...(Array.isArray(n?.premios_puntos) ? n.premios_puntos : []).map(filaCatalogo));
    $('#n-factura-obligatoria').checked = Boolean(n?.puntos_factura_obligatoria);
    $('#n-tope').value = n?.puntos_tope_compra ?? '';
    $('#n-espera').value = n?.puntos_espera_minutos ?? '';
    mostrarTipo();
    $('#n-logo').value = '';
    $('#n-sello').value = '';
    $('#n-sello-quitar').checked = false;
    mostrarMiniatura('#n-logo-actual', n?.logo_url);
    $('#n-ocultar-nombre').checked = Boolean(n?.ocultar_nombre);
    mostrarMiniatura('#n-sello-actual', n?.sello_url);
    $('#n-sello-quitar-fila').hidden = !n?.sello_url;
    $('#n-final').value = '';
    mostrarMiniatura('#n-final-actual', n?.estampa_final_url);
    $('#n-final-aviso').hidden = true;
    $('#n-primario').value = n?.color_primario || '#1a1a2e';
    $('#n-secundario').value = n?.color_secundario || '#ffffff';
    $('#n-fondo-igual').checked = !n?.color_fondo_sellos;
    $('#n-fondo-sellos').value = n?.color_fondo_sellos || n?.color_primario || '#1a1a2e';
    $('#n-fondo-sellos').disabled = $('#n-fondo-igual').checked;
    $('#n-fondo-foto').value = '';
    $('#n-fondo-quitar').checked = false;
    mostrarMiniatura('#n-fondo-actual', n?.fondo_estampas_url);
    $('#n-fondo-quitar-fila').hidden = !n?.fondo_estampas_url;
    $('#n-fondo-efecto').value = n?.fondo_estampas_efecto || 'nitida';
    $('#n-fondo-aviso').hidden = true;
    mostrarFondo();
    $('#n-inactividad-activa').checked = Boolean(n?.inactividad_meses);
    $('#n-inactividad-meses').value = String(n?.inactividad_meses || 3);
    mostrarInactividad();
    $('#n-sellos').value = n?.sellos_para_premio || 10;
    $('#n-premio').value = n?.descripcion_premio || 'Producto gratis';
    $('#n-niveles-activos').checked = Boolean(n?.niveles_activos);
    pintarNiveles(n);
    $('#n-temporada-meses').value = String(n?.temporada_meses || 3);
    $('#n-temporada-inicio').value = n?.temporada_inicio || primerDiaDelMes();
    mostrarNiveles();
    abrirFestivo(n);
    $('#n-notificaciones').checked = Boolean(n?.notificaciones_activas);
    $('#n-sin-limite').checked = Boolean(n?.notificaciones_sin_limite);
    $('#n-empresa').checked = Boolean(n?.clientes_empresa);
    $('#n-codigo-cliente').checked = Boolean(n?.pide_codigo_cliente);
    $('#n-reglas').value = (n?.reglas_lista || []).join('\n');
    reglasAlAbrir = $('#n-reglas').value;
    $('#n-logo-aviso').hidden = true;
    $('#n-sello-aviso').hidden = true;
    const pendientes = n?.estampas_pendientes === 'ocultas' ? 'ocultas' : 'gris';
    document.querySelector(`input[name="n-pendientes"][value="${pendientes}"]`).checked = true;
    reiniciarEstampas();
    ponerSaldoPrevio();
    actualizarVistaPrevia();
    mensaje($('#error-negocio'), '');
    $('#form-negocio').hidden = false;
    if (desplazar) {
      $('#form-negocio').scrollIntoView({ behavior: 'smooth' });
      $('#n-nombre').focus();
    }
  }
  // Las reglas solo se envían si se tocaron: así un negocio con las sugeridas las
  // sigue teniendo al día aunque cambie el premio o la cantidad de estampas.
  let reglasAlAbrir = '';
  $('#n-reglas-sugeridas').addEventListener('click', () => {
    $('#n-reglas').value = '';
    toast('Al guardar se usarán las reglas sugeridas.');
  });

  $('#nuevo-negocio').addEventListener('click', () => abrirFormNegocio());
  $('#cancelar-negocio').addEventListener('click', () => { $('#form-negocio').hidden = true; });
  $('#n-fondo-igual').addEventListener('change', () => {
    $('#n-fondo-sellos').disabled = $('#n-fondo-igual').checked;
    if ($('#n-fondo-igual').checked) $('#n-fondo-sellos').value = $('#n-primario').value;
  });
  $('#n-primario').addEventListener('input', () => {
    if ($('#n-fondo-igual').checked) $('#n-fondo-sellos').value = $('#n-primario').value;
  });
  $('#n-nombre').addEventListener('input', () => {
    if (editando) return;
    $('#n-slug').value = $('#n-nombre').value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  });

  // Sube el archivo tal cual; el servidor lo valida y lo convierte a PNG.
  async function subirArchivo(ruta, archivo) {
    const r = await fetch(ruta, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': archivo.type || 'application/octet-stream' },
      body: archivo,
    });
    const datos = await r.json().catch(() => ({}));
    if (r.status === 401) salir();
    if (!r.ok) throw new Error(datos.error || 'No se pudo subir la imagen.');
    return datos.negocio;
  }
  const subirImagen = (negocioId, tipo, archivo) => subirArchivo(`/api/negocios/${negocioId}/imagenes/${tipo}`, archivo);

  // --- Temporada festiva -----------------------------------------------------
  // Las festividades vienen del servidor (services/festivos.service.js) con sus fechas
  // sugeridas y colores. El negocio puede tener logo, estampa o fondo propios por festividad.
  let catalogoFestivos = [];
  async function cargarFestivos() {
    try {
      catalogoFestivos = (await llamar('/api/operador/festivos')).festivos;
    } catch { catalogoFestivos = []; }
    $('#n-festivo').replaceChildren(el('option', { value: '' }, 'Ninguna'),
      ...catalogoFestivos.map((f) => el('option', { value: f.clave }, f.nombre)));
  }
  const TIPOS_FESTIVO = ['sello', 'fondo', 'logo'];
  const festivoElegido = () => catalogoFestivos.find((f) => f.clave === $('#n-festivo').value) || null;
  const bloqueFestivo = (tipo) => document.querySelector(`[data-festivo-tipo="${tipo}"]`);
  const archivoFestivo = (tipo) => bloqueFestivo(tipo).querySelector('input[type=file]').files[0] || null;
  const quitarFestivo = (tipo) => bloqueFestivo(tipo).querySelector('[data-festivo-quitar]').checked;
  const propiaFestiva = (tipo) => {
    const f = festivoElegido();
    return (f && editando?.festivos_marca?.[f.clave]?.[`${tipo}_url`]) || null;
  };
  // La festividad que se muestra en la vista previa (si está elegida y marcada "Ver").
  const festivoEnVista = () => ($('#n-festivo-ver').checked ? festivoElegido() : null);
  const hoyTexto = () => {
    const h = new Date();
    return `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, '0')}-${String(h.getDate()).padStart(2, '0')}`;
  };
  const urlsFestivas = {};

  // sugerir: al cambiar de festividad, pone sus fechas sugeridas (la próxima temporada).
  function mostrarFestivo({ sugerir = false } = {}) {
    const f = festivoElegido();
    $('#n-festivo-config').hidden = !f;
    if (!f) return;
    if (sugerir && f.sugerencia) {
      $('#n-festivo-inicio').value = f.sugerencia.inicio;
      $('#n-festivo-fin').value = f.sugerencia.fin;
    }
    $('#n-festivo-muestras').replaceChildren(...['tarjeta', 'texto', 'fondo'].map((k) => el('i', { style: `background:${f.colores[k]}` })));
    for (const tipo of TIPOS_FESTIVO) {
      const bloque = bloqueFestivo(tipo);
      const propia = propiaFestiva(tipo);
      const archivo = archivoFestivo(tipo);
      if (urlsFestivas[tipo]) URL.revokeObjectURL(urlsFestivas[tipo]);
      urlsFestivas[tipo] = archivo ? URL.createObjectURL(archivo) : null;
      const deLaFestividad = tipo === 'logo' ? (editando?.logo_url || '') : `/img/festivos/${f.clave}/${tipo}.png`;
      const url = urlsFestivas[tipo] || (!quitarFestivo(tipo) && propia) || deLaFestividad;
      const img = bloque.querySelector('[data-festivo-miniatura]');
      img.hidden = !url;
      if (url) img.src = url;
      bloque.querySelector('[data-festivo-quitar-fila]').hidden = !propia;
    }
    const hoy = hoyTexto();
    const inicio = $('#n-festivo-inicio').value;
    const fin = $('#n-festivo-fin').value;
    let estado;
    if (inicio && fin && fin < inicio) estado = 'La fecha «Hasta» es antes de «Desde».';
    else if (inicio && hoy < inicio) estado = `Empieza el ${diaCorto(inicio)}${fin ? ` y termina el ${diaCorto(fin)}` : ''}. Hasta entonces, la tarjeta se ve normal.`;
    else if (fin && hoy > fin) estado = `Ya terminó (${diaCorto(fin)}): la tarjeta se ve normal.`;
    else estado = `Vigente: la tarjeta se viste de ${f.nombre}${fin ? ` hasta el ${diaCorto(fin)}` : ' (sin fecha de fin)'}.`;
    $('#n-festivo-estado').textContent = estado;
  }

  function abrirFestivo(n) {
    $('#n-festivo').value = n?.festivo || '';
    $('#n-festivo-inicio').value = n?.festivo_inicio || '';
    $('#n-festivo-fin').value = n?.festivo_fin || '';
    $('#n-festivo-colores').checked = Boolean(n?.festivo_colores);
    $('#n-festivo-ver').checked = true;
    for (const tipo of TIPOS_FESTIVO) {
      bloqueFestivo(tipo).querySelector('input[type=file]').value = '';
      bloqueFestivo(tipo).querySelector('[data-festivo-quitar]').checked = false;
    }
    mostrarFestivo();
  }

  const datosDeFestivo = () => ({
    festivo: $('#n-festivo').value || null,
    festivo_inicio: $('#n-festivo').value ? $('#n-festivo-inicio').value || null : null,
    festivo_fin: $('#n-festivo').value ? $('#n-festivo-fin').value || null : null,
    festivo_colores: Boolean($('#n-festivo').value) && $('#n-festivo-colores').checked,
  });

  // Después de guardar: sube o quita el logo, la estampa y el fondo propios de la festividad.
  async function guardarImagenesFestivas(negocio) {
    const f = festivoElegido();
    if (!f) return negocio;
    let actual = negocio;
    for (const tipo of TIPOS_FESTIVO) {
      const ruta = `/api/negocios/${negocio.id}/festivos/${f.clave}/${tipo}`;
      const archivo = archivoFestivo(tipo);
      if (archivo) actual = await subirArchivo(ruta, archivo);
      else if (quitarFestivo(tipo) && propiaFestiva(tipo)) actual = (await llamar(ruta, { metodo: 'DELETE' })).negocio;
    }
    return actual;
  }

  $('#n-festivo').addEventListener('change', () => { mostrarFestivo({ sugerir: true }); actualizarVistaPrevia(); });
  $('#n-puntos-barra').addEventListener('change', () => actualizarVistaPrevia());
  for (const id of ['#n-festivo-inicio', '#n-festivo-fin']) $(id).addEventListener('change', () => mostrarFestivo());
  for (const tipo of TIPOS_FESTIVO) {
    bloqueFestivo(tipo).querySelector('input[type=file]').addEventListener('change', () => { mostrarFestivo(); actualizarVistaPrevia(); });
    bloqueFestivo(tipo).querySelector('[data-festivo-quitar]').addEventListener('change', () => { mostrarFestivo(); actualizarVistaPrevia(); });
  }

  // --- Niveles por temporada -----------------------------------------------------
  // Mismos niveles y valores por defecto que el servidor (services/niveles.service.js).
  const NIVELES = [
    { clave: 'bronce', nombre: 'Bronce', tarjetas: 0, puntos: 0, compras: 0 },
    { clave: 'plata', nombre: 'Plata', tarjetas: 2, puntos: 500, compras: 50000 },
    { clave: 'oro', nombre: 'Oro', tarjetas: 4, puntos: 1500, compras: 150000 },
    { clave: 'diamante', nombre: 'Diamante', tarjetas: 6, puntos: 3000, compras: 300000 },
  ];
  for (let meses = 1; meses <= 12; meses++) {
    $('#n-temporada-meses').append(el('option', { value: meses }, `${meses} ${meses === 1 ? 'mes' : 'meses'}`));
  }

  // La meta de cada nivel va en tarjetas canjeadas (estampas), puntos ganados (puntos)
  // o colones comprados en la temporada (cashback).
  const metaDeNivel = () => ({ puntos: 'puntos', cashback: 'compras' })[tipoPrograma()] || 'tarjetas';
  const METAS = ['tarjetas', 'puntos', 'compras'];
  const TEXTO_META = {
    tarjetas: { columna: 'Tarjetas para llegar', aria: 'Tarjetas canjeadas', max: 100 },
    puntos: { columna: 'Puntos en la temporada', aria: 'Puntos ganados', max: 100000000 },
    compras: { columna: 'Compras en la temporada (₡)', aria: 'Colones comprados', max: 1000000000 },
  };

  function pintarNiveles(n) {
    const propios = Array.isArray(n?.niveles) ? n.niveles : [];
    const meta = metaDeNivel();
    const texto = TEXTO_META[meta];
    const conPuntos = meta !== 'tarjetas'; // puntos o cashback: el premio del nivel es un beneficio
    const filas = NIVELES.map((nivel) => {
      const propio = propios.find((p) => p?.clave === nivel.clave) || {};
      return el('div', { class: 'fila-nivel' },
        el('span', { class: 'nombre-nivel' }, insigniaNivel(nivel.clave, 26), nivel.nombre),
        nivel.clave === 'bronce'
          ? el('span', { class: 'desde-inscripcion' }, 'Desde la inscripción')
          : el('input', {
            type: 'number', min: 1, max: texto.max, value: propio[meta] ?? nivel[meta], 'data-tarjetas': nivel.clave,
            'aria-label': `${texto.aria} para llegar a ${nivel.nombre}`,
          }),
        el('input', {
          class: 'premio-nivel', type: 'text', maxlength: 120, value: propio.premio || '', 'data-premio-nivel': nivel.clave,
          placeholder: conPuntos ? 'Beneficio (opcional)' : 'Igual a la descripción del premio',
          'aria-label': `${conPuntos ? 'Beneficio' : 'Premio'} del nivel ${nivel.nombre}`,
        }));
    });
    $('#n-niveles').replaceChildren(
      el('div', { class: 'fila-nivel encabezado' },
        el('span', {}, 'Nivel'), el('span', {}, texto.columna),
        el('span', {}, conPuntos ? 'Beneficio de este nivel' : 'Premio de este nivel')),
      ...filas);
    $('#n-niveles-ayuda-puntos').hidden = meta !== 'puntos';
    $('#n-niveles-ayuda-cashback').hidden = meta !== 'compras';
    $('#n-niveles-ayuda-estampas').hidden = meta !== 'tarjetas';
  }

  const nivelesActivos = () => $('#n-niveles-activos').checked && tipoPrograma() !== 'ruta'; // la ruta no usa niveles
  const premioDeNivel = (clave) => document.querySelector(`[data-premio-nivel="${clave}"]`)?.value.trim()
    || $('#n-premio').value.trim() || 'Premio';

  function primerDiaDelMes() {
    const hoy = new Date();
    return `${hoy.getFullYear()}-${String(hoy.getMonth() + 1).padStart(2, '0')}-01`;
  }

  // Misma cuenta que el servidor: temporadas de `meses` encadenadas desde `inicio`.
  function temporadaActual(inicio, meses, hoy = new Date()) {
    const [y, m, d] = inicio.split('-').map(Number);
    const fecha = (k) => {
      const total = y * 12 + (m - 1) + k;
      const ny = Math.floor(total / 12);
      const nm = total - ny * 12;
      return new Date(ny, nm, Math.min(d, new Date(ny, nm + 1, 0).getDate()));
    };
    if (hoy < fecha(0)) return { porEmpezar: true, desde: fecha(0) };
    let k = 0;
    while (fecha((k + 1) * meses) <= hoy) k += 1;
    const siguiente = fecha((k + 1) * meses);
    return { desde: fecha(k * meses), hasta: new Date(siguiente.getFullYear(), siguiente.getMonth(), siguiente.getDate() - 1) };
  }

  function mostrarNiveles() {
    $('#n-niveles-config').hidden = !nivelesActivos();
    const inicio = $('#n-temporada-inicio').value;
    const formato = (f) => f.toLocaleDateString('es-CR', { day: 'numeric', month: 'short', year: 'numeric' });
    if (!inicio) {
      $('#n-temporada-actual').textContent = 'Si no elige una fecha, la primera temporada empieza hoy.';
      return;
    }
    const t = temporadaActual(inicio, Number($('#n-temporada-meses').value) || 3);
    $('#n-temporada-actual').textContent = t.porEmpezar
      ? `La primera temporada empieza el ${formato(t.desde)}.`
      : `Temporada actual: del ${formato(t.desde)} al ${formato(t.hasta)}. Después todos vuelven a Bronce.`;
  }
  $('#form-negocio').addEventListener('input', mostrarNiveles);

  // Lo que se envía al guardar (solo si los niveles están activos: si no, se conserva lo anterior).
  function datosDeNiveles() {
    if (!nivelesActivos()) return { niveles_activos: false };
    // Se manda la meta que se ve; las de los otros programas se conservan como estaban guardadas.
    const meta = metaDeNivel();
    const otras = METAS.filter((m) => m !== meta);
    const guardados = Array.isArray(editando?.niveles) ? editando.niveles : [];
    return {
      niveles_activos: true,
      niveles: NIVELES.map((nivel) => {
        const guardado = guardados.find((p) => p?.clave === nivel.clave) || {};
        return {
          clave: nivel.clave,
          [meta]: nivel.clave === 'bronce' ? 0 : Number(document.querySelector(`[data-tarjetas="${nivel.clave}"]`).value),
          ...Object.fromEntries(otras.filter((otra) => Number.isInteger(guardado[otra])).map((otra) => [otra, guardado[otra]])),
          premio: document.querySelector(`[data-premio-nivel="${nivel.clave}"]`).value,
        };
      }),
      temporada_meses: Number($('#n-temporada-meses').value),
      temporada_inicio: $('#n-temporada-inicio').value || null,
    };
  }

  // --- Programa de puntos ----------------------------------------------------------
  const tipoPrograma = () => document.querySelector('input[name="n-tipo"]:checked').value;
  const numeroCR = (n) => Number(n).toLocaleString('es-CR');

  // Una fila del catálogo: nombre y puntos. El id de los premios guardados se
  // conserva para que el staff siga canjeando el mismo premio.
  function filaCatalogo(premio = {}) {
    const fila = el('div', { class: 'fila-catalogo', 'data-id': premio.id || '' },
      el('input', { type: 'text', maxlength: 60, value: premio.nombre || '', placeholder: 'Ej.: Café americano', 'aria-label': 'Premio' }),
      el('input', { type: 'number', min: 1, value: premio.puntos ?? '', placeholder: 'Puntos', 'aria-label': 'Puntos que cuesta' }),
      el('button', { type: 'button', class: 'boton chico secundario', 'aria-label': 'Quitar este premio' }, 'Quitar'));
    fila.querySelector('button').addEventListener('click', () => { fila.remove(); actualizarVistaPrevia(); });
    return fila;
  }
  $('#n-agregar-premio').addEventListener('click', () => {
    if ($('#n-catalogo').children.length >= 12) return toast('El catálogo admite hasta 12 premios.', 'error');
    const fila = filaCatalogo();
    $('#n-catalogo').append(fila);
    fila.querySelector('input').focus();
  });

  // Premios completos (con nombre y puntos), del más barato al más caro.
  function catalogoActual() {
    return [...$('#n-catalogo').children].map((fila) => {
      const [nombre, puntos] = fila.querySelectorAll('input');
      return { id: fila.dataset.id || undefined, nombre: nombre.value.trim(), puntos: Number(puntos.value) };
    }).filter((p) => p.nombre && Number.isInteger(p.puntos) && p.puntos > 0).sort((a, b) => a.puntos - b.puntos);
  }

  const porcentajeCashback = () => Number($('#n-cashback-porcentaje').value) || 5;
  const textoEnFranja = () => document.querySelector('input[name="n-cashback-franja"]:checked').value === 'texto';
  const minimoCashback = () => {
    const valor = Number.parseInt($('#n-cashback-minimo').value, 10);
    return valor > 0 ? valor : null;
  };

  function mostrarTipo() {
    const tipo = tipoPrograma();
    const conPuntos = tipo === 'puntos';
    const conCashback = tipo === 'cashback';
    $('#n-config-puntos').hidden = !conPuntos;
    $('#n-config-cashback').hidden = !conCashback;
    const conRuta = tipo === 'ruta';
    $('#n-config-ruta').hidden = !conRuta;
    $('#n-config-compras').hidden = tipo === 'estampas' || conRuta; // factura, tope y espera
    // La ruta no usa niveles ni reinicio por inactividad (es un evento); su estampa es el logo de cada puesto.
    $('#n-campo-niveles').hidden = conRuta;
    $('#n-campo-inactividad').hidden = conRuta;
    $('#n-sellos-etiqueta').textContent = conRuta ? 'Puestos que hay que visitar para el premio' : 'Estampas para premio';
    // Puntos y cashback no usan imágenes de estampas. Con cashback la franja es la foto
    // del negocio con el porcentaje escrito, o solo la foto (una portada que diseña el negocio).
    $('#n-bloque-estampas').hidden = tipo !== 'estampas';
    const portada = conCashback && !textoEnFranja();
    $('#n-fondo-titulo').textContent = portada ? 'Portada de la tarjeta'
      : conCashback ? 'Foto del negocio' : 'Foto de fondo de las estampas';
    $('#n-fondo-opcional').textContent = conCashback
      ? '(recomendada; si no, el color de fondo)' : '(opcional; va en lugar del color de fondo)';
    $('#n-fondo-ayuda-estampas').hidden = conCashback;
    $('#n-fondo-ayuda-cashback').hidden = !conCashback || portada;
    $('#n-fondo-ayuda-portada').hidden = !portada;
    $('#n-franja-pct').textContent = `${String(porcentajeCashback()).replace('.', ',')} %`;
    $('#n-fondo-sellos-titulo').textContent = conCashback ? 'Fondo de la franja' : 'Fondo de las estampas';
    if (tipo === 'estampas') mostrarModo();
    $('#n-fila-premio-estampas').hidden = tipo !== 'estampas' && !conRuta;
    $('#n-campo-sorpresas').hidden = tipo !== 'estampas';
    $('#n-regla-cashback').textContent = `Una compra de ₡12 500 suma ₡${numeroCR(Math.floor((12500 * porcentajeCashback()) / 100 + 1e-9))} de saldo.`;
    const colones = Number($('#n-colones-punto').value) || 1000;
    $('#n-regla-puntos').textContent = `1 punto por cada ₡${numeroCR(colones)}: una compra de ₡12 500 suma `
      + `${numeroCR(Math.floor(12500 / colones))} puntos.`;
  }
  document.querySelectorAll('input[name="n-tipo"]').forEach((opcion) => opcion.addEventListener('change', () => {
    pintarNiveles(editando); // la meta de los niveles cambia con el programa
    ponerSaldoPrevio();
    mostrarTipo();
    actualizarVistaPrevia();
  }));
  $('#n-colones-punto').addEventListener('input', mostrarTipo);
  $('#n-cashback-porcentaje').addEventListener('input', mostrarTipo);
  $('#n-cashback-porcentaje').addEventListener('change', actualizarVistaPrevia); // el % va escrito en la franja
  document.querySelectorAll('input[name="n-cashback-franja"]').forEach((opcion) => opcion.addEventListener('change', () => {
    mostrarTipo();
    actualizarVistaPrevia();
  }));
  $('#n-cashback-minimo').addEventListener('change', () => { ponerSaldoPrevio(); actualizarVistaPrevia(); });

  // Valor inicial del control de la vista previa: 3 estampas, o con puntos el 40 % del
  // premio más caro. El máximo se sube antes: un range recorta el valor a su máximo actual.
  function ponerSaldoPrevio() {
    const rango = $('#n-prev-llenos');
    const conEstampas = tipoPrograma() === 'estampas';
    if (tipoPrograma() === 'ruta') { // la ruta: de a un puesto, hasta los que tenga
      rango.max = puestosRuta();
      rango.value = Math.min(3, puestosRuta());
      return;
    }
    const tope = conEstampas ? 30 : topeVistaPrevia();
    rango.max = tope;
    rango.value = conEstampas ? 3 : Math.round(tope * 0.4);
  }

  // Máximo del control de la vista previa con saldo: el premio más caro (puntos) o
  // 1,5 veces el saldo mínimo (cashback; sin mínimo, ₡20 000).
  function topeVistaPrevia() {
    if (tipoPrograma() === 'cashback') return minimoCashback() ? Math.round(minimoCashback() * 1.5) : 20000;
    return Math.max(100, ...catalogoActual().map((p) => p.puntos));
  }

  // Ruta: cuántos emprendimientos tiene el negocio guardado (al menos uno, para la vista previa).
  const puestosRuta = () => Math.max(1, (editando?.ruta_paradas || []).length);

  // Lo que se envía al guardar. Con estampas no se mandan: lo de puntos y cashback queda como estaba.
  function datosDePuntos() {
    const tipo = tipoPrograma();
    if (tipo === 'estampas' || tipo === 'ruta') return { tipo_programa: tipo };
    const entero = (selector) => (String($(selector).value).trim() === '' ? null : Number($(selector).value));
    return {
      tipo_programa: tipo,
      ...(tipo === 'puntos'
        ? { colones_por_punto: Number($('#n-colones-punto').value), premios_puntos: catalogoActual(), puntos_barra: $('#n-puntos-barra').checked }
        : { cashback_porcentaje: porcentajeCashback(), cashback_minimo: minimoCashback(), cashback_texto_franja: textoEnFranja() }),
      puntos_factura_obligatoria: $('#n-factura-obligatoria').checked,
      puntos_tope_compra: entero('#n-tope'),
      puntos_espera_minutos: entero('#n-espera'),
    };
  }

  // --- Premios sorpresa (estampas) ----------------------------------------------
  const premiosSorpresa = () => $('#n-sorpresas-premios').value.split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
  function mostrarSorpresas() {
    $('#n-sorpresas-config').hidden = !$('#n-sorpresas-activas').checked;
    const pct = Number($('#n-sorpresas-probabilidad').value) || 5;
    $('#n-sorpresas-regla').textContent = `Más o menos 1 de cada ${Math.max(2, Math.round(100 / pct))} estampas.`;
  }
  $('#n-sorpresas-activas').addEventListener('change', () => { mostrarSorpresas(); actualizarVistaPrevia(); });
  $('#n-sorpresa').addEventListener('change', () => { revisarImagen('sorpresa'); actualizarVistaPrevia(); });
  $('#n-sorpresa-quitar').addEventListener('change', actualizarVistaPrevia);
  // En la vista previa, la 2.ª estampa (o la 1.ª) se ve como la estampa sorpresa, si hay imagen para ella.
  function posicionSorpresaPrevia(llenos) {
    const conImagen = $('#n-sorpresa').files[0] || (editando?.sorpresa_estampa_url && !$('#n-sorpresa-quitar').checked);
    if (tipoPrograma() !== 'estampas' || !$('#n-sorpresas-activas').checked || !conImagen || llenos < 1) return '';
    return Math.min(2, llenos);
  }
  $('#n-sorpresas-probabilidad').addEventListener('input', mostrarSorpresas);

  // Con otro programa no se mandan: la configuración queda guardada por si vuelve a estampas.
  function datosDeSorpresas() {
    if (tipoPrograma() !== 'estampas') return {};
    const tope = String($('#n-sorpresas-tope').value).trim();
    return {
      sorpresas_activas: $('#n-sorpresas-activas').checked,
      sorpresas_premios: premiosSorpresa(),
      sorpresas_probabilidad: Number($('#n-sorpresas-probabilidad').value) || 5,
      sorpresas_tope_mes: tope === '' ? null : Number(tope),
    };
  }

  // --- Reinicio por inactividad --------------------------------------------------
  for (let meses = 1; meses <= 36; meses++) {
    $('#n-inactividad-meses').append(el('option', { value: meses }, `${meses} ${meses === 1 ? 'mes' : 'meses'}`));
  }
  const mesesInactividad = () => Number($('#n-inactividad-meses').value) || 3;

  function mostrarInactividad() {
    const activa = $('#n-inactividad-activa').checked;
    $('#n-inactividad-config').hidden = !activa;
    if (!activa) return;
    const limite = sumarMeses(hoySinHora(), mesesInactividad())
      .toLocaleDateString('es-CR', { day: 'numeric', month: 'long', year: 'numeric' });
    $('#n-inactividad-resumen').textContent = 'Por ejemplo: si un cliente recibe hoy una estampa y no vuelve, '
      + `sus estampas vuelven a cero el ${limite}.`;
  }
  $('#form-negocio').addEventListener('input', mostrarInactividad);

  // --- Foto de fondo de las estampas ----------------------------------------------
  // El efecto solo se elige si va a haber foto (la nueva o la guardada que no se quita).
  function mostrarFondo() {
    const hayFoto = Boolean($('#n-fondo-foto').files[0] || (editando?.fondo_estampas_url && !$('#n-fondo-quitar').checked));
    $('#n-fondo-efecto-campo').hidden = !hayFoto;
  }
  $('#form-negocio').addEventListener('input', mostrarFondo);

  // Avisa (sin bloquear) si la foto es chica o no es horizontal.
  async function revisarFoto() {
    const archivo = $('#n-fondo-foto').files[0];
    const aviso = $('#n-fondo-aviso');
    aviso.hidden = true;
    if (!archivo) return;
    const url = URL.createObjectURL(archivo);
    const problemas = [];
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const { naturalWidth: ancho, naturalHeight: alto } = img;
      if (ancho < 1000) problemas.push(`La foto mide ${ancho} × ${alto} px; con menos de 1000 px de ancho se verá borrosa en el iPhone.`);
      if (ancho / alto < 1.5) problemas.push('No es horizontal: se recortará bastante arriba y abajo.');
    } catch {
      problemas.push('No se pudo leer la foto. Pruebe con un JPG o PNG.');
    } finally {
      URL.revokeObjectURL(url);
    }
    aviso.textContent = problemas.join(' ');
    aviso.hidden = !problemas.length;
  }
  $('#n-fondo-foto').addEventListener('change', () => { revisarFoto(); mostrarFondo(); actualizarVistaPrevia(); });

  // --- Una imagen distinta por estampa -----------------------------------------
  // Los cambios quedan aquí hasta Guardar, como el resto del formulario.
  const estampasNuevas = new Map(); // posición → { archivo, url } elegido y sin guardar
  const estampasQuitadas = new Set(); // posiciones con imagen guardada que se quitan al guardar
  let posicionElegida = 0;
  const totalEstampas = () => Math.min(30, Math.max(1, Number($('#n-sellos').value) || 10));

  // Posiciones con imagen propia guardada (1 = primera estampa).
  const estampasGuardadas = () => (editando?.estampas_urls || []).flatMap((url, i) => (url ? [i + 1] : []));
  // misma: una imagen para todas · ultima: todas iguales y la última con la suya ·
  // distintas: una imagen por posición.
  const modoEstampas = () => document.querySelector('input[name="n-modo-estampas"]:checked').value;
  const modoDistintas = () => modoEstampas() === 'distintas';

  function reiniciarEstampas() {
    for (const { url } of estampasNuevas.values()) URL.revokeObjectURL(url);
    estampasNuevas.clear();
    estampasQuitadas.clear();
    const modo = estampasGuardadas().length ? 'distintas' : editando?.estampa_final_url ? 'ultima' : 'misma';
    document.querySelector(`input[name="n-modo-estampas"][value="${modo}"]`).checked = true;
    mostrarModo();
    pintarEstampas();
  }

  // Muestra solo lo que corresponde al modo elegido. Cambiar de modo no borra
  // nada hasta Guardar; si se van a quitar imágenes guardadas, se avisa.
  function mostrarModo() {
    const modo = modoEstampas();
    $('#n-campo-misma').hidden = modo === 'distintas';
    $('#n-campo-final').hidden = modo !== 'ultima';
    $('#n-campo-distintas').hidden = modo !== 'distintas';
    const avisos = [];
    if (modo !== 'distintas' && estampasGuardadas().length) avisos.push('las imágenes que tiene cada estampa');
    if (modo !== 'ultima' && editando?.estampa_final_url) avisos.push('la imagen de la última estampa');
    $('#n-modo-aviso').textContent = `Al guardar se quitarán ${avisos.join(' y ')}.`;
    $('#n-modo-aviso').hidden = !avisos.length;
  }

  // Última estampa: el archivo nuevo a subir y si hay que quitar la guardada.
  function cambiosFinal() {
    const archivo = modoEstampas() === 'ultima' ? $('#n-final').files[0] : null;
    return { archivo, quitar: modoEstampas() !== 'ultima' && Boolean(editando?.estampa_final_url) };
  }
  $('#n-final').addEventListener('change', () => { revisarImagen('final'); actualizarVistaPrevia(); });
  document.querySelectorAll('input[name="n-modo-estampas"]').forEach((opcion) => {
    opcion.addEventListener('change', mostrarModo);
  });

  // Lo que hay que subir y quitar al guardar. Con "la misma para todas" se quitan
  // todas las imágenes por estampa guardadas; si no, solo las posiciones visibles.
  function cambiosEstampas() {
    if (!modoDistintas()) return { nuevas: [], quitadas: estampasGuardadas() };
    const total = totalEstampas();
    return {
      nuevas: [...estampasNuevas].filter(([posicion]) => posicion <= total),
      quitadas: [...estampasQuitadas].filter((posicion) => posicion <= total),
    };
  }

  // Imagen propia que tendrá la posición al guardar (null = usa la general).
  function imagenDeEstampa(posicion) {
    if (estampasNuevas.has(posicion)) return estampasNuevas.get(posicion).url;
    if (estampasQuitadas.has(posicion)) return null;
    return editando?.estampas_urls?.[posicion - 1] || null;
  }

  function pintarEstampas() {
    const casillas = [];
    for (let posicion = 1; posicion <= totalEstampas(); posicion++) {
      const imagen = imagenDeEstampa(posicion);
      casillas.push(el('div', { class: `estampa-propia${imagen ? ' con-imagen' : ''}` },
        el('button', {
          type: 'button',
          'aria-label': `${imagen ? 'Cambiar' : 'Elegir'} la imagen de la estampa ${posicion}`,
          onclick: () => { posicionElegida = posicion; $('#n-estampa-archivo').click(); },
        }, imagen ? el('img', { src: imagen, alt: '' }) : '+'),
        imagen
          ? el('button', {
            type: 'button', class: 'quitar', 'aria-label': `Quitar la imagen de la estampa ${posicion}`,
            onclick: () => quitarEstampa(posicion),
          }, `${posicion} · quitar`)
          : el('span', {}, String(posicion))));
    }
    $('#n-estampas').replaceChildren(...casillas);
  }

  function quitarEstampa(posicion) {
    const nueva = estampasNuevas.get(posicion);
    if (nueva) URL.revokeObjectURL(nueva.url);
    estampasNuevas.delete(posicion);
    if (editando?.estampas_urls?.[posicion - 1]) estampasQuitadas.add(posicion);
    pintarEstampas();
    actualizarVistaPrevia();
  }

  $('#n-estampa-archivo').addEventListener('change', () => {
    const archivo = $('#n-estampa-archivo').files[0];
    $('#n-estampa-archivo').value = '';
    if (!archivo || !posicionElegida) return;
    const anterior = estampasNuevas.get(posicionElegida);
    if (anterior) URL.revokeObjectURL(anterior.url);
    estampasNuevas.set(posicionElegida, { archivo, url: URL.createObjectURL(archivo) });
    estampasQuitadas.delete(posicionElegida);
    pintarEstampas();
    actualizarVistaPrevia();
  });
  $('#n-sellos').addEventListener('input', pintarEstampas);

  async function guardarEstampas(negocio) {
    const { nuevas, quitadas } = cambiosEstampas();
    for (const [posicion, { archivo }] of nuevas) {
      negocio = await subirArchivo(`/api/negocios/${negocio.id}/estampas/${posicion}`, archivo);
    }
    for (const posicion of quitadas) {
      negocio = (await llamar(`/api/negocios/${negocio.id}/estampas/${posicion}`, { metodo: 'DELETE' })).negocio;
    }
    return negocio;
  }

  // --- Medidas recomendadas: avisa (sin bloquear) si la imagen no es ideal ---
  const MEDIDAS = { logo: 660, sello: 300, final: 300, sorpresa: 300 };
  async function revisarImagen(tipo) {
    const archivo = $(`#n-${tipo}`).files[0];
    const aviso = $(`#n-${tipo}-aviso`);
    aviso.hidden = true;
    if (!archivo) return;
    const problemas = [];
    if (archivo.type === 'image/jpeg') {
      problemas.push('Los JPG no tienen fondo transparente: el fondo de la imagen se verá como un cuadro. Use PNG si puede.');
    }
    if (archivo.type !== 'image/svg+xml') {
      const url = URL.createObjectURL(archivo);
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
        const { naturalWidth: ancho, naturalHeight: alto } = img;
        // Un logo alargado se usa a lo ancho: basta con que tenga 200 px de alto.
        const logoAlargado = tipo === 'logo' && ancho / alto >= PROPORCION_ANCHO;
        if (logoAlargado ? alto < 200 : Math.min(ancho, alto) < MEDIDAS[tipo]) {
          const minimo = logoAlargado ? '200 px de alto' : `${MEDIDAS[tipo]} × ${MEDIDAS[tipo]} px`;
          problemas.push(`La imagen mide ${ancho} × ${alto} px; se recomienda al menos ${minimo} para que no se vea borrosa.`);
        }
        if (!logoAlargado && Math.abs(ancho - alto) / Math.max(ancho, alto) > 0.1) {
          problemas.push(`No es cuadrada (${ancho} × ${alto} px): quedará con espacio vacío a los lados.`);
        }
      } catch {
        problemas.push('No se pudo leer la imagen. Pruebe con otro archivo PNG.');
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    aviso.textContent = problemas.join(' ');
    aviso.hidden = !problemas.length;
  }

  // --- Vista previa de la tarjeta (iPhone / Android) -------------------------
  let urlLogoPrevia = null;
  let urlTiraPrevia = null;
  let temporizadorTira = null;
  let pedidoTira = 0;

  // Blanco o negro: Google elige el color del texto según el fondo.
  function textoSobre(hex) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? '#1f1f1f' : '#ffffff';
  }

  function actualizarVistaPrevia() {
    const nombre = $('#n-nombre').value.trim() || 'Nombre del negocio';
    const conPuntos = tipoPrograma() === 'puntos';
    const conCashback = tipoPrograma() === 'cashback';
    const conRuta = tipoPrograma() === 'ruta';
    // Con puntos o cashback, el control de la vista previa es el saldo; con ruta, los puestos visitados.
    const total = conRuta ? puestosRuta()
      : conPuntos || conCashback ? topeVistaPrevia() : Math.min(30, Math.max(1, Number($('#n-sellos').value) || 10));
    const rango = $('#n-prev-llenos');
    rango.max = total;
    const llenos = Math.min(Number(rango.value), total);
    $('#n-prev-que').textContent = conRuta ? 'Puestos visitados' : conCashback ? 'Saldo' : conPuntos ? 'Puntos' : 'Estampas obtenidas';
    $('#n-prev-llenos-valor').textContent = conCashback ? `₡${numeroCR(llenos)}`
      : conPuntos ? `${numeroCR(llenos)} puntos` : `${llenos} de ${total}`;
    const premio = $('#n-premio').value.trim() || 'Premio';
    // Con una festividad en la vista previa (y sus colores marcados), la tarjeta va con sus colores.
    const fest = festivoEnVista();
    const coloresFestivos = fest && $('#n-festivo-colores').checked ? fest.colores : null;
    const fondo = coloresFestivos ? coloresFestivos.tarjeta : $('#n-primario').value;
    const texto = coloresFestivos ? coloresFestivos.texto : $('#n-secundario').value;
    const faltan = conRuta ? Math.max(0, Math.min(Number($('#n-sellos').value) || total, total) - llenos) : total - llenos;

    const ios = $('#tarjeta-ios');
    ios.style.background = fondo;
    ios.style.color = texto;
    const android = $('#tarjeta-android');
    android.style.background = fondo;
    android.style.color = textoSobre(fondo);

    document.querySelectorAll('.vista-tarjeta [data-nombre]').forEach((n) => { n.textContent = nombre; });
    // Con niveles, arriba a la derecha va el nivel (en la vista previa, Bronce: el inicial).
    const conNiveles = nivelesActivos();
    document.querySelectorAll('.vista-tarjeta [data-premio]').forEach((n) => {
      n.textContent = conNiveles ? premioDeNivel('bronce') : premio;
    });
    document.querySelector('.vista-tarjeta [data-etiqueta-contador]').textContent = conNiveles ? 'NIVEL' : 'ESTAMPAS';
    document.querySelector('.vista-tarjeta [data-contador]').textContent = conNiveles ? 'BRONCE' : `${llenos}/${total}`;
    document.querySelector('.vista-tarjeta [data-etiqueta-contador-largo]').textContent = conNiveles ? 'Nivel' : 'Estampas';
    document.querySelector('.vista-tarjeta [data-contador-largo]').textContent = conNiveles ? 'Bronce' : `${llenos} / ${total}`;
    document.querySelector('.vista-tarjeta [data-faltan]').textContent = faltan === 0 ? '¡Listo!' : String(faltan);
    document.querySelector('.vista-tarjeta [data-etiqueta-premio]').textContent = 'PREMIO';
    document.querySelector('.vista-tarjeta [data-etiqueta-premio-largo]').textContent = 'Premio';
    document.querySelector('.vista-tarjeta [data-etiqueta-faltan]').textContent = 'FALTAN';
    document.querySelector('.vista-tarjeta [data-bloque-faltan]').hidden = false;
    if (conCashback) {
      // Lo mismo que muestran las tarjetas de cashback: saldo, el % y, si hay mínimo, cuánto falta para usarlo.
      const regla = `${porcentajeCashback().toLocaleString('es-CR')} % de cada compra`;
      const minimo = minimoCashback();
      document.querySelectorAll('.vista-tarjeta [data-premio]').forEach((n) => { n.textContent = regla; });
      document.querySelector('.vista-tarjeta [data-etiqueta-premio]').textContent = 'CASHBACK';
      document.querySelector('.vista-tarjeta [data-etiqueta-premio-largo]').textContent = 'Cashback';
      if (!conNiveles) {
        document.querySelector('.vista-tarjeta [data-etiqueta-contador]').textContent = 'SALDO';
        document.querySelector('.vista-tarjeta [data-contador]').textContent = `₡${numeroCR(llenos)}`;
        document.querySelector('.vista-tarjeta [data-etiqueta-contador-largo]').textContent = 'Saldo';
        document.querySelector('.vista-tarjeta [data-contador-largo]').textContent = `₡${numeroCR(llenos)}`;
      }
      document.querySelector('.vista-tarjeta [data-bloque-faltan]').hidden = !minimo;
      const puede = minimo && llenos >= minimo;
      document.querySelector('.vista-tarjeta [data-etiqueta-faltan]').textContent = puede ? 'PUEDE USARLO' : 'FALTAN';
      document.querySelector('.vista-tarjeta [data-faltan]').textContent = puede ? '¡Listo!' : `₡${numeroCR(Math.max(0, (minimo || 0) - llenos))}`;
    }
    if (conPuntos) {
      // Lo mismo que muestran las tarjetas de puntos: saldo, próximo premio y cuánto falta.
      const catalogo = catalogoActual();
      const siguiente = catalogo.find((p) => p.puntos > llenos);
      const premioVista = siguiente || catalogo[catalogo.length - 1];
      document.querySelectorAll('.vista-tarjeta [data-premio]').forEach((n) => { n.textContent = premioVista?.nombre || '—'; });
      document.querySelector('.vista-tarjeta [data-etiqueta-premio]').textContent = premioVista && !siguiente ? 'PUEDE CANJEAR' : 'PRÓXIMO PREMIO';
      document.querySelector('.vista-tarjeta [data-etiqueta-premio-largo]').textContent = 'Próximo premio';
      if (!conNiveles) {
        document.querySelector('.vista-tarjeta [data-etiqueta-contador]').textContent = 'PUNTOS';
        document.querySelector('.vista-tarjeta [data-contador]').textContent = numeroCR(llenos);
        document.querySelector('.vista-tarjeta [data-etiqueta-contador-largo]').textContent = 'Puntos';
        document.querySelector('.vista-tarjeta [data-contador-largo]').textContent = numeroCR(llenos);
      }
      document.querySelector('.vista-tarjeta [data-faltan]').textContent = !premioVista ? '—'
        : siguiente ? numeroCR(siguiente.puntos - llenos) : '¡Listo!';
    }

    if (conRuta) {
      document.querySelector('.vista-tarjeta [data-etiqueta-contador]').textContent = 'PUESTOS';
      document.querySelector('.vista-tarjeta [data-etiqueta-contador-largo]').textContent = 'Puestos';
      document.querySelector('.vista-tarjeta [data-faltan]').textContent = faltan === 0 ? '¡Completa!' : String(faltan);
      document.querySelector('.vista-tarjeta [data-etiqueta-faltan]').textContent = faltan === 0 ? 'RUTA' : 'FALTAN';
    }

    // Logo: el archivo recién elegido, o el guardado, o el ícono genérico.
    const archivoLogo = $('#n-logo').files[0];
    if (urlLogoPrevia) URL.revokeObjectURL(urlLogoPrevia);
    urlLogoPrevia = archivoLogo ? URL.createObjectURL(archivoLogo) : null;
    // Con la festividad en la vista previa, su logo propio (el elegido o el guardado), si tiene.
    const logoFestivo = fest ? (urlsFestivas.logo || (!quitarFestivo('logo') && propiaFestiva('logo'))) : null;
    const logo = logoFestivo || urlLogoPrevia || editando?.logo_url || null;
    const logoIos = document.querySelector('.vista-tarjeta [data-logo]');
    logoIos.hidden = !logo;
    if (logo && logoIos.getAttribute('src') !== logo) logoIos.src = logo;
    if (!logo) logoAncho = false;
    document.querySelector('.vista-tarjeta [data-logo-redondo]').src = logo
      || `/img/icono.png?tam=120&fondo=${fondo.slice(1)}&color=${texto.slice(1)}`;
    if (logo) document.querySelector('.vista-tarjeta [data-logo-ancho]').src = logo;
    mostrarCabeza();

    clearTimeout(temporizadorTira);
    temporizadorTira = setTimeout(() => pedirTira({ total, llenos, texto }), 250);
  }

  // --- Logo alargado: mismo criterio que el servidor (estampas.PROPORCION_ANCHO) ---
  // Se mide el dibujo sin su margen transparente: muchos logos anchos vienen
  // dentro de un lienzo cuadrado.
  const PROPORCION_ANCHO = 2;
  let logoAncho = false;

  function proporcionDibujo(img) {
    const escala = Math.min(1, 200 / Math.max(img.naturalWidth, img.naturalHeight));
    const ancho = Math.max(1, Math.round(img.naturalWidth * escala));
    const alto = Math.max(1, Math.round(img.naturalHeight * escala));
    const lienzo = document.createElement('canvas');
    lienzo.width = ancho;
    lienzo.height = alto;
    const ctx = lienzo.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, ancho, alto);
    const { data } = ctx.getImageData(0, 0, ancho, alto);
    let [x0, y0, x1, y1] = [ancho, alto, -1, -1];
    for (let y = 0; y < alto; y++) {
      for (let x = 0; x < ancho; x++) {
        if (data[(y * ancho + x) * 4 + 3] < 10) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x);
        y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
    }
    return x1 < 0 ? 1 : (x1 - x0 + 1) / (y1 - y0 + 1);
  }

  document.querySelector('.vista-tarjeta [data-logo]').addEventListener('load', (evento) => {
    try {
      logoAncho = proporcionDibujo(evento.currentTarget) >= PROPORCION_ANCHO;
    } catch {
      logoAncho = false; // imagen de otro dominio sin permiso de lectura: se asume cuadrada
    }
    mostrarCabeza();
  });

  // iPhone: el nombre se oculta si el negocio lo pide o si el logo es alargado.
  // Android: un logo alargado se ve completo en lugar del círculo.
  function mostrarCabeza() {
    document.querySelector('#tarjeta-ios [data-nombre]').style.visibility =
      $('#n-ocultar-nombre').checked || logoAncho ? 'hidden' : '';
    document.querySelector('.vista-tarjeta [data-logo-redondo]').hidden = logoAncho;
    document.querySelector('.vista-tarjeta [data-logo-ancho]').hidden = !logoAncho;
  }

  // Copia pequeña del archivo para la vista previa: a una estampa le bastan 300 px;
  // la foto de fondo ocupa toda la franja (750 px) y va en JPG.
  const reducidas = new WeakMap();
  function reducir(archivo, { maximo = 300, tipo = 'image/png' } = {}) {
    if (!reducidas.has(archivo)) {
      reducidas.set(archivo, (async () => {
        const url = URL.createObjectURL(archivo);
        try {
          const img = new Image();
          img.src = url;
          await img.decode();
          const ancho = img.naturalWidth || 300;
          const alto = img.naturalHeight || 300;
          const escala = Math.min(1, maximo / Math.max(ancho, alto));
          const lienzo = document.createElement('canvas');
          lienzo.width = Math.max(1, Math.round(ancho * escala));
          lienzo.height = Math.max(1, Math.round(alto * escala));
          lienzo.getContext('2d').drawImage(img, 0, 0, lienzo.width, lienzo.height);
          return await new Promise((listo) => lienzo.toBlob((copia) => listo(copia || archivo), tipo, 0.85));
        } catch {
          return archivo; // el servidor decide si es una imagen válida
        } finally {
          URL.revokeObjectURL(url);
        }
      })());
    }
    return reducidas.get(archivo);
  }

  // La zona de estampas la dibuja el servidor, igual que en las tarjetas reales.
  // Se le mandan solo los cambios sin guardar; lo demás lo toma del negocio guardado.
  async function pedirTira({ total, llenos, texto }) {
    const fondoSellos = $('#n-fondo-igual').checked ? $('#n-primario').value : $('#n-fondo-sellos').value;
    const { nuevas, quitadas } = cambiosEstampas();
    const final = cambiosFinal();
    const archivos = [['logo', $('#n-logo').files[0]], ['sello', $('#n-sello').files[0]], ['fondo', $('#n-fondo-foto').files[0]],
      ['final', final.archivo], ['sorpresa', $('#n-sorpresa').files[0]], ...nuevas.map(([posicion, { archivo }]) => [posicion, archivo])].filter(([, archivo]) => archivo);
    const fest = festivoEnVista();
    if (fest) {
      for (const tipo of ['sello', 'fondo']) if (archivoFestivo(tipo)) archivos.push([`festivo_${tipo}`, archivoFestivo(tipo)]);
    }
    const quitar = [...quitadas];
    if (fest) for (const tipo of ['sello', 'fondo']) if (quitarFestivo(tipo)) quitar.push(`festivo_${tipo}`);
    if ($('#n-sello-quitar').checked) quitar.push('sello');
    if (final.quitar) quitar.push('final');
    if ($('#n-fondo-quitar').checked) quitar.push('fondo');
    if ($('#n-sorpresa-quitar').checked) quitar.push('sorpresa');

    const numero = ++pedidoTira;
    const partes = await Promise.all(archivos.map(async ([nombre, archivo]) => [nombre,
      await (['fondo', 'festivo_fondo'].includes(nombre) ? reducir(archivo, { maximo: 1000, tipo: 'image/jpeg' }) : reducir(archivo))]));
    if (numero !== pedidoTira) return;
    const parametros = new URLSearchParams({
      total, llenos, fondo: fondoSellos.slice(1), color: texto.slice(1), tarjeta: $('#n-primario').value.slice(1),
      negocio_id: editando?.id || '',
      pendientes: document.querySelector('input[name="n-pendientes"]:checked').value,
      efecto: $('#n-fondo-efecto').value,
      tipo: tipoPrograma(),
      metas: tipoPrograma() === 'puntos' ? catalogoActual().map((p) => p.puntos).join(',') : '',
      porcentaje: tipoPrograma() === 'cashback' ? porcentajeCashback() : '',
      texto: tipoPrograma() === 'cashback' && !textoEnFranja() ? '0' : '',
      barra: tipoPrograma() === 'puntos' && !$('#n-puntos-barra').checked ? '0' : '',
      sorpresa: posicionSorpresaPrevia(llenos),
      nivel: nivelesActivos() ? 'bronce' : '', // la insignia del nivel inicial, como en la tarjeta
      festivo: fest?.clave || '',
      festivo_colores: fest && $('#n-festivo-colores').checked ? '1' : '',
      quitar: quitar.join(','),
      partes: partes.map(([nombre, png]) => `${nombre}:${png.size}`).join(','),
    });
    try {
      const r = await fetch(`/api/operador/vista-previa/estampas?${parametros}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: new Blob(partes.map(([, png]) => png)),
      });
      if (r.status === 401) return salir();
      if (!r.ok || numero !== pedidoTira) return; // llegó tarde: ya hay un pedido más nuevo
      if (urlTiraPrevia) URL.revokeObjectURL(urlTiraPrevia);
      urlTiraPrevia = URL.createObjectURL(await r.blob());
      document.querySelectorAll('.vista-tarjeta [data-tira]').forEach((img) => { img.src = urlTiraPrevia; });
    } catch { /* sin conexión: se mantiene la vista anterior */ }
  }

  $('#form-negocio').addEventListener('input', actualizarVistaPrevia);
  $('#n-logo').addEventListener('change', () => { revisarImagen('logo'); actualizarVistaPrevia(); });
  $('#n-sello').addEventListener('change', () => { revisarImagen('sello'); actualizarVistaPrevia(); });
  for (const [boton, mostrar] of [['#ver-ios', '#tarjeta-ios'], ['#ver-android', '#tarjeta-android']]) {
    $(boton).addEventListener('click', () => {
      for (const [b, t] of [['#ver-ios', '#tarjeta-ios'], ['#ver-android', '#tarjeta-android']]) {
        $(b).setAttribute('aria-pressed', String(b === boton));
        $(t).hidden = t !== mostrar;
      }
    });
  }

  $('#form-negocio').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const boton = evento.submitter;
    const cuerpo = {
      nombre: $('#n-nombre').value,
      color_primario: $('#n-primario').value,
      color_secundario: $('#n-secundario').value,
      color_fondo_sellos: $('#n-fondo-igual').checked ? null : $('#n-fondo-sellos').value,
      sellos_para_premio: Number($('#n-sellos').value),
      descripcion_premio: $('#n-premio').value,
      estampas_pendientes: document.querySelector('input[name="n-pendientes"]:checked').value,
      ocultar_nombre: $('#n-ocultar-nombre').checked,
      ...datosDeNiveles(),
      ...datosDePuntos(),
      ...datosDeSorpresas(),
      inactividad_meses: $('#n-inactividad-activa').checked ? mesesInactividad() : null,
      fondo_estampas_efecto: $('#n-fondo-efecto').value,
      ...datosDeFestivo(),
      notificaciones_activas: $('#n-notificaciones').checked,
      notificaciones_sin_limite: $('#n-sin-limite').checked,
      clientes_empresa: $('#n-empresa').checked,
      pide_codigo_cliente: $('#n-codigo-cliente').checked,
    };
    if ($('#n-sello-quitar').checked) cuerpo.sello_url = null;
    if ($('#n-sorpresa-quitar').checked && !$('#n-sorpresa').files[0]) cuerpo.sorpresa_estampa_url = null;
    const final = cambiosFinal();
    if (final.quitar) cuerpo.estampa_final_url = null;
    const fondo = $('#n-fondo-foto').files[0];
    if ($('#n-fondo-quitar').checked && !fondo) cuerpo.fondo_estampas_url = null;
    if ($('#n-reglas').value !== reglasAlAbrir) cuerpo.reglas = $('#n-reglas').value;
    if (boton) boton.disabled = true;
    try {
      const r = editando
        ? await llamar(`/api/negocios/${editando.id}`, { metodo: 'PATCH', cuerpo })
        : await llamar('/api/negocios', { metodo: 'POST', cuerpo: { ...cuerpo, slug: $('#n-slug').value } });
      let negocio = r.negocio;
      const logo = $('#n-logo').files[0];
      const sello = $('#n-sello').files[0];
      if (logo) negocio = await subirImagen(negocio.id, 'logo', logo);
      if (sello) negocio = await subirImagen(negocio.id, 'sello', sello);
      if (final.archivo) negocio = await subirImagen(negocio.id, 'final', final.archivo);
      if ($('#n-sorpresa').files[0]) negocio = await subirImagen(negocio.id, 'sorpresa', $('#n-sorpresa').files[0]);
      if (fondo) negocio = await subirImagen(negocio.id, 'fondo', fondo);
      negocio = await guardarEstampas(negocio);
      negocio = await guardarImagenesFestivas(negocio);
      toast(editando ? 'Guardado. Las tarjetas se actualizan en unos minutos.' : `Negocio creado. Inscripción: ${r.url_inscripcion}`, 'exito');
      await cargarNegocios();
      // Queda abierto con la vista previa nueva (la lista trae las reglas vigentes).
      abrirFormNegocio(negocios.find((x) => x.id === negocio.id) || negocio, { desplazar: false });
    } catch (e) {
      mensaje($('#error-negocio'), e.message);
    } finally {
      if (boton) boton.disabled = false;
    }
  });

  // --- Detalle: staff y clientes -------------------------------------------
  function abrirDetalle(n, { conAnalisis = false } = {}) {
    seleccionado = n;
    $('#tabla-clientes').replaceChildren();
    $('#buscar').value = '';
    pintarDetalle();
    cargarStaff();
    $('#analisis-negocio').replaceChildren();
    analisisDe = null;
    $('#analisis-detalle').open = conAnalisis;
    if (conAnalisis) montarAnalisisNegocio();
    $('#promos-negocio').replaceChildren();
    promosDe = null;
    $('#promos-detalle').open = false;
    $('#importar-negocio').replaceChildren();
    importarDe = null;
    $('#nfc-negocio').replaceChildren();
    nfcDe = null;
    $('#nfc-detalle').open = false;
    $('#importar-detalle').open = false;
    $('#importar-detalle').hidden = !['puntos', 'cashback'].includes(n.tipo_programa);
    $('#detalle').hidden = false;
    $('#detalle').scrollIntoView({ behavior: 'smooth' });
  }

  // --- Análisis ---------------------------------------------------------------
  // Se carga recién cuando se despliega, para no pedir datos que nadie mira.
  let analisisDe = null; // id del negocio cuyo análisis está montado
  function montarAnalisisNegocio() {
    if (!seleccionado || analisisDe === seleccionado.id) return;
    analisisDe = seleccionado.id;
    window.NT.analisis.montar($('#analisis-negocio'), {
      tipo: 'negocio', ruta: `/api/operador/negocios/${seleccionado.id}/analisis`, token, alNoAutorizado: salir,
    });
  }
  $('#analisis-detalle').addEventListener('toggle', () => { if ($('#analisis-detalle').open) montarAnalisisNegocio(); });

  // Importar compras y clientes (puntos o cashback): se carga al desplegarlo.
  let importarDe = null;
  $('#importar-detalle').addEventListener('toggle', () => {
    if (!$('#importar-detalle').open || !seleccionado || importarDe === seleccionado.id) return;
    importarDe = seleccionado.id;
    window.NT.importarAdmin.montar($('#importar-negocio'), { negocioId: seleccionado.id, token, programa: seleccionado.tipo_programa, alNoAutorizado: salir });
  });

  // Tarjetas NFC: se cargan al desplegarlas.
  let nfcDe = null;
  $('#nfc-detalle').addEventListener('toggle', () => {
    if (!$('#nfc-detalle').open || !seleccionado || nfcDe === seleccionado.id) return;
    nfcDe = seleccionado.id;
    window.NT.nfcAdmin.montar($('#nfc-negocio'), { negocioId: seleccionado.id, token, alNoAutorizado: salir });
  });

  // Promociones: también se cargan recién al desplegarlas.
  let promosDe = null;
  $('#promos-detalle').addEventListener('toggle', () => {
    if (!$('#promos-detalle').open || !seleccionado || promosDe === seleccionado.id) return;
    promosDe = seleccionado.id;
    window.NT.promosAdmin.montar($('#promos-negocio'), { negocioId: seleccionado.id, token, operador: true, alNoAutorizado: salir });
  });

  let analisisGeneral = null;
  $('#analisis-general').addEventListener('toggle', () => {
    if (!$('#analisis-general').open) return;
    if (analisisGeneral) return analisisGeneral.recargar();
    analisisGeneral = window.NT.analisis.montar($('#analisis-operador'), {
      tipo: 'operador',
      ruta: '/api/operador/analisis',
      token,
      alNoAutorizado: salir,
      alAbrirNegocio: (n) => abrirDetalle(negocios.find((x) => x.id === n.id) || n, { conAnalisis: true }),
    });
  });
  $('#cerrar-detalle').addEventListener('click', () => { seleccionado = null; $('#detalle').hidden = true; });

  function pintarDetalle() {
    const n = seleccionado;
    $('#detalle-titulo').textContent = n.nombre;
    const enlace = (ruta, texto) => el('a', { href: `${baseUrl}${ruta}`, target: '_blank', rel: 'noopener' }, texto);
    $('#detalle-links').replaceChildren(
      'Inscripción: ', enlace(`/${n.slug}/inscripcion`, `${baseUrl}/${n.slug}/inscripcion`), el('br'),
      'Staff: ', enlace(`/${n.slug}/staff`, `${baseUrl}/${n.slug}/staff`), el('br'),
      'Consulta de saldo: ', enlace(`/${n.slug}/consulta`, `${baseUrl}/${n.slug}/consulta`));
  }

  async function exportar(tipo) {
    try {
      await descargar(`/api/negocios/${encodeURIComponent(seleccionado.slug)}/clientes/export?tipo=${tipo}`, token);
    } catch (e) { toast(e.message, 'error'); }
  }
  $('#exportar-clientes').addEventListener('click', () => exportar('clientes'));
  $('#exportar-eventos').addEventListener('click', () => exportar('eventos'));

  let staffActual = []; // usuarios del negocio abierto (la ruta muestra los de cada puesto)
  async function cargarStaff() {
    pintarParadas();
    try {
      const r = await llamar(`/api/negocios/${seleccionado.id}/staff`);
      staffActual = r.staff;
      $('#tabla-staff').replaceChildren(...(r.staff.length ? r.staff.map(filaStaff)
        : [el('tr', {}, el('td', { colspan: 4, class: 'suave' }, 'Sin usuarios. Cree uno abajo.'))]));
      pintarParadas();
    } catch (e) { mensaje($('#error-staff'), e.message); }
  }

  // --- Ruta de emprendedores: los puestos del evento ---------------------------
  const esRutaAbierta = () => seleccionado?.tipo_programa === 'ruta';
  const paradasAbiertas = () => (Array.isArray(seleccionado?.ruta_paradas) ? seleccionado.ruta_paradas : []);
  const nombreParada = (id) => paradasAbiertas().find((p) => p.id === id)?.nombre || null;

  // Tras un cambio: el negocio que devolvió el servidor pasa a ser el abierto (y las listas se refrescan).
  function alCambiarRuta(negocio) {
    if (negocio) seleccionado = { ...seleccionado, ...negocio };
    cargarStaff();
    cargarNegocios();
  }

  function pintarParadas() {
    const conRuta = esRutaAbierta();
    $('#bloque-ruta').hidden = !conRuta;
    $('#s-campo-parada').hidden = !conRuta;
    if (!conRuta) return;
    const paradas = paradasAbiertas();
    const elegida = $('#s-parada').value;
    $('#s-parada').replaceChildren(el('option', { value: '' }, 'Ninguno: organizador (entrega el premio)'),
      ...paradas.map((p) => el('option', { value: p.id, selected: p.id === elegida }, p.nombre)));
    $('#tabla-paradas').replaceChildren(...(paradas.length ? paradas.map(filaParada)
      : [el('tr', {}, el('td', { colspan: 4, class: 'suave' }, 'Todavía no hay emprendimientos. Agréguelos abajo.'))]));
  }

  function filaParada(p) {
    const usuarios = staffActual.filter((s) => s.parada_id === p.id);
    const archivo = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/svg+xml', hidden: true });
    const logo = el('button', { class: 'boton chico secundario', type: 'button' }, p.logo_url ? 'Cambiar logo' : 'Subir logo');
    logo.addEventListener('click', () => archivo.click());
    archivo.addEventListener('change', async () => {
      if (!archivo.files[0]) return;
      try {
        alCambiarRuta(await subirArchivo(`/api/negocios/${seleccionado.id}/paradas/${p.id}/logo`, archivo.files[0]));
        toast('Logo guardado', 'exito');
      } catch (e) { toast(e.message, 'error'); }
    });
    const renombrar = el('button', { class: 'boton chico secundario', type: 'button' }, 'Cambiar nombre');
    renombrar.addEventListener('click', () => {
      const campo = el('input', { type: 'text', value: p.nombre, maxlength: 40 });
      const guardar = el('button', { class: 'boton chico', type: 'button' }, 'Guardar');
      guardar.addEventListener('click', async () => {
        try {
          const r = await llamar(`/api/negocios/${seleccionado.id}/paradas/${p.id}`, { metodo: 'PATCH', cuerpo: { nombre: campo.value } });
          alCambiarRuta(r.negocio);
          toast('Nombre guardado', 'exito');
        } catch (e) { toast(e.message, 'error'); }
      });
      renombrar.replaceWith(campo, guardar);
      campo.focus();
    });
    // Quitar en dos toques. El servidor no deja si alguien ya tiene su estampa.
    const quitar = el('button', { class: 'boton chico secundario', type: 'button' }, 'Quitar');
    let armado = false;
    quitar.addEventListener('click', async () => {
      if (!armado) {
        armado = true;
        quitar.textContent = 'Confirmar';
        setTimeout(() => { armado = false; quitar.textContent = 'Quitar'; }, 5000);
        return;
      }
      try {
        const r = await llamar(`/api/negocios/${seleccionado.id}/paradas/${p.id}`, { metodo: 'DELETE' });
        alCambiarRuta(r.negocio);
        toast('Emprendimiento quitado (sus usuarios quedaron desactivados)', 'exito');
      } catch (e) { toast(e.message, 'error'); }
    });
    return el('tr', {},
      el('td', {}, p.logo_url ? el('img', { src: p.logo_url, alt: '', class: 'miniatura' }) : el('span', { class: 'suave' }, 'Sin logo')),
      el('td', {}, el('strong', {}, p.nombre)),
      el('td', { class: 'codigo' }, usuarios.length ? usuarios.map((u) => u.usuario).join(', ') : el('span', { class: 'suave' }, 'Sin usuario')),
      el('td', {}, logo, archivo, renombrar, quitar));
  }

  // Agregar un emprendimiento: lo crea, sube su logo y, si se escribió, crea su usuario.
  $('#form-parada').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const form = evento.currentTarget;
    const boton = evento.submitter;
    mensaje($('#error-ruta'), '');
    const usuario = $('#p-usuario').value.trim();
    if (usuario && $('#p-password').value.length < 8) {
      mensaje($('#error-ruta'), 'La contraseña debe tener al menos 8 caracteres.');
      return;
    }
    if (boton) boton.disabled = true;
    try {
      const r = await llamar(`/api/negocios/${seleccionado.id}/paradas`, { metodo: 'POST', cuerpo: { nombre: $('#p-nombre').value } });
      let negocio = r.negocio;
      const problemas = [];
      let acceso = '';
      if ($('#p-logo').files[0]) {
        try {
          negocio = await subirArchivo(`/api/negocios/${seleccionado.id}/paradas/${r.parada.id}/logo`, $('#p-logo').files[0]);
        } catch (e) { problemas.push(`El logo no se pudo subir: ${e.message}`); }
      }
      if (usuario) {
        try {
          const u = await llamar(`/api/negocios/${seleccionado.id}/staff`, {
            metodo: 'POST', cuerpo: { usuario, password: $('#p-password').value, nombre: r.parada.nombre, parada_id: r.parada.id },
          });
          acceso = `Para entrar: ${baseUrl}/${seleccionado.slug}/staff · código del negocio "${seleccionado.slug}", usuario "${u.staff.usuario}".`;
        } catch (e) { problemas.push(`El usuario no se pudo crear: ${e.message}`); }
      }
      form.reset();
      alCambiarRuta(negocio);
      toast(`${r.parada.nombre} agregado a la ruta`, 'exito');
      const texto = [...problemas, acceso].filter(Boolean).join(' ');
      if (texto) mensaje($('#error-ruta'), texto, problemas.length ? 'aviso' : 'exito');
    } catch (e) {
      mensaje($('#error-ruta'), e.message);
    } finally {
      if (boton) boton.disabled = false;
    }
  });

  function filaStaff(s) {
    const reset = el('button', { class: 'boton chico secundario', type: 'button' }, 'Nueva contraseña');
    reset.addEventListener('click', () => {
      const campo = el('input', { type: 'text', placeholder: 'mín. 8 caracteres', autocomplete: 'off' });
      const guardar = el('button', { class: 'boton chico', type: 'button' }, 'Guardar');
      guardar.addEventListener('click', async () => {
        try {
          await llamar(`/api/staff/${s.id}`, { metodo: 'PATCH', cuerpo: { password: campo.value } });
          toast('Contraseña actualizada', 'exito');
          cargarStaff();
        } catch (e) { toast(e.message, 'error'); }
      });
      reset.replaceWith(campo, guardar);
      campo.focus();
    });
    const toggle = el('button', { class: 'boton chico secundario', type: 'button' }, s.activo ? 'Desactivar' : 'Activar');
    toggle.addEventListener('click', async () => {
      try {
        await llamar(`/api/staff/${s.id}`, { metodo: 'PATCH', cuerpo: { activo: !s.activo } });
        cargarStaff();
        cargarNegocios();
      } catch (e) { toast(e.message, 'error'); }
    });
    // El administrador (el dueño) además ve el análisis del negocio.
    const esAdmin = s.rol === 'administrador';
    const rol = el('button', { class: 'boton chico secundario', type: 'button' }, esAdmin ? 'Quitar administrador' : 'Hacer administrador');
    rol.addEventListener('click', async () => {
      try {
        await llamar(`/api/staff/${s.id}`, { metodo: 'PATCH', cuerpo: { rol: esAdmin ? 'staff' : 'administrador' } });
        toast(esAdmin ? 'Ya no es administrador' : 'Ahora es administrador: ve el análisis', 'exito');
        cargarStaff();
      } catch (e) { toast(e.message, 'error'); }
    });
    // Ruta: el puesto del usuario (o «Organizador» si no tiene), y se puede cambiar.
    let puesto = null;
    if (esRutaAbierta()) {
      const selector = el('select', { 'aria-label': `Emprendimiento de ${s.usuario}` },
        el('option', { value: '' }, 'Organizador'),
        ...paradasAbiertas().map((p) => el('option', { value: p.id, selected: p.id === s.parada_id }, p.nombre)));
      selector.addEventListener('change', async () => {
        try {
          await llamar(`/api/staff/${s.id}`, { metodo: 'PATCH', cuerpo: { parada_id: selector.value || null } });
          toast(selector.value ? `Ahora pone la estampa de ${nombreParada(selector.value)}` : 'Ahora es del organizador', 'exito');
        } catch (e) { toast(e.message, 'error'); }
        cargarStaff();
      });
      puesto = el('div', { style: 'margin-top:0.3rem' }, selector);
    }
    return el('tr', {},
      el('td', { class: 'codigo' }, s.usuario),
      el('td', {}, s.nombre || '—', puesto),
      el('td', {}, esAdmin ? el('span', { class: 'insignia si' }, 'Administrador') : 'Staff'),
      el('td', {}, el('span', { class: `insignia ${s.activo ? 'si' : 'no'}` }, s.activo ? 'Activo' : 'Inactivo')),
      el('td', {}, reset, toggle, rol));
  }

  $('#form-staff').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const form = evento.currentTarget;
    try {
      const r = await llamar(`/api/negocios/${seleccionado.id}/staff`, {
        metodo: 'POST',
        cuerpo: {
          usuario: $('#s-usuario').value, nombre: $('#s-nombre').value, password: $('#s-password').value,
          rol: $('#s-rol').value,
          ...(esRutaAbierta() ? { parada_id: $('#s-parada').value || null } : {}),
        },
      });
      toast('Usuario creado', 'exito');
      form.reset();
      // El usuario se guarda en minúsculas; se muestra tal cual debe escribirse.
      mensaje($('#error-staff'), `Para entrar: ${baseUrl}/${seleccionado.slug}/staff · `
        + `código del negocio "${seleccionado.slug}", usuario "${r.staff.usuario}".`, 'exito');
      cargarStaff();
      cargarNegocios();
    } catch (e) { mensaje($('#error-staff'), e.message); }
  });

  $('#form-buscar').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    try {
      const r = await llamar(`/api/operador/clientes?negocio_id=${seleccionado.id}&q=${encodeURIComponent($('#buscar').value)}`);
      $('#tabla-clientes').replaceChildren(...(r.clientes.length ? r.clientes.map(filaCliente)
        : [el('tr', {}, el('td', { colspan: 6, class: 'suave' }, 'Sin resultados.'))]));
    } catch (e) { toast(e.message, 'error'); }
  });

  function filaCliente(c) {
    const fila = el('tr', {},
      el('td', {}, [c.nombre, c.primer_apellido, c.segundo_apellido].filter(Boolean).join(' '), el('br'),
        el('span', { class: 'suave codigo' }, c.codigo_qr)),
      el('td', {}, c.telefono),
      el('td', {}, c.correo),
      el('td', {}, `${c.sellos_actuales} (${c.premios_canjeados} canjes)`),
      el('td', { class: 'suave' }, fecha(c.acepto_terminos_en)),
      el('td', {}, botonConfirmar('Eliminar', 'Confirmar eliminación', async () => {
        try {
          await llamar(`/api/clientes/${c.id}`, { metodo: 'DELETE' });
          fila.remove();
          toast('Datos del cliente eliminados', 'exito');
          cargarNegocios();
        } catch (e) { toast(e.message, 'error'); }
      })));
    return fila;
  }

  // --- Inicio --------------------------------------------------------------
  async function abrirPanel() {
    $('#vista-login').hidden = true;
    $('#vista-panel').hidden = false;
    try {
      await Promise.all([cargarEstado(), cargarNegocios(), cargarFestivos()]);
    } catch (e) {
      mensaje($('#error'), e.message);
    }
  }

  if (token) abrirPanel();
  else $('#vista-login').hidden = false;
})();
