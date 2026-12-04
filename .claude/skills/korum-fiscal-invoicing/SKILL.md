---
name: korum-fiscal-invoicing
description: Fiscalidad y facturación de KORUM. IVA del 21 % incluido en los ingresos de KORUM (cuota 21/121 en céntimos), facturas completas y simplificadas, rectificativas, registro Veri*factu, certificado fiscal de donación (Ley 49/2002), justificante nominativo y Modelo 182. Cargar siempre que se programen o modifiquen ingresos de KORUM con IVA, facturas, recibos con datos fiscales, certificados, el Modelo 182 o el adaptador de Veri*factu (Sprints 5.15, 5.16, 5.20, 5.21, 5.22 y 5.23).
---

<!-- GENERADO AUTOMÁTICAMENTE desde .agents/skills/korum-fiscal-invoicing/SKILL.md por scripts/sync-ai-context.mjs. No editar aquí: edita la fuente y vuelve a ejecutar el script. -->

# Skill · Fiscalidad y facturación (IVA, facturas, Veri\*factu, certificados y Modelo 182)

> **De dónde sale:** decisiones del promotor del 2026-11-17 y del 2026-11-18 ([CUMPLIMIENTO §8](../../../docs/CUMPLIMIENTO_LEGAL_Y_PRIVACIDAD.md), decisiones 21, 22, 23, 27, 28, 42, 44 y 46; detalle en [PRERREVISION_LEGAL_Y_FISCAL.md](../../../docs/PRERREVISION_LEGAL_Y_FISCAL.md) §3.1). Las reglas de dinero mandan en la [Regla 02](../../rules/02-invariantes-financieros.md) §9, §11 y §12; aquí está el cómo.
> **Estado:** el IVA incluido en el libro mayor y en el BI está **construido (Sprint 5.20a, §1)** y las facturas, **construidas (Sprint 5.20b, §2)**; el resto está **decidido y pendiente de construir**. Cada apartado dice su sprint y qué hace el código hoy. No se adelanta una regla fuera de su sprint.
> **Quién valida:** el promotor. Una duda fiscal nueva se le plantea primero a él (Regla 04 §2). Hay tres consultas a la asesoría que no bloquean nada: la aportación voluntaria sin IVA, el año del donativo «todo o nada» y si el Auto-Impulso es gasto deducible.

## 1. IVA incluido en los ingresos de KORUM (Sprint 5.20a, construido)

| Ingreso de KORUM | IVA | Quién recibe la factura |
| :--- | :--- | :--- |
| Comisión por tramos, mantenimiento y coste de la pasarela (decisión 50; en lo publicado antes del Sprint 5.20a2 la cuota de IVA de la línea de la pasarela la asume KORUM, decisión 161; desde entonces la línea lleva el IVA de PAYCOMET encima y la paga la campaña, decisión 173) | 21 % **dentro** del importe | La entidad: una sola factura completa por liquidación, por todo lo retenido |
| «Gastos de gestión digital» (entradas y vales) | 21 % **dentro** del importe | Quien compra: factura simplificada en su recibo |
| Gestión de Mi Hucha | 21 % **dentro** del importe | La familia: factura simplificada en su recibo |
| Gestión de comercios (los dos modos) | 21 % **encima**, como hoy | El comercio: factura completa |
| **Aportación voluntaria a KORUM** | **No sujeta: sin IVA y sin factura** | Nadie |
| Auto-Impulso | No es un ingreso: gasto promocional de KORUM | Nadie (la factura a la entidad es por la comisión entera) |

