# Tabla única de plazos de conservación

> **Documento:** `tabla-de-plazos` (interno) · **Versión:** 2026-12-13 · **Estado:** VALIDADO por el promotor (2026-11-18; quién hizo algo en las filas que se conservan, el 2026-12-13, Sprint 5.11c, N45; sin el proveedor de facturación, que KORUM no usa porque envía ella misma sus facturas a la Agencia Tributaria, el 2026-12-12, decisión 247, Sprint 5.23; la baja que espera a quedar a 0 y lo que se conserva para reclamar una deuda, el 2026-12-06, Sprint 5.20c3b, decisiones 197 y 216; las tres filas de los textos legales aceptados y su archivo, el 2026-11-21, con la política de privacidad §3.3, §3.9 y §8, Sprint 5.10a) · **Idioma:** castellano
> **Qué es:** la lista completa de cuánto tiempo se guarda cada dato personal en KORUM, qué pasa cuando vence su plazo y si la aplicación ya lo hace. **Manda sobre cualquier otro documento que hable de plazos:** [CUMPLIMIENTO §6](../CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md) la resume y remite aquí, la [política de privacidad §8](politica-de-privacidad.md) es su versión para el público y el código la aplica (`src/core/privacy/retention-policy.ts`).
> **Quién la valida:** el promotor (decisión 41). No se publica: es un documento interno que se enseña a la Agencia Española de Protección de Datos si lo pide, y a una entidad que lo solicite al amparo de su [contrato de encargo](contrato-de-encargo.md).

---

## 1. Cómo leerla

- **Dato:** qué se guarda, con palabras de la calle. Los nombres técnicos van en el [glosario de la evaluación de impacto](evaluacion-de-impacto.md).
- **Responde:** **KORUM** si es responsable del dato; **Entidad** si lo es la entidad y KORUM lo guarda por su cuenta, como encargado ([reparto de CUMPLIMIENTO §5.1](../CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md)). Si aparecen las dos, la fila dice qué parte es de cada una.
- **Plazo:** cuánto tiempo se guarda el dato de forma que identifique a alguien.
- **Después:** qué pasa al vencer. *Borrado* es que la fila o el fichero desaparece. *Se anonimiza* o *se vacía* es que la fila sigue (porque sostiene una cuenta, un recuento o un apunte contable) pero ya no dice de quién es.
- **Estado:**
  - **Hecho** quiere decir que la aplicación ya lo borra o lo anonimiza sola.
  - **Sprint X** quiere decir que todavía no: está decidido y lo construye ese sprint del [plan](../PLAN_IMPLEMENTACION_ATOMICO.md). La nota entre paréntesis cuenta qué hace hoy la aplicación.

## 2. Las cinco reglas de las que salen los plazos

1. **Lo que mueve dinero o lleva firma se guarda 6 años desde el cierre del ejercicio.** Es el plazo del Código de Comercio (art. 30) para los libros y justificantes: 6 años desde el último apunte de los libros, que en la práctica es el cierre del ejercicio. Hay otros dos plazos legales más cortos: 4 años de prescripción tributaria (Ley General Tributaria, art. 66) y 5 de las acciones personales (Código Civil, art. 1964.2). **Se aplica el más largo, 6 años, para no tener que distinguir.** Se cuenta por años naturales: un dato de 2026 vence el 1 de enero de 2033.
2. **Lo que no se puede borrar, se anonimiza.** El libro mayor (el registro contable de cada movimiento de dinero) y el registro de auditoría no admiten cambios ni borrados: lo impide la propia base de datos. Al vencer el plazo se quita lo personal y quedan los importes y las fechas, sin nadie detrás.
3. **El texto libre que escribe una persona dura poco.** Un mensaje puede contar más de lo que parece. Se guarda lo justo para atenderlo: 1 o 2 años.
4. **Lo que solo sirve para comparar dura 12 meses.** Los códigos seudónimos de la conexión y la huella del navegador, y los rastros de seguridad.
5. **Lo que no llegó a ser nada se borra pronto.** Un pago que no se completó o una invitación que nadie aceptó: 30 días. Un alta que nunca verificó su email: 7 días.

Un dato que alguien necesita para defenderse en una reclamación ya abierta se conserva, bloqueado, hasta que la reclamación termine, aunque su plazo haya vencido (RGPD, art. 17.3.e).

## 3. La tabla

