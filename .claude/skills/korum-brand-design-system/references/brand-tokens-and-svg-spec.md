# Especificación Técnica de Tokens Visuales y Geometría SVG · KORUM Brand System v8.5

> **Decisiones del promotor desde el 2026-11-17, pendientes de construir salvo las que ya dicen que están construidas.** **Las rifas se retiraron** (papeletas, sorteo, acta y ronda extra) en los Sprints 5.12a y 5.12b, y los **vales** llegaron en los Sprints 5.14a a 5.14c. Los activos de rifa se retiraron con ellas y no se crean otros nuevos; el pase de vales se especifica en el Sprint 5.14b. Hasta el sprint indicado, lo que sigue describe lo que el código hace hoy y **no se adelanta la regla nueva**. Lista completa en [CUMPLIMIENTO §8](../../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) (todas, desde la 21: la lista crece con cada validación del promotor y manda sobre este resumen); orden y fichas en el [plan](../../../../docs/PLAN_IMPLEMENTACION_ATOMICO.md).
## Arquitectura visual: propuesta C · «Varsity» (Sprint 5.28; decisiones 271 y 272)

---

## 1. Paleta Cromática Dual Oficial (`Tailwind` + CSS Custom Properties)

| Rol / Capa | Token | Hexadecimal | Uso Estricto |
| :--- | :--- | :--- | :--- |
| **Capa 1 · Sudadera Colegial** | `varsity.navy` | `#101F38` / `#0A1424` | Fondo de escudo bordado, cabecera institucional, wordmark `KORUM` sobre claro y Consola Super-Admin. |
| **Capa 1 · Oro Deportivo Bordado** | `varsity.gold` | `#F59E0B` / `#D97706` | Anillo exterior, laureles, relleno de la letra K colegial y cinta con la palabra KORUM. |
| **Capa 1 · Hilo Marfil** | `varsity.ivory` | `#FDFBF7` | Contorno de la letra K universitaria, fino anillo del parche, ribetes de uniforme y texto en fondos oscuros. |
| **Capa 1 · Hucha de la iniciativa** | `varsity.emerald` | `#047857` / `#10B981` | Check de firma mancomunada, hucha `WLT-ESC-XXX`, certificados IRPF y validación QR. |
| **Superficies claras** | `varsity.line` / `varsity.sand` / `varsity.track` | `#E5DECD` / `#F6F1E4` / `#EFE9DA` | Línea de las tarjetas; arena de las cabeceras de tarjeta y del pie; carril de la barra de progreso. |
| **Fondo** | `patio.cream` (nombre heredado) | `#FDFBF7` | Fondo marfil liso de toda la aplicación (antes, papel crema `#FFFDF8` con puntos). |
| **Tinta Roja Escolar** | `patio.stamp` | `#DC2626` / `#FF5A43` | Solo los sellos entintados de mérito (`.korum-stamp-badge`). |
| **Líneas** | `patio.rule` (nombre heredado) | `#E5DECD` / `#D9D0BB` | Bordes y separadores cálidos (antes, la pauta del cuaderno). |
| **Texto** | `ink` / `ink-soft` | `#1E293B` / `#4B5873` | Texto principal y secundario: AA sobre marfil, arena y blanco. |

La barra de progreso es siempre **oro** (`varsity.gold`) sobre `varsity.track`; el esmeralda queda para «hecho» y «verificado» (elección del promotor, 2026-12-18).

---

## 2. Tipografía Oficial: Separación de Roles

1. **Tipografía Colegial Universitaria (*Collegiate Slab Serif* con doble perfil en marca):**
   - Empleada en el isotipo e imagotipo `KORUM` para dotar de presencia, tradición y solvencia de centro educativo de primer nivel (*Stanford / Yale / Santa Isabel*).
2. **`.font-corp` (`Plus Jakarta Sans`, pesos `700` y `800`, `letter-spacing: -0.02em` en títulos / `tabular-nums`):**
   - Uso obligatorio en: Subtítulos institucionales, importes monetarios en euros, barras de custodia Escrow, Pizarra TCO, Checkout, tablas BI y documentos fiscales/legales.
