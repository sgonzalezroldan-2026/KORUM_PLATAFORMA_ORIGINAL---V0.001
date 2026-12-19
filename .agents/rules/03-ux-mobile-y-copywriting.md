# Regla 03 · UX Mobile-First, Diseño Dual, Idiomas, Accesibilidad y Textos

> Experiencia completa (recorridos, emails, estados vacíos, animaciones, métricas): [docs/EXPERIENCIA_DE_PRODUCTO.md](../../docs/EXPERIENCIA_DE_PRODUCTO.md). Marca: [korum-brand-design-system](../skills/korum-brand-design-system/SKILL.md).

## 0. Marca: identidad colegial al frente (propuesta C · «Varsity»)

> **Decidido en la SESIÓN V1 (decisiones 271 y 272, 2026-12-18) y construido por entregas en el Sprint 5.28.** Hecho en la entrega 1: los tokens, las piezas compartidas (iconos, barra de progreso, pista de pasos, botones, tarjetas y banderines), la capa de cuaderno reducida, las tarjetas de los listados y el pie claros. La navegación nueva (barras inferiores, menú lateral, cabecera del móvil en una fila e idioma desplegable) llega pantalla a pantalla: ya la tienen el portal de la entidad (entrega 2), la ficha, el pago y Mi cuenta (entrega 3) y el panel y la portería (entrega 4); la consola y el acceso, en la entrega 5. Hasta entonces, cada pantalla conserva la suya. Reparto en la [bitácora](../../docs/BITACORA_SPRINTS.md).

- **Identidad colegial en toda la aplicación.** El logotipo (*Escudo Varsity Heritage*), los bloques azul marino con el doble filete dorado (cabecera de la entidad, marcador de cifras, hucha), los banderines de categoría, el anillo de progreso de la ficha y la pista de círculos de los pasos. Todo lo que toca dinero, firmas o custodia (hucha `WLT-ESC-XXX`, desglose de 4 líneas, pago, Mi Hucha, pizarra TCO, firmas, liquidaciones, certificados, facturas, pases y carteles QR) va en `.korum-trust-vault` (blanco con el filo superior marino) con `#101F38`, `#047857`, `#F59E0B` y `tabular-nums`, sin estética de banco ni de fintech fría.
- **Claridad en lo largo.** Fondo marfil liso (`#FDFBF7`); tarjetas blancas con la línea cálida `#E5DECD` (`.korum-card`); el azul marino queda para las cabeceras, las barras de navegación, el marcador y las cifras. Las tarjetas de los listados largos y el pie son claros. «Lo que toca» (Hoy toca, Requiere tu atención) va primero, con el filo superior en oro (`.korum-card-accent`); lo poco usado (cupos, medallas, Modelo 182), plegado.
- **Del cuaderno de patio quedan solo los sellos y los titulares de celebración** (aprobado expresamente por el promotor, decisión 272): sellos de mérito (`.korum-stamp-badge`) y titulares en `Fredoka` (`.font-joy`) solo para el nombre de la entidad en su portada, los saludos y las celebraciones. Sin papel punteado, hojas pautadas, pósits, washi tape ni pegatinas giradas: las clases `.korum-paper-dots`, `.korum-court-grid` y `.korum-notebook-sheet` pintan ya el fondo liso y la tarjeta blanca, y `.die-cut-sticker` una placa plana con borde dorado.
- **Iconos de línea de un solo juego** (`Icon`, `src/components/ui/icon.tsx`: rejilla de 24 px y trazo de 1,75 px), siempre junto a su texto, en lugar de emojis en botones, menús y avisos. Se quedan los emojis de los textos oficiales del §3, `💛 X aportaciones` y los de las alertas 🚨 y 💎 de la [Regla 02](02-invariantes-financieros.md) §10.
- **Barra de progreso de un solo color: oro** (elección del promotor, 2026-12-18), en la portada, la ficha, el panel y la consola; el verde queda para «hecho» y «verificado». Los pasos de una iniciativa (`StepTrack`) enseñan sus seis nombres también en el móvil, alternos encima y debajo de la pista.
- **Navegación (entregas 2 a 5 del Sprint 5.28):** en el móvil, barra inferior de 5 (portada de la entidad: Iniciativas, Ideas, Logros, Comercios y Ayuda; panel: Hoy, Aprobar, Estudio, Liquidar y Más, con la hoja «Más» que deja Taquilla y portería a dos toques; consola: Inicio, Revisar, Dinero, Soporte y Más) y cabecera en una fila; en el ordenador, menú lateral por grupos (panel: Campañas, Dinero y Entidad; consola: Revisar, Dinero y Plataforma). El idioma, en un desplegable de enlaces en la cabecera y en botones en el pie (§7). Las secciones que hoy solo aparecen si tienen algo (campañas vencidas, Fondo de actividades) siguen igual.
- La inspiración universitaria es de **estilo**: prohibido reproducir escudos, nombres, colores distintivos o lemas de instituciones o marcas reales.

