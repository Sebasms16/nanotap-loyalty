// Importar compras y clientes (puntos o cashback) para el administrador del negocio.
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
      $('#titulo').textContent = `Importar · ${r.negocio.nombre}`;
      document.title = `Importar · ${r.negocio.nombre}`;
      window.NT.importarAdmin.montar($('#importar'), {
        negocioId: r.negocio.id, token, programa: r.negocio.tipo_programa, alNoAutorizado: salir,
      });
    })
    .catch((e) => {
      if (e.status === 401) return salir();
      mensaje($('#error'), e.message);
    });
})();