### 3.1 Dinero, contabilidad y facturas

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Registro contable de cada movimiento de dinero (el libro mayor) | KORUM | 6 años desde el cierre del ejercicio | No se borra ni se puede cambiar. No lleva nombre ni email. Algunos apuntes llevan el identificador de una cuenta: siguen unidos a ella mientras exista y quedan sin nadie detrás cuando se suprime | Hecho |
| Caso de un contracargo en revisión (Sprint 5.19b): importes, resultado, motivo de la lista y explicación que KORUM envía a la entidad, y quién lo cerró | KORUM | 6 años desde el cierre del ejercicio en que se cierra, como el libro mayor | No se borra ni se puede cambiar (lo impide la base de datos): es el justificante de un asiento. No lleva datos de quien pagó. La explicación rechaza emails, teléfonos, cuentas, IBAN, DNI/NIE y enlaces, y el formulario pide no incluir datos de nadie (un nombre no se detecta solo: es responsabilidad de quien la escribe) | Hecho |
| Aportaciones y compras: email, grupo elegido, importe, medio de pago (sin sus números) y número de pedido | KORUM | 6 años desde el cierre del ejercicio | Se quitan los emails y la aportación deja de estar unida a la cuenta de la persona, si la hizo con una. Quedan el importe, la fecha y el grupo, sin nadie detrás. Los cobros de una aportación mensual siguen unidos a la cuenta mientras exista (apartado 3.11) | Hecho (la separación de la cuenta, desde el Sprint 5.10b) |
| Avisos automáticos que PAYCOMET envía con cada cobro | KORUM | 6 años desde el cierre del ejercicio | Borrado | Hecho |
| Avisos de pago rechazados porque su firma no era válida | KORUM | 90 días | Borrado | Hecho |
| Facturas emitidas por KORUM (destinatario, concepto, importes) y su PDF | KORUM | 6 años desde el cierre del ejercicio | Se vacían el nombre, el NIF y el domicilio del destinatario (el PDF no se guarda: se genera al descargarlo y desde entonces dice que esos datos ya no se conservan). Quedan el número, los importes y la huella, para no romper la cadena de facturas. Una factura simplificada no lleva datos de quien compra | Sprint 5.20b (hecho, 2026-12-03) |
| Liquidación de una campaña o del Fondo de actividades: importes, cuenta destino de la entidad, quién la pidió y quién la firmó | Entidad (las firmas) y KORUM (el pago) | 6 años desde el cierre del ejercicio | No se suprime a petición (RGPD, art. 17.3.b y e): es el justificante de una salida de dinero firmada. Las firmas no se pueden cambiar: siguen unidas a la cuenta de quien firmó mientras exista y quedan sin nadie detrás cuando se suprime. Lo mismo vale para quién pidió la liquidación | Hecho |
| Destino escrito del Fondo de actividades y su justificante | Entidad | Como la liquidación | No se puede cambiar ni borrar: forma parte de lo firmado. Por eso no debe llevar datos personales ([contrato de encargo](contrato-de-encargo.md), cláusula 5) | Hecho |
| Condiciones económicas que aceptó quien publicó una campaña, un evento o una venta de vales (tarifa, importes, quién y cuándo), y el texto público de una campaña que recaudaba tal como estaba antes de cada cambio (Sprint 5.18) | Entidad (lo aceptado y sus textos) y KORUM (el registro) | 6 años desde el cierre del ejercicio | No se puede cambiar ni borrar antes (lo impide la base de datos): es la prueba de lo aceptado y de lo que leyó quien aportó, para una reclamación o un contracargo. Quien aceptó queda unido a su cuenta mientras exista | Hecho |
| Justificante de una liquidación (factura, proforma, albarán u otro; opcional desde el Sprint 5.19), subido y no adjuntado a ninguna liquidación, o que deja de estarlo porque se quita o se sustituye mientras espera firmas (30 días desde entonces) | Entidad | 30 días | Borrado | Hecho (lo que se quita o se sustituye, Sprint 5.19) |
| Justificante adjunto a una liquidación (factura, proforma, albarán u otro) | Entidad | 6 años desde el cierre del ejercicio en que se adjunta | Borrado | Hecho (Sprint 5.10b; las ya adjuntas se pasaron al 1 de enero siguiente) |
| Justificante del destino de una campaña al 0 % (presupuesto, reserva o carta de la ONG) de una campaña que no llega a publicarse (retirada, rechazada o descartada) | Entidad | 30 días desde que se sube; si se envía a revisión, hasta 30 días después de su plazo, y otros 30 si la aprobación no se pudo publicar | Borrado | Hecho (Sprint 5.18a3) |
| Justificante del destino de una campaña al 0 % que se publica | Entidad | 6 años desde el cierre del ejercicio en que se publica | Borrado: es parte del expediente de la campaña y de lo que se comprueba al liquidarla | Hecho (Sprint 5.18a3) |
| Revisión de una campaña al 0 % por KORUM: lo enviado (título, descripción, premio del reto, categoría, meta y destino declarado), el compromiso de quien firma con la versión de las condiciones que aceptó, la decisión, su motivo y la nota de KORUM | Entidad (lo enviado) y KORUM (la decisión) | Mientras exista la campaña, como el resto de sus textos | No se suprime a petición mientras la campaña exista: es la prueba de por qué tiene 0 % de comisión. No debe llevar datos personales: a quién se paga es una empresa, un albergue o una ONG, nunca una familia, y la nota de KORUM no nombra a nadie (motivo «Señala a una persona o a un menor concreto») | Hecho (Sprint 5.18a3) |
| Datos de pago de un proveedor (titular, IBAN y NIF, cifrados) | Entidad | No se recogen: desde el Sprint 5.19 no existe la opción de pagar a un proveedor (solo hubo datos de prueba con el simulador) | — | Hecho en el Sprint 5.19 |
| Códigos de un solo uso para firmar (enlace y clave) | KORUM | 7 días después de usarse, caducar o anularse | Borrado | Hecho |
| Código seudónimo de la conexión guardado con cada firma | KORUM | 12 meses | Se vacía; la firma se conserva | Hecho |

