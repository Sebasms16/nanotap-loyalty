// Promociones del negocio para su administrador. Otro staff vuelve al escáner.
(function () {
  const { $, api, mensaje, aplicarMarca, almacen } = window.NT;
  const token = almacen.leer('nt_staff_token');
  if (!token) return location.replace('/staff/login');

  function salir() {
    almacen.borrar('nt_staff_token');
    location.replace('/staff/login');
  }
  $('#salir').addEventListener('click', salir);

  api('/api/staff/yo', { token })
    .then((r) => {
      if (r.staff.rol !== 'administrador') return location.replace('/staff/panel');
      aplicarMarca(r.negocio);
      $('#titulo').textContent = `Promociones · ${r.negocio.nombre}`;
      document.title = `Promociones · ${r.negocio.nombre}`;
      if (!r.negocio.promos_activas) {
        $('#no-activas').hidden = false;
        return;
      }
      window.NT.promosAdmin.montar($('#promos'), { negocioId: r.negocio.id, token, alNoAutorizado: salir });
    })
    .catch((e) => {
      if (e.status === 401) return salir();
      mensaje($('#error'), e.message);
    });
})();