- **Fórmula, en céntimos enteros:** `vatCents = Math.round(grossCents * 21 / 121)` y `baseCents = grossCents - vatCents`. Siempre `baseCents + vatCents === grossCents`. Nada de `Float`. **Código:** `src/core/finance/vat.ts` (`splitVatIncluded`, `withoutVat`, `vatOf`, `vatIncludedRevenueLines`, `vatIncludedFeeOf`). **Unidad de redondeo:** una cuota por cada importe que se abona, nunca sobre la suma de varios (la factura del 5.20b redondea igual).
- **Nadie paga más:** metas, pizarra TCO, desglose público y textos oficiales no cambian (salvo la línea de la pasarela de las campañas con presupuesto publicadas desde el Sprint 5.20a2, que lleva el IVA de PAYCOMET encima, decisión 173). Quien ingresa menos es KORUM.
- **Libro mayor:** la cuota va a `TAX_PAYABLE_VAT` en el **mismo asiento** que el ingreso, justo detrás de su base (el asiento sigue cuadrando: `Σ DEBIT === Σ CREDIT`), y la cuenta de ingreso guarda la base. En el cobro (`donationOrTicketPayinLines`): Gastos de gestión digital y gestión de Mi Hucha. En la liquidación (`payoutApprovalLines`): tramo (con la comisión de la reserva adicional), mantenimiento y pasarela recuperada (con la de la reserva adicional). Un reembolso o un contracargo con el dinero aún en la hucha reflejan las líneas del cobro, así que deshacen también la cuota; la devolución de la gestión de Mi Hucha (`approvePledgeFeeRefundInTx`) devuelve base y cuota; lo no gastado de unos vales (`unspentRefundLines`) devuelve la parte de la gestión que se pagó, partida otra vez con 21/121. Los asientos anteriores al sprint (sin cuota) se deshacen tal como se escribieron.
- **Línea de la pasarela con el IVA encima (Sprint 5.20a2, decisión 173):** en toda campaña con presupuesto que se publica desde ese sprint (`Initiative.gatewayVatOnTop`), la línea es el coste estimado de PAYCOMET más su 21 % encima (`vatOnTopOf`), así que su base (`withoutVat`) cubre el coste y KORUM no asume ninguna cuota; en la factura de la liquidación sigue siendo un importe con el IVA dentro, con su base y su cuota. Si el Super-Admin decide que «KORUM cubre la pasarela» (decisión 174), la liquidación no retiene la línea ni la de lo recaudado de más y no hay ingreso ni cuota por ellas.
- **Línea de la pasarela publicada antes (decisiones 50, 161 y 162):** `GATEWAY_FEES_RECOVERED` es la base de la línea retenida y su cuota va a `TAX_PAYABLE_VAT`; PAYCOMET cuesta lo mismo (`GATEWAY_FEES_EXPENSE`, sin IVA soportado: suposición hasta que PAYCOMET lo confirme, pregunta 23 de las consultas), así que esa cuota la asume KORUM y sale sola en la pasarela neta del BI.
- **BI y alertas:** ingresos reales, proyección, seis fuentes, 🚨, 💎 y salud de precios cuentan la **base sin IVA** ([korum-tco-calculator](../korum-tco-calculator/SKILL.md)). Ejemplo del 💎: comisión de 350,00 € = 289,26 € de base; si faltan 300,00 €, el retorno es −10,74 € y el aviso no sale (y resta además la cuota de la línea de la pasarela). **Márgenes (decisión 164):** el de una entrada o una compra de vales es `withoutVat(gestión) − pasarela`, también para el bloqueo de publicar.
- **Aportación voluntaria sin IVA:** solo vale si se mantiene voluntaria, con la casilla desmarcada, de importe libre desde 0 € y sin ninguna ventaja para quien la da. Cambiar cualquiera de las cuatro cosas obliga a volver a preguntarlo.
- **Hoy:** todo ingreso con IVA lo separa en el libro mayor y lleva su factura (§2, desde el Sprint 5.20b).

## 2. Facturas (Sprint 5.20b, construido)