### 3.2 Donativos con certificado fiscal

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| NIF (cifrado), nombre y provincia de quien pide certificado, unidos a su donativo | Entidad | 6 años desde el cierre del ejercicio del donativo, que desde el Sprint 5.22a es el del año en que la campaña se consigue (decisión 28) | Borrado. Quedan el importe y la fecha | Hecho |
| Los mismos datos, si la persona suprime su cuenta antes | Entidad | Se conservan hasta su plazo, porque la entidad debe poder acreditar el donativo (RGPD, art. 17.3.b). Los de una donación que no da derecho a certificado se borran en el acto, salvo los de un contracargo aún en disputa, que vuelve a contar si se gana (N36); si la disputa se pierde, o la donación se devuelve, la tarea de purga los borra entonces | Como la fila anterior | Hecho |
| NIF, provincia y código postal guardados en la cuenta para no volver a escribirlos | KORUM | Mientras exista la cuenta | Borrado al suprimirla | Hecho |
| Certificado fiscal y justificante de aportación | Entidad | No se guardan como fichero: se generan cada vez a partir de los datos anteriores | Dejan de poder generarse con el NIF cuando este se borra | Hecho |
| Fichero del Modelo 182 | Entidad | No se guarda en KORUM: se genera cuando una persona firmante lo descarga | — | Hecho |
| Lo declarado en cada fichero del Modelo 182, para preparar una complementaria: por donante, el código seudónimo de su NIF (HMAC) y el importe; con el número de justificante y el tipo de declaración | Entidad | 6 años desde el cierre del ejercicio declarado | Borrado | Hecho (5.22a) |

### 3.3 Cuentas y acceso

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Enlace «No he sido yo» que recibe el email antiguo al cambiar el email de una cuenta (solo su huella, el email anterior y el nuevo) | KORUM | 14 días o hasta que se usa | Borrado en la tarea semanal siguiente | Hecho (Sprint 5.10b) |
| Cuenta: nombre, email, idioma y fecha de la última actividad | KORUM | Mientras la persona la use | Con 3 años sin actividad se le avisa por email; si no vuelve en 30 días, la cuenta se suprime (apartado 5). No se aplica a quien firma por una entidad ni a quien tiene una aportación mensual en marcha | Hecho |
| Alta que nunca verificó su email | KORUM | 7 días | Borrado, con la entidad que se creó con ella si nadie la llegó a usar | Hecho (Sprint 5.10b) |
| Cuenta creada al invitar a alguien a firmar, que nunca aceptó (el nombre y el email los escribió otra persona) | Entidad | 30 días sin invitación abierta | Borrado | Hecho |
| Sesiones abiertas, con el código seudónimo de la conexión y el tipo de navegador | KORUM | 30 días desde la última visita | Borrado | Hecho |
| Enlaces y códigos de acceso por email | KORUM | Hasta que caducan: minutos, y 72 horas las invitaciones a firmar | Borrado en la tarea semanal siguiente | Hecho |
| Contraseña (solo su huella), verificación en dos pasos y llaves de acceso | KORUM | Mientras exista la cuenta o hasta que la persona las quite | Borrado | Hecho |
| Contadores que frenan los abusos (por ejemplo, demasiados intentos de entrar), ligados a un código seudónimo de la conexión | KORUM | Entre 1 minuto y 24 horas, según el límite | Borrado diario | Hecho |
| Consentimientos (quién, para qué, cuándo y con qué versión del texto) | KORUM | Mientras estén vigentes y 3 años más | Borrado | Hecho |
| Aceptación de las condiciones de uso al crear la cuenta (versión, idioma y fecha) | KORUM | Mientras exista la cuenta | Al suprimirse la cuenta queda sin nadie detrás, como la versión de la aportación mensual | Hecho (Sprint 5.10a) |
| Aceptación de las condiciones en cada pago (la casilla: qué texto, versión, idioma y fecha, con su pago) | KORUM | Lo mismo que el pago: a los 6 años desde el cierre del ejercicio deja de estar unida a la cuenta, con su pago | Queda sin cuenta detrás; el pago la identifica | Hecho (Sprint 5.15) |
| Solicitudes de derechos (tipo, fechas, resultado, notas de quien la atiende y un código seudónimo del email) | KORUM | 3 años desde que se cierran | Borrado | Hecho (Sprint 5.10b) |

Los 3 años de las dos últimas filas son el plazo en que prescriben las infracciones más graves de la normativa de protección de datos (LOPDGDD, art. 72): durante ese tiempo KORUM tiene que poder demostrar que pidió el permiso y que atendió la solicitud.

### 3.4 Buzón de ideas

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Quién propuso una idea y quién la firmó (email, cuenta y dispositivo) | KORUM | Mientras dure la idea y 1 año más | Se anonimiza. El recuento de firmas no cambia | Hecho |
| Título de la idea, categoría y número de firmas | Entidad | Mientras la entidad esté en KORUM | Se conserva sin autor: es el historial del buzón de la entidad | Hecho |
| Descripción de la idea (texto libre de la familia) | Entidad | Mientras dure la idea y 1 año más | Se vacía | Hecho (Sprint 5.10b) |
| Mensajes de la familia en la conversación de una idea | Entidad | Mientras dure la idea y 1 año más, o hasta que la persona suprima su cuenta | Borrado | Hecho |
| Respuestas de la entidad en esa conversación | Entidad | Como los mensajes de la familia | Borrado: sin la pregunta no se entienden y pueden aludir a una familia | Hecho (Sprint 5.10b; también al suprimir la cuenta de quien propuso la idea) |
| Dispositivo reconocido por la cookie del buzón y las cuentas vistas en él | KORUM | 13 meses sin usarse (lo que dura la cookie) | Borrado | Hecho |
| Código seudónimo de la conexión, en cada firma | KORUM | 12 meses | Se vacía | Hecho |
| Huella del navegador, solo con consentimiento | KORUM | 12 meses sin usarse el dispositivo en el buzón, o hasta que la persona retire el consentimiento | Se vacía | Hecho |
| Marca que impide firmar dos veces la misma idea a quien suprimió su cuenta | KORUM | Mientras dure la idea y 1 año más | Se sustituye por una marca sin relación con nadie | Hecho |