## 1. Móvil en una sola columna (`.mobile-stack`)

- En móvil (`< 768px`), **todas las pantallas de familias y comercios** (iniciativas, ficha, buzón de ideas, logros, comercios amigos, Mi Hucha, FAQ y soporte) y la portería apilan sus bloques en **una sola columna** (`grid-template-columns: 1fr`).
- Prohibidas las columnas laterales comprimidas en un contenedor móvil. Comprobación: `document.documentElement.scrollWidth <= 430` a `430×932`.

## 2. Listados, fichas públicas y viralidad

- **Portada corta (decisión del promotor, 2026-12-06; cifras aprobadas el 2026-12-11 en la SESIÓN M1, se construye en el Sprint 5.29):** en la primera pantalla de la portada de KORUM (`/`), **una frase principal, un subtítulo breve y un solo botón principal**. Lo legal y el detalle van en su sitio (precios, preguntas frecuentes, condiciones), no en la primera pantalla. Los textos oficiales del §3 no cambian: solo dónde se muestran. Hoy (Sesión R1, `R-45`) la portada mide 6.678 px en el móvil, con tres botones principales y un subtítulo de 45 palabras. **Cifras** (el 5.29 las comprueba con una prueba de Playwright; detalle en el [informe de la SESIÓN M1](../../docs/INFORME_SESION_M1.md) §5):
  1. Frase principal de **12 palabras como máximo**, en 4 líneas como máximo a 390 px.
  2. Subtítulo de **20 palabras como máximo**.
  3. **Un solo botón principal**, para la entidad (su texto se decide con las opiniones de la SESIÓN M1); además, como mucho un enlace secundario de texto para las familias (buscar su colegio o club) y «Entrar» en la cabecera.
  4. Como mucho **3 señales de confianza**, de 6 palabras como máximo cada una.
  5. El botón principal se ve **entero sin desplazar** a 360 × 640 y a 320 × 568.
  6. La portada entera mide **4.000 px como máximo** a 390 px de ancho; lo que no cabe (buscador, calculadora, públicos) va a su página.
- **Filtros ocultos por defecto** en el portal de familias y en el cuadro de mandos de la entidad; se despliegan con el botón «Filtrar», con el icono de línea de la lupa (decisión del promotor del 2026-12-19, Sprint 5.28: icono en lugar del emoji 🔍, §0), y muestran un contador si hay filtros activos.
- **Rifas retiradas** (decisión del promotor, 2026-11-18): se retiraron de la aplicación y de sus textos en los Sprints 5.12a y 5.12b, y ningún texto nuevo habla de rifas, papeletas o sorteos; los **vales** llegaron en los Sprints 5.14a, 5.14b y 5.14c.
- **En la pestaña pública «Iniciativas» (antes «Iniciativas y taquilla»; nombres cortos desde el Sprint 5.28) solo aparecen iniciativas `FUNDRAISING`** (etiqueta visible «Recaudando»), destacando las que tienen *Matching 2x* activo.
- **Contador `💛 X aportaciones`** bajo la barra de progreso: `+1` por cada aportación completada de una persona o comercio. El Auto-Impulso de KORUM no suma: es una bonificación sobre su comisión, no dinero (decisión 240, Sprint 5.21), y la barra enseña solo lo recaudado de verdad.
- **Hitos de la comunidad y sellos del curso (decisión 269, construidos en el Sprint 5.27b):** la portada de la entidad enseña, tras sus iniciativas, el último sello del curso («★ ¡Tercera mejora conseguida!»), una frase de agradecimiento a toda la comunidad, «Compartir este logro» (un mensaje de WhatsApp ya escrito, sin importes ni nombres) y la hoja «Sellos del curso»; sin sellos y con una iniciativa abierta, «La primera mejora del curso ya está en marcha»; si no, el bloque no aparece. Los sellos son de una lista cerrada por curso escolar (el 22 de agosto), **nunca por importes** y sin comparar entidades: mejoras conseguidas (1, 3, 5 y 10), aportaciones del curso (50, 100, 250, 500 y 1.000), el primer Antes y Después, un reto de grupo desbloqueado (sin decir cuál) y comercios amigos (5 y 10); un colegio con ánimo de lucro gana por eventos celebrados (1, 3, 5 y 10) y comercios. Se calculan con lo que ya existe (si una devolución o un contracargo baja la cuenta, el sello deja de verse), se recogen con su fecha en la memoria del curso y en su PDF de una hoja, y la entidad los apaga o enciende desde sus ajustes (una persona firmante, con su segundo factor). Sin emails nuevos y sin lista de entidades que no los tienen. Ningún texto nuevo dice «familias»: «aportaciones» y «comunidad».
- **«Comercio amigo desde {año} · {n}.º curso» (decisión 270, Sprint 5.27b):** en la tarjeta y el cartel de un comercio en **modo publicidad**, contando su cadena de renovaciones y su NIF; nunca en modo donación, sin importes y con las categorías en su orden.
- **Ficha pública sin la barra de 6 estados:** solo la **hucha de la iniciativa (`WLT-ESC-XXX`)** y la **fecha límite**, con su hora de cierre (decisión 79, construida en el Sprint 5.17b: en toda iniciativa, los pagos se cierran 20 minutos antes y la ficha lo dice). Una campaña que superó su meta sigue en la pestaña con «¡Meta superada!» hasta su fecha (decisión 68).
- **Tarjetas para WhatsApp y redes (`next/og`):** todo enlace de iniciativa o curso genera su imagen en servidor (logo del centro, `%` de avance, días restantes y reto del curso o equipo). Detalle en [korum-seo-discoverability](../skills/korum-seo-discoverability/SKILL.md).
- **Comercios amigos por categoría, sin importes en público:** `🥇 Categoría ORO`, `🥈 Categoría PLATA`, `🥉 Categoría BRONCE`, siempre en ese orden. Las categorías son del **modo publicidad**. En el **modo donación** (por defecto desde el Sprint 5.16) el comercio no tiene categoría, ventaja ni cartel: la entidad puede agradecerlo **solo con su nombre** («Gracias a Ferretería Sol»), si lo activa, en orden alfabético y durante 12 meses; el Matching 2x es anónimo («Un comercio del barrio duplica tu aportación»).