- **El emisor es siempre KORUM** en la plataforma (`invoicing.issuerNif`, `invoicing.issuerName` y el domicilio de `platform.company`, que cada factura guarda en `Invoice.issuerAddress`). La factura de una entidad a su comercio (modo publicidad) la emite la entidad con su programa y la **sube**; KORUM no la genera.
- **Series y tipos** (`INVOICE_SERIES` en `src/services/invoicing/invoice-chain.ts`): `F1` completa (`FAC-AAAA-NNNN`), `R1` su rectificativa (`REC`), `F2` simplificada (`FS`) y `R5` su rectificativa (`RFS`). Todas van en una sola cadena de huellas (`appendToChain`, con el candado `korum:invoice-chain`), con su numeración por serie y año. Cada factura guarda sus **líneas** (`InvoiceLine`: una por importe, con base, tipo, cuota y total) y la base de datos no deja retocar ni borrar la factura ni sus líneas (`Invoice_immutable_guard`; solo cambian el estado del envío y, al cumplirse su plazo, los datos del destinatario).
- **Completa a la entidad en cada liquidación** (decisión 50; `issuePayoutInvoiceInTx` en `payout-invoice.ts`): al aprobarse (firmada o entrega automática), en la misma transacción que su asiento; una línea por importe retenido (`payoutInvoiceLines` en `src/core/finance/invoice-lines.ts`: comisión por tramos con la de la reserva adicional, mantenimiento y pasarela con la de la reserva adicional), cada una partida como su apunte. Destinatario: razón social, CIF y **domicilio fiscal** de la entidad (decisión 183, `fiscalAddressOf`); sin domicilio sale igual y la consola avisa (`INVOICE_RECIPIENT_INCOMPLETE`). Se descarga en PDF desde Liquidaciones (`/api/panel/facturas/[id]`, quien firma con segundo factor) y desde la ficha 360º (`/api/admin/facturas/[id]`), con auditoría (`invoice.downloaded`).
- **Completa al comercio** por su gestión, con el IVA encima (`vatOnTopLine`), como desde el Sprint 3.5.
- **Completa a la entidad por las devoluciones que provocó** (Sprint 5.20b2, decisiones 179 y 180; `issueEntityChargeInvoiceInTx` en `entity-charge-invoice.ts`): una por venta, emitida cuando nace el cargo, en la transacción de su asiento, con una línea por importe: la gestión devuelta con el IVA dentro (`REFUNDED_DIGITAL_FEE`) y la pasarela y el coste de devolver con el IVA encima (`REFUNDED_GATEWAY_FEE`, `REFUND_COST`), las mismas bases y cuotas que el asiento. Aparte de la de la liquidación (una venta sin dinero no tiene liquidación). Se descarga como las de las liquidaciones; si no puede emitirse, `INVOICE_PENDING` y `INVOICE_SUBMIT` la reintenta con el cargo guardado.
- **Simplificada a quien compra** (`syncPurchaseInvoiceInTx` en `purchase-invoices.ts`): entradas, vales y Mi Hucha, emitida con el asiento del cobro y por lo que el libro dice que cobró KORUM (`purchaseInvoiceStep`). Sin datos de quien paga. Va **dentro del email del recibo** (`invoice: true` en la plantilla; `loadEmailInvoice` la lee al enviar), con «IVA incluido» y un **enlace firmado** al PDF sin cuenta (`/api/factura?t=`, `purchase-invoice-link.ts`, dominio `purchase-invoice:v1`). Un solo email, sin adjuntos. La aportación voluntaria no se factura.
- **Rectificativa por diferencias:** identifica siempre la factura que corrige. La de una simplificada (`R5`) sale sola cuando el libro deshace la gestión de una compra (devolución entera o parcial, lo no gastado de unos vales, la gestión de Mi Hucha en sus 14 días, un contracargo con el dinero en la hucha o uno ya liquidado que se cierra como perdido, decisión 181); nunca deja lo facturado en negativo. La de una completa (`R1`), al **no admitir** a un comercio y al anular la de un comercio por fraude.
- **Contracargo de un comercio ya facturado** (decisiones 27 y 182; `decideSponsorChargebackInvoice`): la factura se mantiene salvo que el Super-Admin marque en el aviso `INVOICE_RECTIFY_PENDING`, con su segundo factor, que el banco indicó fraude: entonces una `R1` la anula y la gestión y su cuota salen de sus cuentas. Un caso aún abierto se decide al cerrarlo; uno ganado no era fraude.
- **Nunca frena el dinero:** sin datos del emisor (o con el NIF del destinatario ilegible) la factura queda pendiente con su alerta `INVOICE_PENDING` y la tarea `INVOICE_SUBMIT` la reintenta (`retryPendingInvoices`).
- **Cuadre:** cada factura corresponde a su asiento y sus importes coinciden al céntimo (`tests/integration/tax-invoicing.spec.ts` y las pruebas de integración del 5.20b).
- **PDF** (`src/core/tax/invoice-document.ts`): número, fecha, emisor con NIF y domicilio, destinatario en la completa, concepto, cada línea con base, tipo, cuota y total, y la factura que corrige en una rectificativa. La leyenda y el QR de Veri\*factu llegan con el registro real (Sprint 5.23).
- **Plazo:** a los 6 años desde el cierre del ejercicio se vacían el nombre, el NIF y el domicilio del destinatario (`purgeInvoiceRecipients`, en la tarea de purga); quedan el número, los importes y la huella.
- La numeración y cualquier valor de una factura usan `node:crypto`, nunca `Math.random` (lo vigila el escáner).