### 3.5 Soporte y comunicaciones

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Consulta a KORUM: email, asunto, mensaje y la conversación que sigue (respuestas y, de una familia, lo que escribe después) | KORUM | 2 años desde la **última** vez que se resuelve (la familia puede reabrirla durante 14 días); si nunca se resuelve, desde que se abre y sin ningún mensaje desde entonces. O hasta que la persona suprima su cuenta | Se vacían el email y los textos. Quedan el código, el tema y las fechas, para las estadísticas | Hecho (la conversación, Sprint 5.24a) |
| Consulta a la entidad sobre una campaña, un evento o una imagen, su conversación y, si la familia denuncia una respuesta, el motivo y lo que decide KORUM | Entidad (KORUM, la denuncia) | Igual | Igual | Hecho (Sprint 5.24a) |
| Consulta que una persona firmante escribe a KORUM en nombre de su entidad | KORUM | 2 años. Si esa persona suprime su cuenta se quita su email y el texto se conserva: es de la entidad | Se vacía | Hecho |
| Adjunto (PDF o imagen) de un mensaje de una entidad a KORUM, como lo que acredita un pago disputado | KORUM | Como el texto de su mensaje: 2 años; si no se llega a enviar con un mensaje, 30 días desde que se sube | Borrado | Hecho (Sprint 5.20c3d) |
| Emails enviados: destinatario y contenido | KORUM (la entidad, en los que KORUM envía en su nombre) | 12 meses | Se vacían. Queda constancia de que se envió | Hecho |
| Texto de un email directo de KORUM a una entidad | KORUM | 12 meses | Se borra (queda en la auditoría que se envió, su longitud y a cuántas personas) | Hecho (Sprint 5.10c) |

### 3.6 Entradas, vales y portería

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Entrada o vale: email de quien compró y código QR | KORUM | Como su compra: 6 años desde el cierre del ejercicio | Se quita el email | Hecho para entradas y vales (el pase de vales existe desde el Sprint 5.14a y la supresión y la purga lo tratan como el de una entrada) |
| Lecturas de la portería (qué entrada, cuándo y si se admitió) y canjes de vales | Entidad | 1 año desde que se liquida el evento o la venta | Borrado | Hecho para entradas y vales (Sprints 5.13 y 5.14c: el borrado de los canjes y de las sesiones del puesto al año de liquidarse la venta está probado; en una venta de vales, además, solo cuando sus vales ya han caducado, y nunca una sesión que aún vale) |
| Nombre que un voluntario da a su móvil | Entidad | 90 días desde que caduca su sesión de portería | Se vacía | Hecho |
| Sesión de portería o del puesto de vales de un móvil (sin datos de la persona) | Entidad | Como las lecturas | Borrado | Hecho (Sprints 5.13 y 5.14c) |

### 3.7 Votación de un proyecto más pequeño

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Email copiado en el voto | KORUM | 1 año desde que se cierra la votación, o hasta que la persona suprima su cuenta | Se anonimiza. El voto y el recuento se conservan | Hecho |
| Quién lanzó la votación (una persona firmante) | Entidad | Como el registro de auditoría (apartado 3.10) | Se desvincula de la cuenta | Hecho (Sprint 5.10b) |
| Relación entre el voto y la aportación desde la que se votó | KORUM | Mientras la aportación conserve su email (6 años desde el cierre del ejercicio) | Se suelta. Sirve para poder demostrar qué eligió cada persona si reclama su dinero | Hecho (Sprint 5.17) |

### 3.8 Comercios

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Comercio que empezó un pago y no lo completó (contacto con dirección y web, NIF cifrado, datos de factura y la aceptación de las condiciones de ese pago) | KORUM | 30 días | Borrado, con su cobro fallido y esa aceptación (Sprint 5.16b) | Hecho |
| Contacto de un comercio con patrocinio (persona, teléfono, email, dirección y web) | KORUM, y la entidad desde que lo recibe | Mientras dure su distintivo y 1 año más (cada año, por su fila); el de uno no admitido o devuelto, 1 año desde ese día | Se vacía | Hecho (Sprint 5.16c) |
| Contacto de un comercio que dona | KORUM, y la entidad desde que lo recibe | 5 años desde su última donación (decisión 52), contada por su NIF en la entidad | Se vacía | Hecho (Sprint 5.16c) |
| Datos de facturación del comercio (razón social, NIF cifrado y domicilio fiscal) | KORUM | 6 años desde el cierre del ejercicio de su último cobro, contado por su NIF en la entidad | Se vacían (las facturas guardan su propia copia) | Hecho (Sprint 5.16c) |
| Factura de la entidad al comercio en publicidad (PDF que sube la entidad, decisión 120) | La entidad, que la emite; KORUM la guarda para enviársela al comercio | 6 años desde el cierre del ejercicio del cobro | El fichero se borra | Hecho (Sprint 5.16c) |
| Baja de los emails de renovación (fecha) | KORUM | Mientras exista la fila del comercio | Se conserva con ella: es lo que impide volver a escribirle | Hecho (Sprint 5.16c) |
| Logotipo y ventaja publicados | Entidad | Mientras dure su distintivo | Dejan de mostrarse; el fichero del logotipo se borra un mes después, cuando ya no puede renovar con su enlace | Hecho (Sprint 5.24a) |

Los datos de un comercio que es una sociedad no son datos personales. Sí lo son los de un autónomo y los de la persona de contacto, y por eso tienen plazo.

