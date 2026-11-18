// Temporadas festivas: el operador elige una festividad para un negocio (con fechas) y,
// mientras dura, la tarjeta se viste para la ocasión. Cada festividad trae lista su
// estampa, su fondo para la franja y unos colores sugeridos; el negocio puede subir los
// suyos (logo, estampa o fondo) para cada festividad, y esos tienen prioridad.
//
// aplicar(negocio) devuelve el negocio con la festividad encima (si está vigente hoy, en
// Costa Rica). Se usa donde se dibujan las tarjetas (Apple, Google, imágenes, vista previa),
// así nada más cambia: al terminar las fechas, la tarjeta vuelve sola a la normal
// (walletSync.revisarFestivos refresca las tarjetas al empezar y al terminar).
//
// Las imágenes propias de la festividad se piden con URLs "festivo:<clave>:sello|fondo",
// que marca.cargarImagen resuelve aquí (no hay archivo: se dibujan en SVG).
const sharp = require('sharp');

const MARCA = Symbol('festivo'); // negocio ya procesado (aplicar es idempotente)

// Fechas sugeridas (mes-día). Si el fin es antes que el inicio, termina el año siguiente.
const FESTIVOS = {
  navidad: {
    nombre: 'Navidad y Año Nuevo', inicio: '12-01', fin: '01-06',
    colores: { tarjeta: '#7a1424', texto: '#fff4e0', fondo: '#0f3b28' },
  },
  san_valentin: {
    nombre: 'Día del Amor y la Amistad', inicio: '02-01', fin: '02-15',
    colores: { tarjeta: '#a4133c', texto: '#fff0f3', fondo: '#ff8fab' },
  },
  madres: {
    nombre: 'Día de la Madre', inicio: '08-01', fin: '08-16',
    colores: { tarjeta: '#9d174d', texto: '#fff1f2', fondo: '#fbcfe8' },
  },
  independencia: {
    nombre: 'Independencia (15 de setiembre)', inicio: '09-01', fin: '09-16',
    colores: { tarjeta: '#002b7f', texto: '#ffffff', fondo: '#0b2a6b' },
  },
  halloween: {
    nombre: 'Halloween', inicio: '10-15', fin: '11-01',
    colores: { tarjeta: '#1b0f2e', texto: '#ff9a2e', fondo: '#2a1747' },
  },
};
const CLAVES = Object.keys(FESTIVOS);
const TIPOS_PROPIOS = ['logo', 'sello', 'fondo']; // lo que el negocio puede subir para cada festividad

// Hoy en Costa Rica, como AAAA-MM-DD (las fechas de la festividad son días, sin hora).
const hoyCR = (ahora = new Date()) => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Costa_Rica', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(ahora);

// La festividad del negocio está vigente hoy: elegida y dentro de sus fechas (sin fecha =
// sin límite por ese lado).
function vigente(negocio, ahora = new Date()) {
  if (!FESTIVOS[negocio?.festivo]) return false;
  const hoy = hoyCR(ahora);
  if (negocio.festivo_inicio && hoy < negocio.festivo_inicio) return false;
  if (negocio.festivo_fin && hoy > negocio.festivo_fin) return false;
  return true;
}
const claveVigente = (negocio, ahora = new Date()) => (vigente(negocio, ahora) ? negocio.festivo : null);

// Las fechas sugeridas de la próxima (o actual) temporada de esa festividad.
function sugerencia(clave, ahora = new Date()) {
  const f = FESTIVOS[clave];
  if (!f) return null;
  const hoy = hoyCR(ahora);
  const anio = Number(hoy.slice(0, 4));
  for (const a of [anio - 1, anio, anio + 1]) {
    const inicio = `${a}-${f.inicio}`;
    const fin = `${f.fin < f.inicio ? a + 1 : a}-${f.fin}`;
    if (fin >= hoy) return { inicio, fin };
  }
  return null;
}

// El negocio con la festividad vigente encima. `forzar`: una festividad aunque no esté
// vigente (la vista previa del panel). Lo propio del negocio (festivos_marca[clave]) gana.
function aplicar(negocio, ahora = new Date(), { forzar = null } = {}) {
  if (!negocio || negocio[MARCA] !== undefined) return negocio;
  const clave = FESTIVOS[forzar] ? forzar : claveVigente(negocio, ahora);
  if (!clave) return { ...negocio, [MARCA]: null };
  const propio = (negocio.festivos_marca && negocio.festivos_marca[clave]) || {};
  const { colores } = FESTIVOS[clave];
  return {
    ...negocio,
    [MARCA]: clave,
    logo_url: propio.logo_url || negocio.logo_url,
    sello_url: propio.sello_url || `festivo:${clave}:sello`,
    estampas_urls: [], // todas las estampas con la de la festividad
    estampa_final_url: null,
    fondo_estampas_url: propio.fondo_url || `festivo:${clave}:fondo`,
    fondo_estampas_efecto: 'nitida',
    ...(negocio.festivo_colores
      ? { color_primario: colores.tarjeta, color_secundario: colores.texto, color_fondo_sellos: colores.fondo } : {}),
  };
}
const festivoAplicado = (negocio) => negocio?.[MARCA] ?? null;

