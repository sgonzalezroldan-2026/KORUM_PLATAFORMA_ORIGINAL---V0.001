---
name: korum-brand-design-system
description: >-
  Sistema de Identidad Corporativa y Arquitectura Visual de KORUM (propuesta C «Varsity», Sprint 5.28: identidad
  colegial al frente). Define el logotipo de referencia (parche colegial redondo con la K, laureles y cinta, lámina
  docs/brand/korum-logo.jpg), sus componentes SVG en el código, los tokens, las piezas compartidas (iconos de línea,
  barra de progreso, pista de pasos, banderines, tarjetas y botones) y lo que queda del cuaderno de patio: los
  sellos de mérito y los titulares de celebración.
---

<!-- GENERADO AUTOMÁTICAMENTE desde .agents/skills/korum-brand-design-system/SKILL.md por scripts/sync-ai-context.mjs. No editar aquí: edita la fuente y vuelve a ejecutar el script. -->

# Skill · Identidad Colegial y Sistema Visual de KORUM (propuesta C · «Varsity», Sprint 5.28)

> **Decisiones del promotor desde el 2026-11-17, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y los **vales** llegaron en los Sprints 5.14a a 5.14c. El pase y el cartel de rifa se retiraron con ellas y se diseña el **pase de vales** (un QR con su saldo). En el **modo donación** de comercios (5.16b) no hay distintivo, categoría ni cartel: solo el nombre del comercio como agradecimiento. A PAYCOMET se le menciona solo por su nombre, **nunca con su logotipo** (Regla 03 §4). Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (todas, desde la 21: la lista crece con cada validación del promotor y manda sobre este resumen); orden y fichas en el [plan](../../../docs/PLAN_IMPLEMENTACION_ATOMICO.md).

## 1. Principio Rector: Solidez Colegial sin Frialdad Bancaria

KORUM resuelve una tensión psicológica clave en comunidades escolares y deportivas: **las familias y los colegios rechazan instintivamente que su comunidad se sienta como un banco frío o una startup fintech impersonal**. La confianza para aportar dinero nace del **arraigo y el orgullo del propio colegio**: el escudo bordado en la sudadera de uniforme (*varsity hoodie*), el chándal de gimnasia de los martes, la libreta de notas, las pegatinas troqueladas y los sellos entintados de los profesores.

> **Límite de la inspiración:** las referencias a universidades y colegios reales describen un **estilo** (escudo bordado, sudadera *varsity*, cuaderno escolar). Está prohibido reproducir escudos, nombres, lemas, mascotas o combinaciones de color distintivas de instituciones o marcas reales, tanto en activos como en imágenes generadas.

> **Propuesta C · «Varsity» (decisiones 271 y 272, SESIÓN V1 del 2026-12-18; construida por entregas en el Sprint 5.28):** la identidad colegial pasa al frente en toda la aplicación y la capa de «cuaderno de patio» se reduce, con la aprobación expresa del promotor, **a los sellos y a los titulares de celebración** (sin papel punteado, pósits ni pegatinas). Láminas de referencia en `docs/brand/rediseno-v1/` (las cinco de la C y las dos de lo que las maquetas no enseñaban: `c-extra-movil.html` y `c-consola.html`). Manda la [Regla 03](../../rules/03-ux-mobile-y-copywriting.md) §0.

Opera así:

### Capa 1 · Identidad Institucional y Solidez Colegial ("Varsity Heritage")
Inspirada en el orgullo de las sudaderas y chaquetas universitarias de Stanford, Yale y colegios de referencia en España (*Reial Monestir de Santa Isabel*, *Pare Manyanet*):
- **Dónde aplica:** Logotipo oficial de KORUM, cabeceras institucionales, custodia Escrow, pases QR oficiales, certificados y documentos de liquidación.
- **Logotipo de referencia (*Escudo Varsity Heritage*), lámina `docs/brand/korum-logo.jpg`:**
  - **Parche redondo** bordado en hilo pesado sobre tejido azul marino de sudadera escolar (`#101F38`), con anillo exterior de oro deportivo (`#F59E0B`) y un fino anillo marfil (`#FDFBF7`).
  - Letra **"K"** en tipografía universitaria de serifa plana (*Collegiate Slab Serif*), rellena de oro y con **contorno marfil**.
  - Dos ramas de **laureles** (quórum y unión de la comunidad) y una **cinta inferior con la palabra `KORUM`**.
  - La lámina incluye un año (*EST. 2023*) y un subtítulo (*SCHOOL PLATFORM*) que **no se llevan a la aplicación**: KORUM sirve también a clubes y entidades culturales, y el logotipo no puede decir «escolar». Si el promotor quiere un lema, lo indica.
  - Proyecta solvencia, prestigio y respeto institucional sin un solo ápice de frialdad bancaria.

