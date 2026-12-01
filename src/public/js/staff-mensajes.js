// Mensajes a los clientes (notificaciones masivas), para el administrador del negocio.
(function () {
  const { $, api, el, mensaje, toast, aplicarMarca, almacen } = window.NT;
  const token = almacen.leer('nt_staff_token');
  if (!token) return location.replace('/staff/login');

  let estado = null; // lo último que respondió el servidor
  let confirmando = false;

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
      if (e.status === 403 && /administrador/i.test(e.message)) location.replace('/staff/panel');
      throw e;
    }
  }

  const nombreMes = () => new Date().toLocaleDateString('es-CR', { month: 'long' });
  const fechaHora = (iso) => new Date(iso).toLocaleString('es-CR', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  // AAAA-MM-DDTHH:MM en la hora local, para el input datetime-local.
  const paraInput = (fecha) => {
    const d = new Date(fecha.getTime() - fecha.getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  };

  function pintar() {
    $('#no-activas').hidden = estado.activas;
    $('#form-mensaje').hidden = !estado.activas;
    $('#historial').hidden = !estado.activas || !estado.lista.length;
    if (!estado.activas) return;
    // por_mes null = sin límite (ni al mes ni por día).
    $('#limite-dia').hidden = estado.por_mes === null;
    const quedan = estado.por_mes === null ? Infinity : Math.max(0, estado.por_mes - estado.usadas_mes);
    $('#cupo').textContent = estado.por_mes === null
      ? `Su negocio no tiene límite de mensajes. Lleva ${estado.usadas_mes} en ${nombreMes()}.`
      : quedan
      ? `Le ${quedan === 1 ? 'queda 1 mensaje' : `quedan ${quedan} mensajes`} de ${estado.por_mes} en ${nombreMes()}.`
      : `Ya usó los ${estado.por_mes} mensajes de ${nombreMes()}. Puede programar uno para el mes siguiente.`;
    $('#tarjetas').textContent = estado.tarjetas.toLocaleString('es-CR');
    $('#noti-nombre').textContent = estado.negocio.nombre;
    if (estado.negocio.logo_url) $('#noti-logo').src = estado.negocio.logo_url;
    $('#noti-logo').hidden = !estado.negocio.logo_url;
    $('#lista').replaceChildren(...estado.lista.map(filaMensaje));
    vistaPrevia();
  }

  const ESTADOS = {
    programada: ['aviso', 'Programado'], enviando: ['aviso', 'Enviando…'], enviada: ['si', 'Enviado'],
    cancelada: ['', 'Cancelado'], fallida: ['no', 'No se pudo enviar'],
  };
  function filaMensaje(m) {
    const [color, texto] = ESTADOS[m.estado] || ['', m.estado];
    const cuando = m.estado === 'enviada' && m.enviada_en ? m.enviada_en : m.programada_para;
    let accion = null;
    if (m.estado === 'programada') {
      let armado = false;
      accion = el('button', { class: 'boton chico secundario', type: 'button' }, 'Cancelar');
      accion.addEventListener('click', async () => {
        if (!armado) {
          armado = true;
          accion.textContent = 'Confirmar: cancelar';
          accion.className = 'boton chico peligro';
          setTimeout(() => { armado = false; accion.textContent = 'Cancelar'; accion.className = 'boton chico secundario'; }, 4000);
          return;
        }
        accion.disabled = true;
        try {
          estado = { ...estado, ...(await llamar(`/api/staff/notificaciones/${m.id}`, { metodo: 'DELETE' })) };
          toast('Mensaje cancelado: ese cupo vuelve a estar disponible', 'exito');
          pintar();
        } catch (e) {
          toast(e.message, 'error');
          accion.disabled = false;
        }
      });
    }
    return el('div', { class: 'fila-mensaje' },
      el('div', {},
        el('div', { class: 'suave' }, `${fechaHora(cuando)} `, el('span', { class: `insignia ${color}` }, texto)),
        el('p', {}, m.titulo ? el('strong', {}, `${m.titulo}${/[!?.:…]$/.test(m.titulo) ? ' ' : ': '}`) : null, m.mensaje),
        m.estado === 'enviada' && m.destinatarios != null
          ? el('small', { class: 'suave' }, `Enviado a ${m.destinatarios.toLocaleString('es-CR')} ${m.destinatarios === 1 ? 'tarjeta' : 'tarjetas'}`) : null),
      accion);
  }

  const programar = () => document.querySelector('input[name="cuando"]:checked').value === 'programar';

  function vistaPrevia() {
    const titulo = $('#titulo-msg').value.trim();
    const texto = $('#texto-msg').value.trim() || 'Escriba su mensaje…';
    // Igual que en la tarjeta: si el título termina en signo (¡Promo!), sin los dos puntos.
    const separador = /[!?.:…]$/.test(titulo) ? ' ' : ': ';
    $('#noti-texto').replaceChildren(titulo ? el('strong', {}, `${titulo}${separador}`) : '', texto);
    $('#cuenta-titulo').textContent = `${$('#titulo-msg').value.length} / 40`;
    $('#cuenta-texto').textContent = `${$('#texto-msg').value.length} / 150`;
    $('#hora').hidden = !programar();
    $('#noti-cuando').textContent = programar() && $('#hora').value ? fechaHora(new Date($('#hora').value).toISOString()) : 'ahora';
    reiniciarConfirmacion();
  }

  function reiniciarConfirmacion() {
    confirmando = false;
    $('#enviar').textContent = programar() ? 'Programar mensaje' : 'Enviar ahora';
    $('#enviar').classList.remove('exito');
  }

  for (const id of ['#titulo-msg', '#texto-msg', '#hora']) $(id).addEventListener('input', vistaPrevia);
  document.querySelectorAll('input[name="cuando"]').forEach((r) => r.addEventListener('change', () => {
    if (programar() && !$('#hora').value) {
      // Por defecto, mañana a las 9 a. m.
      const manana = new Date();
      manana.setDate(manana.getDate() + 1);
      manana.setHours(9, 0, 0, 0);
      $('#hora').value = paraInput(manana);
    }
    $('#hora').min = paraInput(new Date(Date.now() + 5 * 60000));
    vistaPrevia();
  }));

  $('#form-mensaje').addEventListener('submit', async (evento) => {
    evento.preventDefault();
    mensaje($('#error-form'), '');
    if (!$('#texto-msg').value.trim()) return mensaje($('#error-form'), 'Escriba el mensaje.');
    if (programar() && !$('#hora').value) return mensaje($('#error-form'), 'Elija la fecha y la hora del envío.');
    // Dos pasos: el primer toque pide confirmar (llega al teléfono de todos sus clientes).
    if (!confirmando) {
      confirmando = true;
      $('#enviar').textContent = programar()
        ? `Confirmar: programar para el ${fechaHora(new Date($('#hora').value).toISOString())}`
        : `Confirmar: enviar a ${estado.tarjetas.toLocaleString('es-CR')} tarjetas`;
      $('#enviar').classList.add('exito');
      setTimeout(() => { if (confirmando) reiniciarConfirmacion(); }, 6000);
      return;
    }
    $('#enviar').disabled = true;
    try {
      const r = await llamar('/api/staff/notificaciones', {
        metodo: 'POST',
        cuerpo: {
          titulo: $('#titulo-msg').value,
          mensaje: $('#texto-msg').value,
          programada_para: programar() ? new Date($('#hora').value).toISOString() : null,
        },
      });
      estado = { ...estado, ...r };
      toast(programar() ? 'Mensaje programado ✓' : 'Enviando… llega a sus clientes en unos minutos ✓', 'exito');
      $('#titulo-msg').value = '';
      $('#texto-msg').value = '';
      pintar();
      if (!programar()) setTimeout(cargar, 15000); // para ver "Enviado" y a cuántas tarjetas llegó
    } catch (e) {
      mensaje($('#error-form'), e.message);
    } finally {
      $('#enviar').disabled = false;
      reiniciarConfirmacion();
    }
  });

  async function cargar() {
    try {
      estado = await llamar('/api/staff/notificaciones');
      pintar();
    } catch (e) {
      mensaje($('#error'), e.message);
    }
  }

  api('/api/staff/yo', { token })
    .then((r) => {
      if (r.staff.rol !== 'administrador') return location.replace('/staff/panel');
      aplicarMarca(r.negocio);
      $('#titulo').textContent = `Mensajes · ${r.negocio.nombre}`;
      document.title = `Mensajes · ${r.negocio.nombre}`;
      return cargar();
    })
    .catch((e) => {
      if (e.status === 401) return salir();
      mensaje($('#error'), e.message);
    });
})();
