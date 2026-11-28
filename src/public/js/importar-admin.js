// Importar compras y clientes desde un archivo CSV (administrador del negocio y operador).
//   NT.importarAdmin.montar(contenedor, { negocioId, token, programa, alNoAutorizado })
// Paso 1: elegir el archivo y revisarlo (no cambia nada). Paso 2: aplicar. Debajo, la bitácora.
(function () {
  const { el, toast, mensaje, descargar } = window.NT;
  const numero = new Intl.NumberFormat('es-CR');
  const colones = (n) => `₡${numero.format(n)}`;
  const fecha = (iso) => new Intl.DateTimeFormat('es-CR', { timeZone: 'America/Costa_Rica', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso));

  function montar(contenedor, { negocioId, token, programa = 'puntos', alNoAutorizado = () => {} }) {
    const raiz = `/api/puntos/${negocioId}`;
    const unidad = programa === 'cashback' ? 'de saldo' : 'puntos';
    const ganado = (n) => (programa === 'cashback' ? colones(n) : `${numero.format(n)} puntos`);

    async function enviar(tipo, archivo, probar) {
      const consulta = new URLSearchParams({ archivo: archivo.name });
      if (probar) consulta.set('probar', '1');
      let r;
      try {
        r = await fetch(`${raiz}/importar/${tipo}?${consulta}`, {
          method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/csv' }, body: archivo,
        });
      } catch {
        throw new Error('No hay conexión. Revise su internet e intente de nuevo.');
      }
      const datos = await r.json().catch(() => ({}));
      if (r.status === 401) alNoAutorizado();
      if (!r.ok) throw new Error(datos.error || 'No se pudo leer el archivo.');
      return datos;
    }

    const listaErrores = (errores, total) => (errores.length ? el('details', { class: 'imp-errores', open: errores.length <= 10 },
      el('summary', {}, `${numero.format(total)} ${total === 1 ? 'fila con error' : 'filas con error'} (no se aplican)`),
      el('ul', {}, ...errores.map((e) => el('li', {}, el('b', {}, `Fila ${e.fila}: `), e.error))),
      total > errores.length ? el('p', { class: 'suave' }, `Se muestran las primeras ${errores.length}.`) : null) : null);

    function tabla(encabezados, filas) {
      return el('div', { class: 'tabla-scroll' }, el('table', {},
        el('thead', {}, el('tr', {}, ...encabezados.map((t) => el('th', {}, t)))),
        el('tbody', {}, ...filas.map((f) => el('tr', {}, ...f.map((c) => el('td', {}, c ?? '—')))))));
    }

    // Una sección (compras o clientes): archivo → revisar → aplicar.
    function seccion(tipo) {
      const esCompras = tipo === 'compras';
      const archivo = el('input', { type: 'file', accept: '.csv,text/csv,text/plain' });
      const revisar = el('button', { class: 'boton', type: 'button', disabled: true }, 'Revisar archivo');
      const resultado = el('div', {});
      const err = el('div', { class: 'mensaje error', hidden: true });
      archivo.addEventListener('change', () => {
        revisar.disabled = !archivo.files[0];
        resultado.replaceChildren();
        mensaje(err, '');
      });

      revisar.addEventListener('click', async () => {
        const f = archivo.files[0];
        if (!f) return;
        revisar.disabled = true;
        mensaje(err, '');
        resultado.replaceChildren(el('p', { class: 'suave' }, 'Revisando…'));
        try {
          const r = await enviar(tipo, f, true);
          const aplicar = el('button', { class: 'boton exito', type: 'button', disabled: !r.validas },
            esCompras ? `Aplicar ${numero.format(r.validas)} compras` : `Importar ${numero.format(r.validas)} clientes`);
          aplicar.addEventListener('click', async () => {
            aplicar.disabled = true;
            aplicar.textContent = 'Aplicando…';
            try {
              const a = await enviar(tipo, f, false);
              resultado.replaceChildren(el('div', { class: 'mensaje exito' }, esCompras
                ? `Listo: ${numero.format(a.aplicadas)} compras aplicadas (${ganado(a.puntos)}).`
                : `Listo: ${numero.format(a.creados)} clientes nuevos y ${numero.format(a.actualizados)} que ya existían (se completaron sus datos).`),
              listaErrores(a.errores, a.con_error));
              archivo.value = '';
              toast(esCompras ? 'Compras aplicadas' : 'Clientes importados', 'exito');
              cargarBitacora();
            } catch (e) {
              mensaje(err, e.message);
              aplicar.disabled = false;
              aplicar.textContent = 'Intentar de nuevo';
            }
          });
          const resumen = esCompras
            ? `${numero.format(r.filas)} filas: ${numero.format(r.validas)} listas para aplicar por ${colones(r.monto_total)} (${ganado(r.puntos_total)}).`
            : `${numero.format(r.filas)} filas: ${numero.format(r.validas)} listas para importar.`;
          resultado.replaceChildren(
            el('div', { class: `mensaje ${r.con_error ? 'aviso' : 'exito'}` }, resumen),
            listaErrores(r.errores, r.con_error),
            r.muestra.length ? el('p', { class: 'suave', style: 'margin:0.75rem 0 0.3rem' }, `Primeras ${r.muestra.length} filas:`) : null,
            r.muestra.length ? (esCompras
              ? tabla(['Fila', 'Cliente', 'Factura', 'Monto', unidad === 'puntos' ? 'Puntos' : 'Saldo'],
                r.muestra.map((m) => [String(m.fila), m.cliente, m.factura, colones(m.monto), programa === 'cashback' ? colones(m.puntos) : numero.format(m.puntos)]))
              : tabla(['Fila', 'Negocio', 'Nombre', 'Teléfono', 'Cédula'],
                r.muestra.map((m) => [String(m.fila), m.nombre_comercial, m.nombre, m.telefono, m.identificacion]))) : null,
            el('div', { class: 'fila', style: 'margin-top:0.75rem' }, aplicar,
              el('span', { class: 'suave', style: 'align-self:center' }, 'Nada cambia hasta que toque este botón.')));
        } catch (e) {
          resultado.replaceChildren();
          mensaje(err, e.message);
        } finally {
          revisar.disabled = !archivo.files[0];
        }
      });

      const plantilla = el('button', {
        class: 'boton chico secundario', type: 'button',
        onclick: () => descargar(`${raiz}/plantilla/${tipo}`, token).catch((e) => toast(e.message, 'error')),
      }, 'Descargar plantilla');
      return el('div', { class: 'tarjeta' },
        el('h3', {}, esCompras ? 'Cargar compras' : 'Importar clientes'),
        el('p', { class: 'suave' }, esCompras
          ? 'Exporte de su sistema de facturación las compras con: número de factura, monto y el cliente (su código de tarjeta, cédula o teléfono). Cada factura suma una sola vez: si sube el mismo archivo dos veces, no se duplica.'
          : 'Su lista de clientes con: teléfono y nombre (o nombre del negocio); opcional cédula, correo y apellidos. Si el teléfono ya existe, no se duplica: se completan los datos que le faltaban. Cada cliente saca su tarjeta llenando el formulario con su teléfono.'),
        el('div', { class: 'fila', style: 'align-items:center' }, archivo, revisar, plantilla),
        el('p', { class: 'ayuda' }, 'En Excel: Archivo → Guardar como → «CSV (delimitado por comas)». Hasta 3 000 filas por archivo.'),
        err, resultado);
    }

    const bitacora = el('div', { class: 'tarjeta' }, el('h3', {}, 'Archivos importados'), el('p', { class: 'suave' }, 'Cargando…'));
    async function cargarBitacora() {
      let r;
      try {
        const resp = await fetch(`${raiz}/importaciones`, { headers: { Authorization: `Bearer ${token}` } });
        r = await resp.json();
        if (resp.status === 401) alNoAutorizado();
        if (!resp.ok) throw new Error(r.error || 'No se pudo cargar la lista.');
      } catch (e) {
        return bitacora.replaceChildren(el('h3', {}, 'Archivos importados'), el('div', { class: 'mensaje error' }, e.message));
      }
      bitacora.replaceChildren(el('h3', {}, 'Archivos importados'), r.importaciones.length
        ? tabla(['Fecha', 'Tipo', 'Archivo', 'Filas', 'Aplicadas', 'Con error', 'Por'],
          r.importaciones.map((i) => [fecha(i.creado_en), i.tipo === 'compras' ? `Compras (${ganado(Number(i.puntos))})` : 'Clientes',
            i.archivo, numero.format(i.filas), numero.format(i.aplicadas), i.con_error ? numero.format(i.con_error) : '—', i.hecho_por]))
        : el('p', { class: 'suave' }, 'Todavía no se ha importado ningún archivo.'));
    }

    contenedor.replaceChildren(
      ...(['puntos', 'cashback'].includes(programa) ? [seccion('compras')] : []),
      seccion('clientes'), bitacora);
    cargarBitacora();
  }

  window.NT.importarAdmin = { montar };
})();
