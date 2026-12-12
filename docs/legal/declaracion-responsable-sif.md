# Declaración responsable del sistema informático de facturación

> **Documento:** `declaracion-responsable-sif` (interno) · **Versión:** 2026-12-12 · **Estado:** BORRADOR, pendiente de la validación fiscal antes de los cobros reales (decisión 249, Sprint 5.23) · **Idioma:** castellano
> **Qué es:** la declaración que exige el artículo 13 del Reglamento de los sistemas informáticos de facturación (Real Decreto 1007/2023) a quien produce un sistema de facturación, con el contenido del artículo 15 de la Orden HAC/1177/2024. KORUM produce su propio sistema y lo usa ella misma para sus facturas: es productora y obligada a la vez.
> **Qué falta para firmarla:** el alta de la sociedad y su NIF, sus datos en el ajuste `platform.company` de la consola (las marcas `[[…]]`), su certificado de representante de la FNMT y la validación fiscal de este texto. Todo ello bloquea los cobros reales (Sprint 6.1).
> **Por qué «solo VERI\*FACTU» es cierto:** con cobros reales, una vez emitida la primera factura para el entorno real de la AEAT, la consola ya no deja apagar el envío (`VERIFACTU_CANNOT_TURN_OFF`, decisión del promotor del 2026-12-12); antes de esa primera factura, las facturas emitidas con el envío apagado quedan «sin enviar» y la cadena las incluye.
> **Dónde se pone a disposición:** se decide al firmarla, en el Sprint 6.1, junto con la documentación del sistema. No es un texto que las personas usuarias acepten.
> **Lo que el código ya hace y aquí se declara:** el bloque `SistemaInformatico` de cada registro (`src/core/tax/verifactu/registro.ts`, `src/services/invoicing/verifactu/verifactu-config.ts`): nombre `KORUM`, identificador `KO`, versión `1.0`, instalación `KORUM-1` (en el entorno de pruebas, `KORUM-PRUEBAS-1`), solo VERI\*FACTU, un único obligado tributario.

---

## 1. Quién declara

[[RAZÓN SOCIAL]], con NIF [[NIF]] y domicilio en [[DOMICILIO SOCIAL]], como productora del sistema informático de facturación que se describe en el apartado 2. Contacto: [[EMAIL DE SOPORTE]].

## 2. El sistema informático de facturación

| Dato | Valor |
| :--- | :--- |
| Nombre del sistema | KORUM |
| Código identificador | KO |
| Versión | 1.0 |
| Número de instalación | KORUM-1 |
| Modalidad | Solo VERI\*FACTU: todos los registros de facturación se remiten a la Agencia Tributaria por medios electrónicos |
| Obligados tributarios | Uno solo, [[RAZÓN SOCIAL]], que emite sus propias facturas. El sistema no permite que lo usen otros obligados tributarios, ni a la vez ni por separado |

**Qué hace.** KORUM es una plataforma tecnológica para colegios, clubes y entidades culturales. El sistema emite las facturas de [[RAZÓN SOCIAL]] por sus servicios: completas, a las entidades y a los comercios, y simplificadas, a quienes compran entradas o vales o pagan la gestión de una aportación mensual; y sus rectificativas por diferencias. Cada factura se numera de forma correlativa dentro de su serie y se emite en la misma operación que el asiento contable del que nace, con sus mismos importes.

**Componentes.** Una aplicación web, alojada en servidores en la Unión Europea, con una base de datos PostgreSQL. Las personas no escriben facturas a mano: las genera la aplicación a partir de cada operación.

## 3. Lo que se declara

[[RAZÓN SOCIAL]] declara, bajo su responsabilidad, que el sistema informático de facturación descrito cumple lo dispuesto en el artículo 29.2.j) de la Ley 58/2003, General Tributaria, en el Reglamento aprobado por el Real Decreto 1007/2023 y en la Orden HAC/1177/2024, y en particular que:

1. **Integridad e inalterabilidad.** Una factura emitida no se modifica ni se borra: la base de datos lo impide. Un error se corrige con una factura rectificativa, que identifica la factura que corrige.
2. **Trazabilidad.** Cada registro de facturación lleva su huella, calculada con el algoritmo SHA-256 sobre los datos que fija la Orden, y queda encadenado con el registro anterior mediante la huella de este.
3. **Remisión a la Agencia Tributaria.** Cada registro se remite a los servicios electrónicos de la Agencia Tributaria, por lotes de hasta 1.000 registros y respetando el tiempo de espera que la Agencia indica en cada respuesta. Cuando no se conoce el resultado de una remisión, se consulta a la Agencia antes de reintentarla, para no duplicar registros.
4. **Código QR y leyenda.** Cada factura remitida lleva el código QR con la dirección de cotejo de la Agencia Tributaria y la frase «Factura verificable en la sede electrónica de la AEAT».
5. **Conservación y acceso.** Los registros, las facturas y sus importes se conservan durante el plazo legal y se pueden consultar y exportar desde la consola de [[RAZÓN SOCIAL]].
6. **Registro de eventos.** En la modalidad VERI\*FACTU no es obligatorio. Aun así, cada remisión queda guardada con su resultado, y cada acción de una persona sobre la configuración del envío queda en el registro de auditoría de la plataforma.

## 4. Fecha y firma

En [[LOCALIDAD]], a [[FECHA DE LA FIRMA]].

Por [[RAZÓN SOCIAL]]: [[NOMBRE Y CARGO DE QUIEN FIRMA]].