### 3.9 Entidades, personas firmantes y documentos

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Cargo de una persona firmante (quién firma y con qué cargo) | Entidad | Mientras lo ocupa | Se da de baja al relevarla. Sus firmas se conservan (apartado 3.1) | Hecho |
| Email y móvil de contacto que dio en el alta quien lleva la gestión principal | KORUM | Mientras ocupa el cargo | En el relevo, el email pasa a ser el de la persona nueva y el móvil se borra | Hecho |
| Historial de relevos (quién propuso, quién salió y quién entró) | Entidad | 6 años desde el cierre del ejercicio | Se desvincula de las cuentas y se vacía el nombre escrito de la persona invitada. Ese nombre se anonimiza antes si la persona suprime su cuenta | Hecho (Sprint 5.10b) |
| Fichero subido directamente al almacén y aún sin confirmar (fotos de un logro y justificante de una liquidación), con su permiso: entidad, uso, quién lo pidió, tipo, tamaño y extensión del nombre (nunca el nombre) | KORUM | El permiso vale 30 minutos; al confirmarse, el fichero sale de la zona de espera y pasa a su sitio con el plazo que le toque en esta tabla. Lo que queda, un día después de caducar el permiso | Borrado del fichero y del permiso en la purga semanal | Hecho (Sprint 5.11b) |
| Documentación del titular, incluido el documento de identidad de quien representa a la entidad | KORUM | Mientras la entidad esté en KORUM y 6 años más. El documento que se sustituye por otro, 6 años desde que se sustituye | Se borra el fichero. La fila que queda (tipo y fechas, que la base no deja borrar) deja de estar unida a una cuenta: quién lo subió y de quién era el documento de identidad (Sprint 5.11c, N45) | Hecho |
| Aceptación por la entidad de sus condiciones y del contrato de encargo en el alta (quién la aceptó, versión, idioma y fecha) | KORUM | Mientras la entidad esté en KORUM y 6 años más: es la prueba del contrato | Borrado. Si antes se suprime la cuenta de quien la aceptó, queda sin nadie detrás. Si el alta nunca se verificó, se borra con ella a los 7 días | Hecho (Sprint 5.10a el registro, 5.10b el borrado con el alta sin verificar y 5.10d el borrado a los 6 años del cierre, que la base solo deja hacer entonces) |
| Archivo de las versiones publicadas de los textos legales (texto, huella, fechas y qué cambia; sin datos personales: quién publicó cada versión consta en el registro de auditoría, con su plazo) | KORUM | Siempre: es lo que aceptó cada persona y cada entidad | — | Hecho (Sprint 5.10a) |
| Datos y contenidos de la entidad tras su baja (una suspensión no es una baja: mientras dura, todo se conserva igual) | Entidad | 30 días para descargar una copia, contados desde que termina lo que tenía en marcha y ya no debe nada a KORUM ni tiene contracargos abiertos que se le puedan reclamar («baja operativa», sin plazo máximo; decisión 216); después se cierra el acceso | Se borra o se anonimiza lo que no tenga un plazo legal en esta tabla. De lo que la entidad está obligada a conservar (datos fiscales de sus donantes y su registro de actividad), KORUM guarda una copia bloqueada (guardada sin uso, solo para una reclamación o una autoridad) hasta que vence el plazo que cada uno de esos datos tiene en esta tabla: 6 años desde el cierre del ejercicio. Base: LOPDGDD, art. 33.4, con el bloqueo del art. 32 ([contrato de encargo](contrato-de-encargo.md), cláusula 14) | Hecho (Sprint 5.10d: la tarea diaria `ENTITY_LIFECYCLE` abre los 30 días cuando ya no queda dinero por mover y, pasados, cierra el acceso y borra o anonimiza; la copia bloqueada solo la abre KORUM para una reclamación o una autoridad, 24 horas y anotado. Sprint 5.20c3b: con deuda o contracargos abiertos la baja espera a quedar a 0; mientras tanto, y después hasta el plazo de cada dato, KORUM conserva bloqueado lo necesario para reclamar la deuda o defenderse de una reclamación, RGPD art. 17.3.e) |

| Suspensión de una entidad o de una campaña (motivo, hechos escritos por KORUM, plazo y levantamiento), lo decidido con su dinero y la baja o el cierre de la entidad | KORUM | 6 años desde que se levanta la suspensión o se cierra la entidad, y desde que se cierra o se anula la baja (decisión 103) | Borrado | Hecho (Sprint 5.10d: la base solo deja borrarlo entonces y lo borra `DATA_RETENTION_PURGE`) |