### Capa 2 · Lo que queda del cuaderno: sellos y celebraciones (decisión 272)
La emoción de la comunidad ya no viene del papel sino del orgullo colegial y de los momentos de celebración:
- **Sellos de mérito entintados (`.korum-stamp-badge`):** tampones de goma en tinta roja coral inclinada (*«¡CONSEGUIDO!»*, *«Firmado»*, los sellos del curso).
- **Titulares de celebración en `Fredoka` (`.font-joy`):** el nombre de la entidad en su portada, los saludos («Hola, CEIP Cervantes») y las celebraciones (meta conseguida, sellos del curso, reto desbloqueado). Los títulos de las iniciativas, las tablas y las cifras van en `Plus Jakarta Sans`.
- **Fuera:** el fondo punteado, la hoja pautada con margen, los pósits con washi tape y las pegatinas giradas. Sus clases se conservan para no tocar cada pantalla, pero ya pintan la versión «Varsity»: `.korum-paper-dots` y `.korum-court-grid`, el fondo marfil liso; `.korum-notebook-sheet`, la tarjeta blanca (`.korum-card`); `.die-cut-sticker`, una placa plana con borde dorado.

### Piezas compartidas de la propuesta C (Sprint 5.28)
- **Fondo y tarjetas:** fondo marfil `#FDFBF7`; tarjeta blanca con la línea cálida `#E5DECD`, radio de 16 px y sombra suave (`.korum-card`); con el filo superior en oro para «lo que toca» (`.korum-card-accent`); bloque marino con texto marfil (`.korum-navy-block`) y el doble filete dorado (`.korum-gold-rule`); superficies de dinero y firmas en `.korum-trust-vault` (blanca, filo superior marino, `tabular-nums`).
- **Títulos de sección** con la barra dorada a la izquierda (`.korum-section-title`) y **banderines** de categoría en oro o marino con la punta recortada (`.korum-flag`, `.korum-flag-navy`).
- **Botones:** principal en oro con texto marino (`.tactile-btn`), secundario con borde marino (`.korum-btn-outline`) y marino relleno (`.korum-btn-navy`); todos de 44 px como mínimo y radio de 10 px.
- **Iconos de línea** de un solo juego (`Icon`, `src/components/ui/icon.tsx`; trazos en `icon-paths.ts`): decorativos, siempre junto a su texto, con el color del texto. Sustituyen a los emojis de botones, menús y avisos, salvo los de los textos oficiales (Regla 03 §0 y §3).
- **Barra de progreso** (`ProgressBar`): un solo color, oro sobre el carril arena `#EFE9DA`, en toda la aplicación (elección del promotor, 2026-12-18). **Pista de pasos** (`StepTrack`, `src/components/ui/step-track.tsx`): círculos verdes los hechos, marino con anillo de oro el actual y blancos los pendientes, con los nombres alternos encima y debajo en el móvil.
- **Pie claro** (arena `#F6F1E4` con una raya marino arriba) y **foco** con el anillo de 3 px en oro oscuro `#D97706` separado 2 px (contraste de 3:1 o más sobre marfil, blanco y marino).
- **Portal de la entidad (entrega 2):** cabecera marino en una fila con el idioma en un desplegable (`LanguageMenu`, `src/components/ui/language-menu.tsx`: se cierra con Escape, al tocar fuera o al salir el foco); barra inferior de 5 en el móvil y pestañas en el ordenador (`PortalNav`, clase `.korum-bottom-bar`, que reserva su alto abajo con `--korum-bar-offset`; lo que flota abajo se sube con esa variable); escudo redondo de la entidad con doble anillo dorado y laureles (`EntityCrest`, `Laurels`); marcador de lo recaudado en la portada y cabecera marino de las páginas interiores (`PortalPageHeader`, con su único `h1`).
- **Ficha, pago, pases, Mi cuenta y Mi Hucha (entrega 3):** la ficha abre con un bloque marino (`DetailHero`) con el banderín, el título, el **anillo de progreso** en oro (`ProgressRing`, `src/components/ui/progress-ring.tsx`, solo sobre marino; en alto contraste, con los colores del sistema) y el botón de aportar dentro del bloque (`DetailProgress`); sin barra inferior: en el móvil, cuando el botón sale de la vista, aparece la **barra fija de aportar** marino con lo recaudado y el botón en oro (`StickyCta`). Debajo, el reto, la hucha y el desglose en tarjetas blancas; el desglose y los vales con su franja marino de título. El **pago** llega ya pintado desde el servidor (`<dialog open>`, que pasa a modal al hidratarse con la misma caja; los controles se activan entonces): franja marino con el isotipo y la custodia, importes y pestañas elegidos en marino (en alto contraste, con el borde del sistema), campos con el borde marino (`CHECKOUT_INPUT_CLASS`), Bizum en oro y tarjeta en marino. El **pase** de entrada o de vales (`PassCard`) lleva su franja marino con el título, que se imprime en blanco con el texto marino. Mi cuenta, sus páginas y Mi Hucha usan `PortalPageHeader` con su etiqueta en oro.
- **Panel de la entidad y portería (entrega 4):** el armazón (`PanelShell`, `src/components/panel/panel-shell.tsx`) pone en el ordenador (desde 1024 px) un **menú lateral** marino fijo con el isotipo, el nombre de la entidad y la píldora de firmas, y en el móvil una cabecera marino en una fila. El menú (`PanelNav`) es una sola lista: en el móvil, **barra inferior de 5** (Hoy, Aprobar, Estudio, Liquidar y Más, clase `.korum-panel-bar`, que reserva su alto con `--korum-bar-offset`) y la **hoja «Más»** (`.korum-panel-sheet`, se cierra con Escape, al tocar fuera, al salir el foco o al navegar) con el resto por grupos (Campañas, Dinero y Entidad), el idioma y salir; en el ordenador, los mismos grupos con los nombres largos. «Hoy» abre con el bloque marino del saludo y las cifras (lo recaudado, en oro, primero), «Hoy toca» justo debajo y, en la columna derecha (desde 1280 px; en el móvil, al final), la hucha y los documentos (`PanelEntityStatus`), las firmas y lo poco usado plegado (`PanelFold`: cupos, medallas y Modelo 182). Cada campaña es una tarjeta (`DashboardInitiativeCard`) con su franja arena (formato, hucha y estado), la barra de oro, la pista de pasos y botones con un nombre corto visible que está dentro de su nombre accesible (WCAG 2.5.3). Las demás páginas del panel abren con su título y una línea cálida debajo. En la portería, iconos de línea en lugar de emojis en el resultado de cada lectura.