// ---------------------------------------------------------------------------
// Dibujos (SVG originales). Estampa: 100 × 100, fondo transparente, llenando el cuadro.
// Fondo: 1500 × 500, un patrón suave para que las estampas se lean encima.
// ---------------------------------------------------------------------------
function azar(semilla) {
  let s = semilla;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
const copo = (x, y, r, o) => `<g transform="translate(${x} ${y})" stroke="#fff" stroke-opacity="${o}" stroke-width="${Math.max(1.5, r / 7)}" stroke-linecap="round">`
  + [0, 60, 120].map((a) => `<path d="M${-r} 0H${r}" transform="rotate(${a})"/>`).join('')
  + [0, 60, 120, 180, 240, 300].map((a) => `<path d="M${r * 0.55} 0l${r * 0.25} ${-r * 0.22}M${r * 0.55} 0l${r * 0.25} ${r * 0.22}" transform="rotate(${a})"/>`).join('')
  + '</g>';
const corazon = (x, y, t, color, o, giro = 0) => `<path transform="translate(${x} ${y}) rotate(${giro}) scale(${t / 100})" d="M0 38C-30 16-42 0-42-17a20 20 0 0 1 42-9 20 20 0 0 1 42 9c0 17-12 33-42 55z" fill="${color}" fill-opacity="${o}"/>`;
const florecita = (x, y, t, o) => `<g transform="translate(${x} ${y}) scale(${t / 100})" fill="#fff" fill-opacity="${o}">`
  + [0, 72, 144, 216, 288].map((a) => `<ellipse cx="0" cy="-24" rx="13" ry="20" transform="rotate(${a})"/>`).join('')
  + `<circle r="11" fill="#fcd34d" fill-opacity="${Math.min(1, o + 0.3)}"/></g>`;
const murcielago = (x, y, t, o) => `<path transform="translate(${x} ${y}) scale(${t / 100})" fill="#0b0614" fill-opacity="${o}" d="M0 0c-8-10-20-14-34-12 6 4 8 10 6 16-8-6-18-6-26 0 10 2 18 8 22 18 8-8 20-12 32-12 0-6 0-8 0-10zm0 0c8-10 20-14 34-12-6 4-8 10-6 16 8-6 18-6 26 0-10 2-18 8-22 18-8-8-20-12-32-12 0-6 0-8 0-10z"/>`;

function patron(semilla, cantidad, dibujar) {
  const r = azar(semilla);
  return Array.from({ length: cantidad }, () => dibujar(r() * 1500, r() * 500, r)).join('');
}

const ESTAMPAS = {
  navidad: `<defs><radialGradient id="g" cx="36%" cy="34%" r="72%"><stop offset="0" stop-color="#ff7a7a"/><stop offset=".55" stop-color="#d42a35"/><stop offset="1" stop-color="#8c1420"/></radialGradient>
    <linearGradient id="o" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#fff0b8"/><stop offset="1" stop-color="#c99a2e"/></linearGradient>
    <clipPath id="c"><circle cx="50" cy="60" r="37"/></clipPath></defs>
    <circle cx="50" cy="9" r="5.5" fill="none" stroke="#c99a2e" stroke-width="3"/>
    <rect x="39" y="13" width="22" height="12" rx="3" fill="url(#o)"/>
    <circle cx="50" cy="60" r="37" fill="url(#g)"/>
    <g clip-path="url(#c)"><path d="M8 62q21 10 42 0t42 0" fill="none" stroke="#ffe9a8" stroke-width="6"/>
      <path d="M8 74q21 10 42 0t42 0" fill="none" stroke="#fff" stroke-opacity=".5" stroke-width="2.5"/></g>
    ${copo(50, 44, 9, 0.9)}
    <ellipse cx="36" cy="42" rx="9" ry="6" fill="#fff" opacity=".35" transform="rotate(-30 36 42)"/>`,
  halloween: `<path d="M50 28c-3-9 0-17 7-21" stroke="#3f7d2c" stroke-width="7" stroke-linecap="round" fill="none"/>
    <ellipse cx="30" cy="62" rx="24" ry="31" fill="#d9661a"/><ellipse cx="70" cy="62" rx="24" ry="31" fill="#d9661a"/>
    <ellipse cx="50" cy="62" rx="24" ry="33" fill="#f58b2a"/>
    <path d="M30 52l9-11 9 11zM52 52l9-11 9 11z" fill="#3b1d06"/>
    <path d="M26 70q24 20 48 0l-6 2-4 6-6-5-6 6-6-6-6 5-4-6z" fill="#3b1d06"/>
    <ellipse cx="38" cy="42" rx="6" ry="10" fill="#fff" opacity=".25" transform="rotate(20 38 42)"/>`,
  san_valentin: `<defs><linearGradient id="g" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="#ff7aa2"/><stop offset="1" stop-color="#c9184a"/></linearGradient></defs>
    <path d="M50 90C18 67 6 51 6 33a21 21 0 0 1 44-9 21 21 0 0 1 44 9c0 18-12 34-44 57z" fill="url(#g)"/>
    <path d="M22 26c6-6 14-6 18 0" stroke="#fff" stroke-width="5" stroke-linecap="round" fill="none" opacity=".55"/>
    <path d="M78 66l3 6 6 3-6 3-3 6-3-6-6-3 6-3z" fill="#fff" opacity=".9"/>`,
  independencia: `<defs><clipPath id="c"><rect x="17" y="22" width="66" height="60" rx="24"/></clipPath>
    <radialGradient id="l" cx="50%" cy="55%" r="50%"><stop offset="0" stop-color="#ffe08a" stop-opacity=".75"/><stop offset="1" stop-color="#ffe08a" stop-opacity="0"/></radialGradient></defs>
    <path d="M50 3v10M41 13h18" stroke="#333" stroke-width="3" stroke-linecap="round"/>
    <rect x="29" y="14" width="42" height="9" rx="3" fill="#2b2b2b"/>
    <g clip-path="url(#c)"><rect x="17" y="22" width="66" height="10" fill="#002b7f"/><rect x="17" y="32" width="66" height="10" fill="#fff"/>
      <rect x="17" y="42" width="66" height="20" fill="#ce1126"/><rect x="17" y="62" width="66" height="10" fill="#fff"/><rect x="17" y="72" width="66" height="10" fill="#002b7f"/>
      <rect x="17" y="22" width="66" height="60" fill="url(#l)"/>
      <path d="M33 22v60M50 22v60M67 22v60" stroke="#000" stroke-opacity=".12" stroke-width="2"/></g>
    <rect x="17" y="22" width="66" height="60" rx="24" fill="none" stroke="#1f1f1f" stroke-opacity=".35" stroke-width="2"/>
    <rect x="32" y="81" width="36" height="8" rx="3" fill="#2b2b2b"/>
    <path d="M50 89v8" stroke="#ce1126" stroke-width="3" stroke-linecap="round"/>`,
  madres: `<path d="M50 58v40" stroke="#3f8f4f" stroke-width="5" stroke-linecap="round"/>
    <ellipse cx="38" cy="82" rx="12" ry="6" fill="#4caf63" transform="rotate(-30 38 82)"/>
    <ellipse cx="62" cy="78" rx="12" ry="6" fill="#4caf63" transform="rotate(30 62 78)"/>
    ${[0, 72, 144, 216, 288].map((a) => `<ellipse cx="50" cy="20" rx="14" ry="19" fill="#f472b6" transform="rotate(${a} 50 40)"/>`).join('')}
    ${[36, 108, 180, 252, 324].map((a) => `<ellipse cx="50" cy="26" rx="8" ry="12" fill="#fbcfe8" transform="rotate(${a} 50 40)"/>`).join('')}
    <circle cx="50" cy="40" r="11" fill="#fcd34d"/><circle cx="46" cy="37" r="2" fill="#f59e0b"/><circle cx="54" cy="42" r="2" fill="#f59e0b"/>`,
};

const FONDOS = {
  navidad: () => `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#145a3a"/><stop offset="1" stop-color="#0a2a1c"/></linearGradient></defs>
    <rect width="1500" height="500" fill="url(#g)"/>
    ${patron(7, 46, (x, y, r) => copo(x, y, 8 + r() * 18, 0.12 + r() * 0.22))}
    ${patron(11, 90, (x, y, r) => `<circle cx="${x}" cy="${y}" r="${1.5 + r() * 2.5}" fill="#fff" fill-opacity="${0.15 + r() * 0.3}"/>`)}
    <path d="M0 18q75 40 150 0t150 0 150 0 150 0 150 0 150 0 150 0 150 0 150 0 150 0" fill="none" stroke="#c99a2e" stroke-opacity=".55" stroke-width="5"/>
    ${patron(3, 10, (x) => `<circle cx="${Math.round(x / 150) * 150 + 75}" cy="38" r="9" fill="#d42a35" fill-opacity=".8"/>`)}`,
  halloween: () => `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2d1650"/><stop offset="1" stop-color="#120a22"/></linearGradient>
    <radialGradient id="h" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="#fde68a" stop-opacity=".35"/><stop offset="1" stop-color="#fde68a" stop-opacity="0"/></radialGradient></defs>
    <rect width="1500" height="500" fill="url(#g)"/>
    ${patron(5, 70, (x, y, r) => `<circle cx="${x}" cy="${y}" r="${1 + r() * 2}" fill="#fff" fill-opacity="${0.2 + r() * 0.4}"/>`)}
    <circle cx="1330" cy="110" r="150" fill="url(#h)"/><circle cx="1330" cy="110" r="64" fill="#fde68a" fill-opacity=".9"/>
    <circle cx="1310" cy="95" r="10" fill="#e9c75a" fill-opacity=".7"/><circle cx="1348" cy="128" r="7" fill="#e9c75a" fill-opacity=".7"/>
    ${murcielago(1150, 100, 150, 0.85)}${murcielago(240, 80, 120, 0.65)}${murcielago(640, 130, 90, 0.55)}${murcielago(960, 60, 100, 0.6)}
    <path d="M0 500V430q60-30 120 0t120-10 140 20 130-25 150 15 140-20 160 25 150-10 140 15 150-20 100 10V500z" fill="#0b0614" fill-opacity=".85"/>`,
  san_valentin: () => `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffb3c6"/><stop offset="1" stop-color="#ff7aa2"/></linearGradient></defs>
    <rect width="1500" height="500" fill="url(#g)"/>
    ${patron(9, 36, (x, y, r) => corazon(x, y, 30 + r() * 50, r() > 0.5 ? '#fff' : '#ff4d7d', 0.18 + r() * 0.25, -25 + r() * 50))}`,
  independencia: () => `<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#103a8a"/><stop offset="1" stop-color="#06173d"/></linearGradient></defs>
    <rect width="1500" height="500" fill="url(#g)"/>
    ${patron(13, 80, (x, y, r) => `<rect x="${x}" y="${y}" width="${4 + r() * 6}" height="${8 + r() * 10}" rx="2" fill="${r() > 0.5 ? '#ce1126' : '#fff'}" fill-opacity="${0.25 + r() * 0.35}" transform="rotate(${r() * 360} ${x} ${y})"/>`)}
    ${[0, 466].map((y) => `<rect y="${y}" width="1500" height="34" fill="#fff"/><rect y="${y + 11}" width="1500" height="12" fill="#ce1126"/>`).join('')}`,
  madres: () => `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fde2e4"/><stop offset="1" stop-color="#f9a8d4"/></linearGradient></defs>
    <rect width="1500" height="500" fill="url(#g)"/>
    ${patron(17, 34, (x, y, r) => florecita(x, y, 40 + r() * 50, 0.3 + r() * 0.3))}`,
};

const svgEstampa = (clave) => `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600" viewBox="0 0 100 100">${ESTAMPAS[clave]}</svg>`;
const svgFondo = (clave) => `<svg xmlns="http://www.w3.org/2000/svg" width="1500" height="500" viewBox="0 0 1500 500">${FONDOS[clave]()}</svg>`;

// PNG de la estampa o el fondo de una festividad (se dibujan una vez y se guardan).
const dibujadas = new Map();
function imagen(clave, tipo) {
  if (!FESTIVOS[clave] || !['sello', 'fondo'].includes(tipo)) return null;
  const llave = `${clave}:${tipo}`;
  if (!dibujadas.has(llave)) {
    const svg = tipo === 'sello' ? svgEstampa(clave) : svgFondo(clave);
    dibujadas.set(llave, sharp(Buffer.from(svg)).png().toBuffer());
  }
  return dibujadas.get(llave);
}

// "festivo:navidad:sello" → PNG; cualquier otra cosa → null.
function imagenDeUrl(url) {
  const m = /^festivo:([a-z_]+):(sello|fondo)$/.exec(String(url));
  return m ? imagen(m[1], m[2]) : null;
}

// Para el panel: la lista de festividades con sus fechas sugeridas y colores.
function catalogo(ahora = new Date()) {
  return CLAVES.map((clave) => ({ clave, nombre: FESTIVOS[clave].nombre, colores: FESTIVOS[clave].colores, sugerencia: sugerencia(clave, ahora) }));
}

module.exports = {
  FESTIVOS, CLAVES, TIPOS_PROPIOS, hoyCR, vigente, claveVigente, sugerencia, aplicar, festivoAplicado, imagen, imagenDeUrl, catalogo,
};