### 3.10 Seguridad y auditoría

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Registro de auditoría de lo que mueve dinero o lleva firma (quién, qué y cuándo) | KORUM, y la entidad en su registro de actividad | 6 años desde el cierre del ejercicio | Se desvincula de la cuenta. La anotación se conserva, sin persona | Hecho (Sprint 5.10b; la base solo deja quitar lo personal) |
| Código seudónimo de la conexión y tipo de navegador de cada anotación del registro | KORUM | 12 meses | Se vacían | Hecho |
| Rastros de seguridad: intentos fallidos de entrar y accesos denegados | KORUM | 12 meses (decisión 35) | Se desvinculan de la cuenta | Hecho (Sprint 5.10b) |
| Accesos del equipo de KORUM a los datos de una entidad | KORUM | 6 años, como el registro | Como el registro. Falta que las búsquedas de la consola que cruzan varias entidades anoten de qué entidad son | Hecho el registro y la separación de la cuenta a los 6 años (Sprint 5.10b); Sprint 5.10c (búsquedas) |
| Aperturas de un documento del titular | KORUM | 6 años, como el registro | Como el registro | Hecho (la separación de la cuenta a los 6 años, Sprint 5.10b) |
| Alertas de operación y lista de tareas pendientes del sistema (llevan, como mucho, el identificador de una cuenta, sin nombre ni email) | KORUM | 12 meses desde que la alerta se resuelve o la tarea termina | Borrado | Hecho (Sprint 5.10b) |
| Sello de cada anotación del registro (número, huella encadenada e identificador de la petición que la escribió; ningún dato nuevo de la persona) y las dos sales con que se huellan la cuenta y la conexión | KORUM | El sello, como la anotación; cada sal, como el dato que huella | La sal de la conexión se borra a la vez que la conexión (12 meses) y la de la persona al desvincularla: la huella que queda ya no permite volver a unir la anotación con nadie | Hecho (Sprint 5.11a) |
| Quién cambió la fecha de un evento, quién pidió o retiró un servicio que KORUM pidió a una entidad y qué persona firmante pagó a KORUM desde el panel (Sprint 5.11c, N45) | KORUM | 6 años desde el cierre del ejercicio en que se hizo (el del servicio, cuando se pagó o se retiró; el del pago, ya resuelto, o desde que se empezó si nunca se terminó) | Se desvinculan de la cuenta. La fila se conserva, sin persona | Hecho (Sprint 5.11c) |
| Quién decidió sobre el dinero en registros que la base no deja cambiar: quién volvió a revisar un contracargo cerrado y quién hizo su transferencia, quién movió una deuda de la entidad (un pago desde el panel, un descuento, una rebaja), quién envió una campaña al 0 % a revisión y quién la decidió, y quién cambió el texto de una campaña ya revisada (Sprint 5.11c, N45) | Entidad (lo suyo) y KORUM (sus decisiones) | Como el registro al que pertenecen: 6 años desde el cierre del ejercicio | Como las firmas de una liquidación (apartado 3.1): siguen unidos a la cuenta mientras exista y quedan sin nadie detrás cuando se suprime (decisión del promotor, 2026-12-13) | Hecho |
| Quién subió un fichero (fotos, justificantes, documentos del titular) ya borrado a su plazo (Sprint 5.11c, N45) | KORUM | Lo que dure el fichero | Se desvincula de la cuenta al borrarse el fichero. La fila del fichero se conserva, sin persona | Hecho (Sprint 5.11c) |
| Quién hizo una acción que ya no guarda su propia columna: cubrir la pasarela de una campaña, cerrarla antes de su fecha, armar el Auto-Impulso, revisar los documentos de una entidad, pedir «descontad toda la deuda», declarar que la entidad puede facturar con IVA, cambiar un ajuste o un secreto de la consola o aceptar un aviso de precios | KORUM | Solo en el registro de auditoría, con su plazo (6 años desde el cierre del ejercicio) | Como el registro | Hecho (Sprint 5.11c: se retiraron las columnas que lo repetían) |
| Enlaces y códigos de un solo uso de los emails que esperan a enviarse (cifrados desde el Sprint 5.11a) | KORUM | Hasta enviarse, cancelarse o fallar (como mucho una hora si no tienen fecha propia) | Se borran del mensaje, también su bloque cifrado | Hecho (Sprint 2.6; cifrados, Sprint 5.11a) |

### 3.11 Mi Hucha (apagada en el lanzamiento)

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Aportación mensual: importe, meses, estado y versión de las condiciones aceptadas | KORUM | Mientras exista la cuenta: es el historial de la persona en *Mi cuenta* | Al suprimirse la cuenta queda sin nadie detrás. Cada cobro mensual es una aportación y sigue su fila del apartado 3.1 | Hecho |
| Identificador de la tarjeta que da PAYCOMET (cifrado) | KORUM | Mientras la aportación esté activa o en pausa (6 meses de pausa como mucho) | Se anula en el acto y se pide a PAYCOMET que la borre; si no responde, se reintenta cada semana | Hecho |

### 3.12 Imágenes públicas

| Dato | Responde | Plazo | Después | Estado |
| :--- | :--- | :--- | :--- | :--- |
| Logotipo, portada, imagen de campaña, fotos de antes y después y logotipo de un comercio | Entidad | Mientras la entidad las tenga publicadas | Al retirarlas dejan de mostrarse y el fichero se borra del almacén; si el borrado falla, la limpieza diaria lo reintenta. La caché pública dura una hora | Hecho (Sprint 5.24a) |
| Imagen en la que una familia reconoce a su hijo o a su hija | Entidad | Se retira en 72 horas como máximo desde que lo pide (o desde que reabre la consulta porque sigue publicada) | La retira la entidad y, si no, KORUM desde la ficha de la entidad. KORUM la recibe por email al momento y la ve en la consola desde que llega; si sigue sin resolver, la tarea diaria abre una alerta a partir de las 24 horas. Si quien la pidió suprime su cuenta antes, la petición se conserva sin su email hasta que se resuelve y entonces se vacían sus textos | Hecho (Sprint 5.24a) |

Las imágenes se publican sin sus datos ocultos (ni fecha, ni lugar, ni dispositivo).

### 3.13 En el dispositivo de cada persona

No están en los servidores de KORUM, pero se informa de ellos en la [política de cookies](politica-de-cookies.md):

| Qué | Plazo |
| :--- | :--- |
| Cookie de sesión | 30 días desde la última visita |
| Cookies temporales de acceso (verificación en dos pasos y llaves de acceso) | Unos minutos, solo mientras se entra |
| Cookie del buzón de ideas | 13 meses |
| Cookie de la portería | Hasta que caduca el PIN; como mucho, 48 horas |
| Lista de entradas y lecturas sin cobertura, en el móvil del voluntario | Hasta que se cierra la portería; como mucho, 3 días |
| Borrador de un pago y paso pendiente de una firma | Hasta que se cierra la pestaña |

### 3.14 Proveedores y copias de seguridad