---

## 2. Inventario Oficial de Activos de Marca (`docs/brand/`)

**Activos vigentes en `docs/brand/`** (fuera de `public/` desde el Sprint 5.5b: son láminas de referencia y no se sirven en la web; una imagen que sí se publique va en `public/brand/generated/`; el escáner de invariantes comprueba que todo archivo que esta skill cita existe):

1. `docs/brand/korum-logo.jpg` ➔ **Lámina de referencia del logotipo** (parche de sudadera bordada y su uso en pantallas). Es la guía para dibujar los SVG; no se usa tal cual en la interfaz.
2. `docs/brand/korum-cuaderno-vivo.jpg` ➔ Lámina maestra del cuaderno escolar, sellos de caucho y notas de familias.
3. `docs/brand/korum-hero-patio.jpg` y `korum-notebook-stickers.jpg` ➔ Recursos de ambientación comunitaria de patio.
4. `docs/brand/korum-cuaderno-stamp.svg` ➔ Sello entintado de aprobación escolar para el Buzón de Ideas y Logros.
5. `docs/brand/propuesta_athletic_club_colegial.jpg` ➔ Propuesta alternativa (club atlético, azul y coral). **No es la marca primaria.**

**Componentes de marca en el código** (se dibujan en el Sprint 1.1 a partir de la lámina de referencia, sin año ni subtítulo):