## 3. Textos oficiales (no se cambian sin aprobación del usuario)

- **Email en el checkout de invitado:** sin registro ni contraseña, un único campo: `📧 Tu email para enviarte al instante tu recibo o tus entradas QR`.
- **Aportación voluntaria a KORUM en el checkout** (prohibida la palabra "propina"). El check aparece **desmarcado**; el importe se elige con un selector desde `0 €`:
  - **Título:** `🛡️ Apoyar a KORUM con una aportación voluntaria (+X,XX €)`
  - **Descripción si `organization.ley49 === true` y está verificada:** `Es opcional y no cambia nada de tu donación. Con ella sostienes el servicio que garantiza a todas las familias: (1) que el 100% de tu donación llega al centro sin descuentos bancarios, (2) la devolución automática si no se alcanza la meta y (3) la emisión automática de tu Certificado Fiscal de donación (Ley 49/2002).`
  - **Descripción en el resto de casos:** igual, terminando en `(3) la emisión automática de tu Justificante Nominativo de Aportación.`
- **Pie del desglose público:** `💡 Transparencia total: el importe total ya incluye el coste de la pasarela de pago, el servicio de la plataforma, la gestión y la devolución del 100% si la iniciativa no se consigue, para que al centro le quede exactamente lo necesario para pagar los costes reales.`
- **Dónde van las condiciones (principio del promotor, 2026-11-17, cambiado el 2026-11-18 por la decisión 48; construido en el Sprint 5.15 para las familias y en el 5.16b para el pago de comercios y su renovación):** las condiciones completas viven en su página de términos y condiciones, **no en la zona de pago**. Junto al botón de **todo pago** hay una **casilla obligatoria, desmarcada**, «He leído y acepto las condiciones» (la de comercios, «He leído y acepto las condiciones para comercios»). Al pulsar sobre «las condiciones» se abre una **ventana con el resumen** de lo que se acepta y de lo que se hace con los datos, con el enlace al texto completo; junto a la casilla, un segundo enlace, «Cómo usamos tus datos», abre la misma ventana por el bloque de los datos; en entradas y vales dice además si quien vende es una empresa o una entidad sin ánimo de lucro. No se añaden avisos legales largos antes del botón. Con el pago se guarda la versión aceptada y el resumen de lo que aplica llega en el email del recibo. Textos: [docs/legal/primeras-capas.md](../../docs/legal/primeras-capas.md).
- **Auto-Impulso en la ficha (siempre que se aplica, sin importe; decisión 236, construida en el Sprint 5.21):** `La plataforma KORUM también ayudó a conseguir el reto`. El email de la meta conseguida a quienes donaron añade la misma frase y `¡Gracias a ti y a toda la comunidad!`. Nunca «aportó», «donó» ni «aportación»: es una bonificación comercial sobre la comisión de KORUM (decisión 81). Con la bonificación aplicada, la ficha dice `Meta conseguida` y `¡Meta conseguida! Aportaciones cerradas` en lugar de «Completado al 100 %» y «¡100 % conseguido! Aportaciones cerradas», porque la barra enseña solo lo recaudado de verdad (decisión 240; cambio del promotor del 2026-12-10).
- Las versiones en catalán e inglés de estos textos se revisan por una persona nativa antes de publicarse y se guardan en los catálogos de traducción como textos legales versionados.

