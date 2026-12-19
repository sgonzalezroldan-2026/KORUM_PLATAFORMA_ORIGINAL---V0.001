/**
 * Juego único de iconos de línea de KORUM (Sprint 5.28, propuesta C · «Varsity»): rejilla de 24 px, trazo de 1,75 px, puntas y uniones redondeadas.
 * Sustituyen a los emojis de botones, menús y avisos (R-47); los emojis de los textos oficiales de la Regla 03 §3 y `💛 X aportaciones` se quedan.
 * Cada icono es el contenido de un `<svg viewBox="0 0 24 24">`: trazos (`d`) y, si hace falta, círculos y rectángulos. Sin dependencias: lo dibuja
 * `Icon` en el servidor y lo pueden leer los correos y las tarjetas `next/og`, que no tienen React de cliente.
 */
export type IconShape =
  | { readonly kind: 'path'; readonly d: string }
  | { readonly kind: 'circle'; readonly cx: number; readonly cy: number; readonly r: number }
  | { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx: number };

const p = (d: string): IconShape => ({ kind: 'path', d });
const c = (cx: number, cy: number, r: number): IconShape => ({ kind: 'circle', cx, cy, r });
const r = (x: number, y: number, width: number, height: number, rx: number): IconShape => ({ kind: 'rect', x, y, width, height, rx });

export const ICONS = {
  // Navegación de la portada de la entidad
  flag: [p('M4 22V4M4 4h13l-2.5 4L17 12H4')],
  lightbulb: [p('M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4')],
  trophy: [p('M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22M18 2H6v7a6 6 0 0 0 12 0V2Z')],
  store: [p('M3 9l1.5-5h15L21 9M4 9v11h16V9M3 9h18M9 20v-6h6v6')],
  help: [c(12, 12, 10), p('M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01')],
  // Navegación del panel y de la consola
  grid: [r(3, 3, 7, 7, 1), r(14, 3, 7, 7, 1), r(3, 14, 7, 7, 1), r(14, 14, 7, 7, 1)],
  checkSquare: [p('m9 11 3 3L22 4M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11')],
  pen: [p('M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z')],
  banknote: [r(2, 6, 20, 12, 2), c(12, 12, 2), p('M6 12h.01M18 12h.01')],
  menu: [p('M4 6h16M4 12h16M4 18h16')],
  ticket: [p('M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2ZM13 5v2M13 17v2M13 11v2')],
  clock: [c(12, 12, 10), p('M12 6v6l4 2')],
  wallet: [p('M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4')],
  book: [p('M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20')],
  history: [p('M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8M3 3v5h5M12 7v5l4 2')],
  sliders: [p('M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4')],
  logout: [p('M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9')],
  building: [p('M3 21h18M5 21V7l7-4 7 4v14M9 21v-6h6v6M9 10h.01M15 10h.01')],
  users: [p('M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75'), c(9, 7, 4)],
  chart: [p('M3 3v18h18M18 17V9M13 17V5M8 17v-3')],
  scale: [p('M12 3v18M7 21h10M5 7h14M5 7l-3 7a3 3 0 0 0 6 0ZM19 7l-3 7a3 3 0 0 0 6 0Z')],
  inbox: [p('M22 12h-6l-2 3h-4l-2-3H2M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z')],
  receipt: [p('M4 2v20l3-2 3 2 3-2 3 2 3-2 3 2V2l-3 2-3-2-3 2-3-2-3 2ZM8 8h8M8 12h8M8 16h5')],
  creditCard: [r(2, 5, 20, 14, 2), p('M2 10h20')],
  // Acciones y estados
  globe: [c(12, 12, 10), p('M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10Z')],
  chevronDown: [p('m6 9 6 6 6-6')],
  chevronRight: [p('m9 18 6-6-6-6')],
  arrowRight: [p('M5 12h14M12 5l7 7-7 7')],
  arrowLeft: [p('M19 12H5M12 19l-7-7 7-7')],
  check: [p('M20 6 9 17l-5-5')],
  close: [p('M18 6 6 18M6 6l12 12')],
  minus: [p('M5 12h14')],
  mapPin: [
    p('M20 10c0 4.99-5.54 10.19-7.4 11.8a1 1 0 0 1-1.2 0C9.54 20.19 4 14.99 4 10a8 8 0 0 1 16 0'),
    c(12, 10, 3)
  ],
  printer: [p('M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2'), r(6, 14, 12, 8, 1)],
  pause: [r(6, 4, 4, 16, 1), r(14, 4, 4, 16, 1)],
  play: [p('M6 4l14 8-14 8z')],
  plus: [p('M5 12h14M12 5v14')],
  heart: [p('M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z')],
  share: [c(18, 5, 3), c(6, 12, 3), c(18, 19, 3), p('M8.59 13.51l6.83 3.98M15.41 6.51l-6.82 3.98')],
  user: [p('M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2'), c(12, 7, 4)],
  star: [p('M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z')],
  award: [c(12, 8, 6), p('M15.48 12.89 17 22l-5-3-5 3 1.52-9.11')],
  shieldCheck: [p('M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM9 12l2 2 4-4')],
  lock: [r(3, 11, 18, 11, 2), p('M7 11V7a5 5 0 0 1 10 0v4')],
  info: [c(12, 12, 10), p('M12 16v-4M12 8h.01')],
  alert: [p('m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3M12 9v4M12 17h.01')],
  filter: [p('M3 6h18M7 12h10M10 18h4')],
  search: [c(11, 11, 8), p('m21 21-4.3-4.3')],
  externalLink: [p('M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6')],
  fileText: [p('M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7ZM14 2v4a2 2 0 0 0 2 2h4M16 13H8M16 17H8')],
  message: [p('M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z')],
  mail: [r(2, 4, 20, 16, 2), p('m22 7-10 6L2 7')],
  repeat: [p('M17 2l4 4-4 4M3 11v-1a4 4 0 0 1 4-4h14M7 22l-4-4 4-4M21 13v1a4 4 0 0 1-4 4H3')],
  calendar: [r(3, 4, 18, 18, 2), p('M16 2v4M8 2v4M3 10h18')],
  qr: [r(3, 3, 7, 7, 1), r(14, 3, 7, 7, 1), r(3, 14, 7, 7, 1), p('M14 14h3v3h-3zM21 14v.01M14 21h.01M17 21h4v-4')],
  smartphone: [r(5, 2, 14, 20, 2), p('M12 18h.01')],
  // Comercios amigos (Sprint 5.28, entrega 2): la ventaja para las familias y copiar el código
  gift: [r(3, 8, 18, 4, 1), p('M12 8v13M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7M7.5 8a2.5 2.5 0 0 1 0-5C10 3 12 8 12 8s2-5 4.5-5a2.5 2.5 0 0 1 0 5')],
  copy: [r(8, 8, 14, 14, 2), p('M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2')]
} as const satisfies Record<string, readonly IconShape[]>;

export type IconName = keyof typeof ICONS;