| Dónde | Qué guarda | Plazo | Estado |
| :--- | :--- | :--- | :--- |
| Copias de seguridad de la base de datos | Todo lo anterior, tal como estaba el día de la copia | 30 días como máximo. Un dato borrado desaparece de las copias cuando estas rotan; si hubiera que restaurar una, se vuelven a aplicar las supresiones hechas desde su fecha, con una lista que se guarda fuera de la copia | Sprint 6.1a (se configura y se prueba con el proveedor real); el procedimiento para volver a aplicar las supresiones, Sprint 6.1c |
| Registro de errores (Sentry) | El error técnico, sin datos personales (se limpian antes de enviarlo) | 90 días | Sprint 6.1a (se configura en la cuenta real) |
| Registros técnicos del alojamiento (Vercel) y de la base de datos (Supabase) | Peticiones recibidas, con la dirección IP | 30 días como máximo | Sprint 6.1a |
| Envío de emails (Brevo) | Destinatario y resultado de cada envío | 12 meses como máximo, igual que la fila de emails enviados | Sprint 6.1b |
| Estadísticas de visitas (Plausible) | Recibe la dirección IP y el tipo de navegador de cada visita para calcular un código diario, que no conserva. Guarda solo cifras agregadas | No guarda datos personales | Conectado en el Sprint 5.26 y **apagado hasta tener dominio** (P14); su contrato de encargo, Sprint 6.1a. Los contadores del recorrido guardan totales por día e iniciativa; el motivo de la aportación, solo un total mensual de toda la plataforma (el pago anota solo que se preguntó, sin hora); la valoración de una campaña es una respuesta cerrada de la entidad, sin texto libre |
| Registro de las facturas de KORUM ante la Agencia Tributaria (envío directo de KORUM, sin proveedor: decisión 247) | El nombre y el NIF del destinatario de cada factura | Los de la factura: 6 años desde el cierre del ejercicio; el registro que se envía no se guarda aparte | Sprint 5.23 |
| PAYCOMET | Los datos del pago y de la tarjeta | Los fija PAYCOMET, que es responsable de ellos | — |

## 4. Cómo se aplica

- **Tarea semanal de plazos** (`DATA_RETENTION_PURGE`). Recorre la tabla paso a paso, por lotes. Cada paso es independiente: si uno falla, los demás siguen, la tarea se reintenta y, si el fallo continúa, se abre una alerta en la consola. Nunca toca un apunte contable, un importe, una factura ni una firma: de ellos solo quita lo personal.
- **Limpieza diaria** (`OPS_HOUSEKEEPING`). Contadores de intentos, avisos de pago rechazados y códigos de firma caducados.
- **Supresión a petición.** La persona la pide desde *Mi cuenta* y se hace en el acto (apartado 5).
- **Cuentas sin actividad.** La tarea semanal envía el aviso a los 3 años y suprime la cuenta 30 días después si la persona no ha vuelto.
- **Solicitudes de derechos.** Vencen al mes. Una solicitud fuera de plazo abre una alerta crítica en la consola.
- **Todos los plazos de esta tabla viven en un solo sitio del código** (`src/core/privacy/retention-policy.ts`, Sprint 5.10b): también la documentación del titular, la factura de proveedor sin adjuntar, los avisos de pago rechazados, los códigos de firma y la duración de la sesión, que antes estaban fuera. Una prueba vigila que ningún otro módulo declare su propio plazo.

## 5. Qué pasa cuando una persona suprime su cuenta

| Se borra del todo | Sigue, pero sin su nombre | Se conserva porque la ley lo exige |
| :--- | :--- | :--- |
| Sesiones, contraseña, verificación en dos pasos, llaves de acceso y códigos pendientes | Nombre y email de la cuenta | Importes y fechas de sus aportaciones, sin nadie detrás (la contabilidad no se puede borrar) |
| Tarjetas guardadas, también en PAYCOMET | Email de sus compras, entradas y votos | NIF, nombre y provincia de sus donativos con certificado, hasta que vence su plazo |
| Mensajes de las conversaciones de sus ideas (los suyos y las respuestas de la entidad) | Autoría de sus ideas y de sus firmas (queda una marca que impide firmar dos veces) | Sus firmas en liquidaciones, si firmó por una entidad en el pasado |
| Textos de sus consultas de soporte | Destinatario y contenido de los emails que se le enviaron | |
| NIF, provincia y código postal de la cuenta; huella del navegador | Su nombre en el historial de relevos | |

No se puede suprimir la cuenta de quien firma por una entidad (antes tiene que ocupar su cargo otra persona) ni la de una persona del equipo de KORUM con acceso a la consola.

## 6. Qué valida el promotor y qué falta por construir

### 6.1 Lo que se valida

La tabla anterior (CUMPLIMIENTO §6) tenía 22 filas; esta tiene 80. **El promotor validó los plazos el 2026-11-18** (decisión 61 de [CUMPLIMIENTO §8](../CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md)): confirmó los que ya estaban y aprobó, como estaban, los que eran una propuesta nueva. La tabla siguiente queda como registro de lo que se le pidió:

| Plazo | Para qué dato | Qué se pide al promotor |
| :--- | :--- | :--- |
| 7 días | Alta que nunca verificó su email | Decidir: propuesta nueva |
| 30 días | Pago de comercio sin completar; invitación a firmar sin aceptar; factura de proveedor sin adjuntar | Confirmar: ya está en el código |
| 30 días | Copia de los datos de una entidad tras su baja | Decidir: propuesta nueva |
| 30 días como máximo | Copias de seguridad y registros del alojamiento | Decidir: propuesta nueva |
| 90 días | Nombre del móvil del voluntario; avisos de pago rechazados | Confirmar: ya está en el código |
| 90 días | Errores técnicos, en el proveedor | Confirmar: se configura en el Sprint 6.1a |
| 12 meses | Alertas de operación y tareas del sistema, desde que se resuelven o terminan | Decidir: propuesta nueva |
| 12 meses | Códigos seudónimos de la conexión, huella del navegador (12 meses sin usarse) y contenido de los emails | Confirmar: ya está en el código |
| 12 meses | Rastros de seguridad; email directo de KORUM a una entidad | Nada: ya decidido (decisión 35, los rastros; punto `L-054` de CUMPLIMIENTO §9, el email directo) |
| 1 año tras el fin de la idea | Autoría y firmas de una idea, y mensajes de la familia | Confirmar: ya está en el código |
| 1 año tras el fin de la idea | Descripción de la idea y respuestas de la entidad | Decidir: propuesta nueva |
| 1 año tras la liquidación | Lecturas de portería y canjes de vales | Nada: ya validado con la política de privacidad |
| 1 año tras cerrarse la votación | Email copiado en el voto | Confirmar: ya está en el código |
| 1 año tras caducar el distintivo | Contacto de un comercio con patrocinio | Nada: ya validado con la política de privacidad |
| 2 años | Consultas de soporte | Confirmar: ya está en el código |
| 3 años | Cuenta sin actividad; consentimientos | Confirmar: ya está en el código |
| Mientras exista la cuenta | Condiciones de uso aceptadas al crear la cuenta (versión, idioma y fecha) | Nada: validado el 2026-11-21 con la política de privacidad |
| Mientras la entidad esté en KORUM y 6 años más | Aceptación por la entidad de sus condiciones y del contrato de encargo | Nada: validado el 2026-11-21 con la política de privacidad |
| 3 años | Solicitudes de derechos | Decidir: propuesta nueva |
| 5 años | Contacto de un comercio que dona | Nada: ya decidido (decisión 52) |
| 6 años desde el cierre del ejercicio | Todo lo que mueve dinero o lleva firma | Confirmar: lo fija el Código de Comercio |
| 6 años desde el cierre del ejercicio | Registro de auditoría, historial de relevos y aportaciones hechas con una cuenta (después se desvinculan de la cuenta); destinatario de las facturas (después se vacía) | Decidir: propuesta nueva |

### 6.2 Lo que falta por construir

Todo lo que no está hecho tiene sprint:

| Qué cambia | Sprint |
| :--- | :-: |
| Rastros de seguridad desvinculados de la cuenta a los 12 meses (decisión 35) | 5.10b (hecho) |
| Registro de auditoría, historial de relevos, quién lanzó una votación y aportaciones hechas con una cuenta: desvinculados de la cuenta a los 6 años | 5.10b (hecho) |
| Alertas de operación y tareas del sistema, borradas a los 12 meses | 5.10b (hecho) |
| Factura de proveedor adjunta: 6 años desde el cierre del ejercicio | 5.10b (hecho) |
| Todos los plazos, reunidos en un solo archivo del código | 5.10b (hecho) |
| Altas sin verificar, borradas a los 7 días (con la aceptación de los textos que hicieron en el alta) | 5.10b (hecho) |
| Descripción de las ideas y respuestas de la entidad en su conversación, a 1 año del fin de la idea | 5.10b (hecho) |
| Solicitudes de derechos, 3 años desde que se cierran | 5.10b (hecho) |
| El comentario del código que cita esta tabla deja de decir «a validar por el abogado» | 5.10b (hecho) |
| Email directo de KORUM a una entidad, 12 meses | 5.10c (hecho) |
| Las búsquedas de la consola que cruzan varias entidades anotan de qué entidad son | 5.10c (hecho) |
| Aceptación de los textos por una entidad: borrada a los 6 años de su baja | 5.10d |
| Baja de una entidad: copia de sus datos durante 30 días y cierre. Suspensión: la entidad consulta su panel, pero no publica, cambia, firma ni mueve dinero; no se borra nada | 5.10d |
| Lecturas y sesiones de portería, 1 año desde la liquidación | 5.13 (hecho) |
| Canjes de vales, 1 año desde la liquidación | 5.14c |
| Contacto y datos de facturación de los comercios | 5.16c (hecho) |
| Relación entre el voto y la aportación | 5.17 (hecho) |
| Datos de pago de proveedores: se retira la opción | 5.19 (hecho) |
| Facturas de KORUM: se vacía el destinatario a los 6 años | 5.20b (hecho) |
| Ejercicio del donativo: el del año en que la campaña se consigue; lo declarado en cada fichero del Modelo 182 | 5.22a (hecho) |
| Quién hizo algo, guardado junto a lo que se conserva: inventario de cada columna con una cuenta, desvinculación a los 6 años o retirada de las que la auditoría ya recoge | 5.11c (hecho) |
| Condiciones económicas aceptadas al publicar y textos anteriores de una campaña: borrado a los 6 años del cierre del ejercicio (la base solo lo deja hacer entonces y la purga semanal lo hace desde entonces; N145) | 5.24a (hecho) |
| Retirada de una imagen en 72 horas y limpieza de los ficheros retirados | 5.24a (hecho) |
| Copias de seguridad y plazos en las cuentas de los proveedores | 6.1a y 6.1b |
| Procedimiento para volver a aplicar las supresiones tras restaurar una copia | 6.1c |

## 7. Revisión

Esta tabla se revisa **una vez al año** y siempre que la plataforma empiece a tratar un dato nuevo (por ejemplo, al encender Mi Hucha). El sprint que añade un dato personal añade su fila aquí, con su plazo, antes de cerrarse.