## 4. Cómo se habla de KORUM y del dinero (precisión legal)

- KORUM es una **plataforma tecnológica**: no es un banco, no está regulada como entidad financiera y **no custodia fondos**. Los cobros, retenciones y devoluciones los ejecuta **PAYCOMET**, entidad de pago autorizada por el Banco de España. A PAYCOMET se le menciona **solo por su nombre, en texto: nunca con su logotipo** ni con una redacción pendiente de su aprobación (decisión del promotor, 2026-11-18).
- **Mi Hucha** sale apagada en el lanzamiento y, cuando se encienda, es solo una aportación mensual programada: KORUM no guarda saldo y ningún texto habla de «saldo», «monedero» o «recargar».
- **Vales:** se dice «vales», nunca «cupones regalo», «tarjeta regalo» ni «saldo»; un vale se canjea en el puesto de la entidad y no es dinero.
- **Prohibido** en textos públicos: "cuenta bancaria" referido a KORUM o a las huchas, "banco", "regulado por el Banco de España" referido a KORUM, "exención CNMV", "garantizado por ley", sellos o logotipos de organismos públicos.
- En público, "Escrow" se dice **"hucha de la iniciativa"** o **"el dinero queda retenido en Paycomet hasta lograr la meta"**. "Escrow" se mantiene solo como término interno en código y documentación técnica.

**Una palabra para cada cosa (decisión del promotor, 2026-11-21; construido en el Sprint 5.25b):** a las familias y a los comercios, siempre **«iniciativa»**; en el panel, «campaña», «evento» y «venta de vales», **«documentos de la entidad»** (nunca «KYB») y **«segunda firma»** (nunca «cofirma»); «liquidación» se queda, explicada la primera vez como «cobrar lo recaudado». La landing y los textos legales versionados no cambian. Lo vigila `tests/unit/vocabulary-5-25b.spec.ts` y el detalle está en el [glosario](../../docs/GLOSARIO.md).

## 5. Selectores de participación por vertical

Con el reto colectivo activo (`rewardEnabled: true`), el desplegable carga la plantilla oficial del vertical (o los grupos personalizados de la entidad):

- **Escolar (`SCHOOL`): 13 cursos + 2 de comunidad.**
  - *Infantil (3):* `Infantil 3 años (I3)`, `Infantil 4 años (I4)`, `Infantil 5 años (I5)`.
  - *Primaria (6):* `1º de Primaria` … `6º de Primaria`.
  - *ESO (4):* `1º de ESO` … `4º de ESO`.
  - *Comunidad ampliada (2):* `Vecino / Amigo del Barrio`, `Antiguo Alumno / Familiar`.
- **Deportiva (`SPORTS_CLUB`): equipos + afición.**
  - *Base (5):* `Prebenjamín`, `Benjamín`, `Alevín`, `Infantil`, `Cadete`.
  - *Superiores (3):* `Juvenil / Júnior`, `Sénior / Primer Equipo`, `Escuela / Veteranos`.
  - *Comunidad del club (2):* `Socio / Afición`, `Antiguo Jugador / Familiar`.
- **Cultural (`CULTURAL`): grupos configurables** con esta plantilla por defecto: `Alumnado / Integrantes`, `Familias`, `Profesorado / Monitores`, `Socios / Amigos`, `Antiguos Miembros`.

## 6. Retos por curso sin presión social

