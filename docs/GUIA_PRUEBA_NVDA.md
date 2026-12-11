# Guía para escuchar KORUM con un lector de pantalla (NVDA)

> **Para quién:** el promotor, sin conocimientos técnicos. **Cuánto tarda:** unos 15 minutos (más 5 la primera vez, para instalar NVDA).
> **Para qué:** oír cómo «lee» KORUM una persona ciega o con poca visión, en la portada y en un pago. Las pruebas automáticas ya revisan mucho
> (SESIÓN Q1), pero solo una persona nota si lo que se oye **tiene sentido**. No sustituye a la prueba con personas usuarias reales y lectores de
> pantalla en el móvil (Sprint 6.1e).
> **Hecha en la SESIÓN Q1 (2026-12-11)**, con los comandos de la guía oficial de NVDA 2026.3.2.

## 1. Antes de empezar (solo la primera vez)

1. Descarga NVDA, gratuito, desde su página oficial: <https://www.nvaccess.org/download>. Instálalo con las opciones que vienen marcadas, **incluida** la de crear el acceso directo del escritorio (es lo que permite arrancarlo con el teclado).
2. Usa **Chrome o Edge**, con unos auriculares o el volumen a un nivel cómodo.
3. Pide a Claude, en una sesión: «arranca la aplicación para la prueba con NVDA». Te dirá la dirección que debes abrir (normalmente `http://localhost:3100`).

## 2. Las teclas que vas a usar

La **tecla NVDA** es **Insert** (en un portátil sin Insert, se puede activar Bloq Mayús como tecla NVDA en sus opciones).

| Para… | Pulsa |
| :--- | :--- |
| Arrancar NVDA | `Control + Alt + N` |
| Callarlo un momento | `Control` |
| Que lea todo desde donde estás | `NVDA + flecha abajo` |
| Ir al siguiente título / al anterior | `H` / `Mayúsculas + H` |
| Ir al título principal | `1` |
| Ir a la siguiente zona (cabecera, contenido, pie) | `D` |
| Siguiente botón / enlace / campo de formulario | `B` / `K` / `F` |
| Siguiente casilla | `X` |
| Lista de todos los títulos, enlaces o zonas | `NVDA + F7` |
| Pasar al siguiente elemento que se puede usar | `Tab` (y `Mayúsculas + Tab` para volver) |
| Marcar una casilla o pulsar un botón | `Espacio` o `Intro` |
| Cambiar entre leer la página y escribir en un campo | `NVDA + Espacio` (NVDA suele cambiar solo al entrar en un campo) |
| Ver en pantalla lo que dice NVDA | Menú de NVDA (`NVDA + N`) → Herramientas → **Visor de voz** |
| Salir de NVDA | `NVDA + Q` y después `Intro` |

**Consejo:** abre el **Visor de voz** al empezar. Así puedes leer lo que dice NVDA y copiar una frase concreta si algo te suena raro.

## 3. Prueba 1 · La portada (unos 5 minutos)

1. Arranca NVDA y abre la dirección que te dio Claude.
2. Pulsa `1`. Deberías oír algo parecido a: «Donde las buenas ideas de tu colegio o club suman y se hacen realidad, título nivel 1».
3. Pulsa `H` varias veces. Deberías oír, en este orden, algo parecido a: «Encuentra tu colegio o club», «Cómo funciona, en 4 pasos» (con sus cuatro pasos), «¿Cuánto hay que reunir?», «Pensado para cada comunidad», «Cómo se trata el dinero» y «Empieza hoy, sin coste de alta».
4. Pulsa `NVDA + F7`, elige «Puntos de referencia» (zonas) y comprueba que hay cabecera («banner»), contenido principal («main») y pie. Cierra con `Escape`.
5. Vuelve arriba con `Control + Inicio` y pulsa `Tab` unas 10 veces. La primera parada debe ser **«Saltar al contenido»**; después, en la versión de demostración, los tres enlaces de su barra superior («Familias», «Panel de la entidad» y «Consola», que no existen en la versión real) y luego los enlaces de la cabecera y los idiomas. Pulsa `Intro` en «Saltar al contenido» y comprueba que lo siguiente que oyes es ya el contenido, no la cabecera otra vez.

**Anota** cualquier cosa que suene confusa, repetida o en otro idioma (por ejemplo, un emoji que lea con un nombre extraño).

## 4. Prueba 2 · Un pago, hasta el botón de pagar (unos 10 minutos)

No se cobra nada: es la versión de demostración, con cobros simulados.

1. Abre la portada del colegio de ejemplo (añade `/cervantes` a la dirección) y pulsa `H` hasta oír algo parecido a «Abrir la ficha de Climatización Sostenible…, título nivel 3». Pulsa `K` para llegar a su enlace y `Intro`.
2. En la ficha, pulsa `K` hasta el enlace «Aportar a esta iniciativa» y `Intro`. Se abre la **ventana del pago**: deberías oír su título («Climatización Sostenible: Ventiladores de Techo en Primaria», diálogo).
3. Recorre la ventana con `Tab` y comprueba que oyes, en este orden y con su nombre (entre medias también oirás otras paradas, y es normal: al principio, la pestaña «Soy familia o vecino», que se cambia a «Soy comercio local» con las flechas; después de la aportación voluntaria, el botón «Elegir otro importe para mi aportación voluntaria»; y después de la casilla de las condiciones, los botones «las condiciones» y «Cómo usamos tus datos», que abren su resumen):
   - «Cerrar el pago», botón;
   - «Elige tu aportación», con los importes **10,00 €**, **25,00 € sugerido** (marcado) y **50,00 €** (se cambia con las flechas) y el campo «Otro importe (€)»;
   - «¿A qué curso sumamos tu participación en el reto?», un desplegable;
   - la casilla «Apoyar a KORUM con una aportación voluntaria», **sin marcar**;
   - el campo «Tu email para enviarte al instante tu recibo o tus entradas QR»;
   - las casillas «Quiero mi certificado fiscal» y «He leído y acepto las condiciones»;
   - los botones «Pagar 25,00 € con Bizum» y «Tarjeta, Apple Pay o Google Pay».
4. **Error a propósito:** sin escribir el email, pulsa «Pagar… con Bizum». NVDA debe decir qué falta (por ejemplo, el email) y llevarte a ese campo. Escribe un email inventado y vuelve a intentarlo sin marcar la casilla de las condiciones: debe avisarte de la casilla.
5. Pulsa `Escape`: la ventana se cierra y vuelves a la ficha, sin pagar.

**Anota** si en algún momento no sabías dónde estabas, si un importe se leía mal (por ejemplo, «veinticinco coma cero cero euros» está bien; números sueltos, no) o si alguna casilla no decía si estaba marcada.

## 5. Qué hacer con lo que encuentres

Díselo a Claude tal cual, por ejemplo: «En el pago, después del email NVDA dijo “casilla no marcada” sin decir de qué». Claude lo comprobará y lo anotará en el [registro de deuda](REGISTRO_DEUDA_Y_PUNTOS_ABIERTOS.md) con su sprint, o lo arreglará si es pequeño.