- `src/components/brand/korum-mark-svg.tsx` ➔ `KorumMarkSvg`: el isotipo como SVG **puro, sin hooks ni traducciones** (parche redondo con la K, laureles y cinta con `KORUM`). Es el que se usa donde React no tiene contexto: tarjetas `next/og` (con `variant="simple"`, sin cinta con texto), correos y centro de códigos QR. Hasta 56 px se dibuja simplificado (círculo + K + anillos); la cinta solo se lee por encima.
- `src/components/brand/korum-mark.tsx` ➔ `KorumMark`: envuelve a `KorumMarkSvg` con el nombre accesible y el texto de la cinta traducidos. Favicon: `src/app/icon.svg`.
- `src/components/brand/korum-logo.tsx` ➔ `KorumLogo`: `KorumMark` + wordmark `KORUM`, con variante sobre fondo oscuro. **Provisional:** se sustituye por el vectorial definitivo cuando el promotor lo aporte.

**Descartados (no usar):** todo lo que hay en `docs/brand/_old/` (`fase1_banco_corporativo/` y `fase2_propuestas_descartadas/`, incluidos los SVG antiguos del logotipo, el escudo y el sello de custodia, que decían «QUÓRUM ESCOLAR» y «CUSTODIA»). Se conservan solo como histórico.

---

## 3. Reglas de Co-Branding Multi-Tenant (`Colegio/Club × KORUM`)

- En cabeceras públicas de centro (`/[orgSlug]`), carteles A4 y entradas QR, el protagonismo emocional lo lleva el nombre y escudo del Colegio/Club, acompañado del texto **`Con la tecnología de KORUM`** y el isotipo `KorumMark`. El mensaje para las familias: *el centro lidera el sueño y KORUM pone la tecnología para que el dinero solo se use si se logra la meta* (los cobros los procesa PAYCOMET; KORUM no custodia fondos, ver Regla 03 §4).
- Respeta siempre el blindaje móvil `430px` (`.mobile-stack`, `scrollWidth <= 430`): ningún logotipo, sello o pegatina decorativa puede provocar desbordamiento horizontal en pantallas móviles.

---

## 4. Imágenes: cómo se hacen y con qué reglas

| Necesidad | Quién la produce | Cómo |
| :--- | :--- | :--- |
| Logotipos, iconos, sellos, pegatinas, ilustraciones planas | Claude (código) | SVG a mano siguiendo los tokens de este documento |
| Tarjetas para WhatsApp y redes, carteles A4, pases QR | Claude (código) | `next/og` / componentes React imprimibles |
| Fondos, texturas e ilustraciones de ambiente | Claude (código) | CSS y SVG; **sin fotografías ni ilustraciones en mapa de bits generadas** (decisión del promotor, 2026-11-16). Las fotos reales las sube cada entidad |

Reglas para toda imagen:

1. **Sin menores identificables.** Niños y niñas solo de espaldas, a contraluz, desenfocados, en ilustración o mediante objetos (mochilas, pupitres, balones). Nunca caras reconocibles.
2. **Sin marcas, escudos ni lugares reales reconocibles.** Nada de logotipos de terceros, uniformes de colegios reales ni fachadas identificables.
3. **Diversidad y contexto español** (familias diversas, patios y pabellones reales de barrio, luz mediterránea), sin estereotipos.
4. **Peso:** las imágenes de código son ligeras; las que suben las entidades las reescribe el servidor a su tamaño y formato.
5. **Sin metadatos:** toda imagen que se sube se reescribe sin metadatos.
6. **Texto alternativo** (`alt`) descriptivo en los tres idiomas desde los catálogos de traducción.

---

## 5. Decisiones de marca

1. **Logotipo (cerrada, 29-10-2026):** el de referencia es la lámina `korum-logo.jpg`. Los SVG antiguos (subtítulo *«QUÓRUM ESCOLAR»*) están **descartados**. La aplicación no lleva año ni subtítulo en el logotipo.
2. **Sello de custodia (cerrada, 29-10-2026):** **descartado.** KORUM no custodia fondos ni está regulada, así que no hay sello de custodia ni de garantía propio en la aplicación (coherente con la Regla 03 §4). La garantía se comunica con texto: «el dinero queda retenido en Paycomet hasta lograr la meta».
3. **Paleta del prototipo:** `prototype/Korum_v8.html` usa todavía la paleta de la fase descartada. No se corrige el prototipo (es referencia funcional); la aplicación usa siempre los tokens de este documento.
4. **Abierta, sin urgencia:** lema o subtítulo opcional para el logotipo (p. ej. *«Quórum · Comunidad · Confianza»*). Solo se añade si el promotor lo pide.