## 3. Veri\*factu (Sprint 5.23)

- Se cuenta con la obligación **desde la primera factura real** (antes del 1 de enero de 2027 para sociedades; se vuelve a comprobar en el BOE al abrir el sprint).
- **Dos vías, a decidir por el promotor al abrir el sprint**, con precios reales: un proveedor (coste por factura) o el envío directo a la Agencia Tributaria con el certificado digital de KORUM.
- El adaptador vive detrás de `InvoicingProvider` (`src/services/invoicing/`). Hoy es simulado y `provider-factory.ts` falla a propósito con `PAYCOMET_MODE=live`.
- El registro de una rectificativa lleva `TipoFactura = R1`, `TipoRectificativa = I` y `FacturasRectificadas` (número y fecha de la original); `ImporteRectificacion` solo en las de sustitución. La huella encadenada no cambia.
- El envío va en el propio flujo de emisión; la tarea diaria es solo respaldo. Un envío de resultado desconocido se consulta antes de reintentar.

## 4. Donativos: certificado, justificante y Modelo 182 (Sprint 5.22)

- **Certificado fiscal** solo si `organization.ley49 === true` y `ley49VerifiedAt` no es nulo. En otro caso, **justificante nominativo de aportación**, sin efectos fiscales.
- **Cuándo existe:** solo cuando la campaña **se consigue** (meta alcanzada o redimensionamiento cerrado). Mientras tanto, *Mi cuenta* dice que estará disponible entonces. El justificante no cambia.
- **En qué año cuenta:** el de la consolidación de la campaña, no el del pago. El Modelo 182 de cada ejercicio recoge las campañas consolidadas en él.
- **Campaña que un contracargo reabre:** sus certificados quedan en suspenso hasta que vuelva a consolidarse.
- **Texto del certificado** (art. 24 de la Ley 49/2002): identificación de donante y entidad, mención de que la entidad está entre las del art. 16, fecha e importe, **destino** (el proyecto final, también tras un redimensionamiento) y carácter irrevocable.
- **Donación de un comercio** (modo donación) a una entidad con la Ley 49/2002 acreditada: donativo con certificado y dentro del Modelo 182; es firme desde el pago y cuenta en el año del pago. *Construido en el Sprint 5.16a* (el cobro lleva sus datos de donante; la provincia es opcional y, sin ella, queda fuera del fichero y se dice).
- **Nunca cuentan:** entradas, vales, recargas, gestión, aportación voluntaria, Auto-Impulso ni el dinero de un comercio en modo publicidad.
- **Colegios privados con ánimo de lucro:** entradas, vales y patrocinio con publicidad de comercios, que entra directo en su Fondo de actividades (decisión 51); no publican campañas de donación.
- **Modelo 182:** se comprueba campo a campo contra el diseño oficial vigente (la Orden HAC/1430/2025 redactó de nuevo la recurrencia, posición 132) y se valida subiendo un fichero con un caso de cada tipo al entorno de pruebas de la Agencia Tributaria, con el certificado digital del promotor. Admite declaración complementaria y sustitutiva. El NIF se guarda cifrado y se busca por HMAC; el Super-Admin no descarga el fichero de ninguna entidad.
- **Hoy:** el certificado está disponible desde el pago y el fichero incluye, señaladas, las donaciones de campañas sin resolver.

## 5. Lo que no se hace

- No se promete en ningún texto que algo «desgrava» o «es deducible» más allá del certificado de una entidad con la Ley 49/2002 acreditada. La gestión de KORUM a un comercio: él recibe su factura y decide con su asesor.
- KORUM no asesora a las entidades sobre sus obligaciones fiscales (Modelo 347, Impuesto sobre Sociedades): son suyas, y las condiciones lo dicen en una línea.
- No se añade un tercer modo de «convenio de colaboración» para comercios.