3. **`.font-joy` (`Fredoka`, pesos `600` y `700`):**
   - Uso exclusivo en: Títulos emocionales de campañas familiares en el patio, nombres de retos de los alumnos y celebraciones de logros.
4. **Cuerpo y Datos (`Plus Jakarta Sans`, pesos `400`, `500`, `600`):**
   - Uso universal en descripciones, formularios, etiquetas y ayudas contextuales.

---

## 3. Clases CSS (`src/app/globals.css`, sin JavaScript)

- **`.korum-card`** (y `.korum-notebook-sheet`, su nombre heredado): tarjeta blanca, borde `1px #E5DECD`, radio de 16 px y sombra suave. **`.korum-card-accent`**: filo superior de 5 px en oro, para «lo que toca».
- **`.korum-navy-block`** (bloque marino con texto marfil) y **`.korum-gold-rule`** (doble filete dorado de 7 px).
- **`.korum-section-title`**: título de sección con la barra dorada de 5 px a la izquierda.
- **`.korum-flag`** / **`.korum-flag-navy`**: banderín de categoría con la punta recortada (en alto contraste, sin recorte y con borde).
- **`.korum-trust-vault`**: superficie de dinero y firmas, blanca, con la línea cálida y el filo superior marino de 4 px; `tabular-nums`.
- **`.tactile-btn`** (oro, texto marino, relieve de 3 px que cede al pulsar), **`.korum-btn-outline`** (borde marino sobre blanco) y **`.korum-btn-navy`** (marino relleno): 44 px de alto como mínimo, radio de 10 px.
- **`.korum-steps`**: la pista de pasos de `StepTrack` (nombres alternos en el móvil, todos debajo desde 640 px).
- **`.korum-stamp-badge`**: sello de goma escolar entintado con borde discontinuo (`2px dashed #DC2626`) y rotación orgánica (`-2deg`). Se queda (decisión 272).
- **`.die-cut-sticker`**: desde el Sprint 5.28, placa plana con borde dorado de 1,5 px, sin giro (retos, medallas y Matching 2x).
- **`.korum-paper-dots`** y **`.korum-court-grid`**: desde el Sprint 5.28, solo el fondo marfil liso (se retiran al rehacer cada pantalla).

---

## 4. Geometría Vectorial del Isotipo: *"Parche Varsity Heritage"* (`viewBox="0 0 100 100"`)

Se dibuja a partir de la lámina de referencia `docs/brand/korum-logo.jpg` (componente `KorumMark`):

- **Base de parche redondo:** círculo de radio 46 relleno con paño azul marino de sudadera pesada (`#101F38`).
- **Anillos:** anillo exterior de oro deportivo (`#F59E0B`, trazo ≈ 4) y, por dentro, un fino anillo marfil (`#FDFBF7`, trazo ≈ 1,2) con una separación de azul marino.
- **Pespunte bordado de aguja:** línea discontinua (`stroke-dasharray="3.5, 2"`) en oro oscuro (`#D97706`) pegada al borde interior del anillo exterior. Es solo decoración: se omite por debajo de 24 px.
- **Laureles:** dos ramas simétricas de 6 a 7 hojas (oro `#F59E0B` y marfil alternados) que abrazan la K por los lados.
- **Letra 'K' universitaria:** serifa plana gruesa (*Collegiate Slab Serif*) **rellena de oro** (`#F59E0B`) con **contorno marfil** (`#FDFBF7`, trazo ≈ 2,5) y una sombra de hilo (`#D97706`) a la derecha.
- **Cinta inferior:** cinta curva dorada con la palabra `KORUM` en azul marino. **Sin año y sin subtítulo** (ver `SKILL.md` §1 y §5).
- **Tamaños:** funciona legible desde 16 px (favicon): por debajo de 32 px se simplifica a círculo + K + anillo (sin laureles ni cinta).