- Se muestran **solo en positivo**: «3ºB ya suma 28 aportaciones · reto: 35» (cuenta pagos, no familias distintas). Prohibido señalar a personas, mostrar quién no ha aportado, ordenar cursos de último a primero o mostrar importes por curso.
- La tarjeta de WhatsApp de un curso celebra lo conseguido («¡Solo faltan 7 aportaciones para la tarde de cine!») sin nombres ni comparaciones con otros cursos.
- Cada entidad puede desactivar los retos por curso: en cada campaña, desde el Estudio, y para toda la entidad, desde sus ajustes (una persona firmante con su segundo factor, con auditoría; Sprint 5.27a).
- **Construido en el Sprint 5.27a (decisiones 266 y 267, 2026-12-18):** la tarjeta del reto enseña de entrada **una sola línea de toda la comunidad** («Ya van 103 aportaciones de 4 cursos») y, si alguno lo ha logrado, cuántos grupos han desbloqueado su premio, **sin decir cuáles**; las cifras de un grupo solo se ven si la persona lo elige («Mira cómo va tu curso», con todos los grupos de la entidad en el orden de su plantilla) o llega con `?grupo=`, y **nunca dos a la vez**; la elección no se guarda ni se mide. «Faltan N aportaciones para «{premio}»» y «Solo faltan N…» solo cuando falta una cuarta parte del reto o menos (en la ficha; la tarjeta y el mensaje de WhatsApp conservan «¡Solo faltan…!»). Un grupo sin nadie dice «Sé quien abra el marcador de {grupo}: elígelo al aportar» y, con la iniciativa cerrada, no invita a aportar (N119). «Aportaciones» sustituye a «familias» en todos los textos del reto; la cuenta no cambia. **Las páginas de marketing** (colegios, clubes) siguen diciendo «familias»: los textos de la landing no cambian sin aprobación (§4).
- **Los sellos del curso son otra cosa que el reto (Sprint 5.27b):** el reto premia a un grupo con lo que él mismo suma; los sellos celebran lo de toda la comunidad. Un reto de grupo desbloqueado sale como un sello más, sin decir qué grupo lo ha conseguido, y se apaga con los retos de la entidad.

## 7. Idiomas (castellano, catalán e inglés)

- Ningún texto visible en el código: todo en `messages/{es,ca,en}.json` con claves semánticas (`checkout.guarantee.title`). Plurales y variables con formato ICU.
- Importes, fechas y números con `Intl` según el idioma (`25,00 €` en `es`/`ca`; `€25.00` en `en`).
- El idioma se elige por URL (`/`, `/ca`, `/en`), con selector visible en la cabecera y el pie, y se recuerda en la cuenta (`User.locale`). **No hay redirección automática por el idioma del navegador ni cookie de idioma**: la misma URL muestra siempre el mismo idioma (SEO, enlaces compartidos y privacidad). Los emails salen en el idioma de la persona.
- El contenido que escribe la entidad (títulos, descripciones) se muestra en su `contentLocale`; puede añadir traducciones opcionales (`translationsJson`).

## 8. Accesibilidad (WCAG 2.2 AA, obligatoria)

- Todo elemento interactivo es accesible con teclado, tiene foco visible (`:focus-visible`) y nombre accesible; las imágenes tienen `alt` (vacío si son decorativas).
- Contraste mínimo 4.5:1 en texto normal y 3:1 en texto grande y componentes; objetivos táctiles de al menos 44×44 px.
- Los estados no se comunican solo con color o emoji: van acompañados de texto.
- Las animaciones respetan `prefers-reduced-motion`. Los errores de formulario se anuncian (`aria-live`) y se asocian al campo.
- Los tests E2E incluyen una comprobación automática con axe (0 incidencias serias o críticas).
- **Lo que axe no ve (decisión del promotor, 2026-12-06):** axe solo detecta una parte de los fallos. En cada pantalla nueva o cambiada, un script de Playwright comprueba además: todo se puede usar **solo con teclado** (orden lógico, foco visible, sin trampas de foco); **zoom al 200 %** y **ancho de 320 px** sin perder contenido ni desplazamiento horizontal; `prefers-reduced-motion` y **alto contraste** (`forced-colors`); y el **árbol de accesibilidad** (lo que leería un lector de pantalla) tiene sentido. La primera medición de toda la aplicación es la SESIÓN Q1; la prueba con personas y lectores de pantalla reales sigue en el 6.1e (P21).

## 9. Tablas del Super-Admin

- Todas las tablas del Super-Admin (`Rendimiento por centro`, `Top 10 iniciativas`, `Listado global de iniciativas` e `Iniciativas en la ficha 360º`) se **ordenan de mayor a menor y viceversa (`↕`) al pulsar el título de cualquier columna**.
- Las tablas de iniciativas incluyen siempre la columna `💛 Aportaciones`.
- La tabla `Rendimiento por centro` incluye siempre `Cerradas (Año / Hist.)` y `Comercios (Act. / Hist.)`.
