# Informe — Auditoría Chilexpress y corrección de la etiqueta (1-dic-2026)

Estado: **cambios solo en localhost, sin commit, sin despliegue, sin OT real, sin tocar pedidos ni datos de producción.**
Contratos usados: `D:\rest-transport-orders-api*.json/.yaml/.wadl.xml`, `D:\rest-rating-api.json/.yaml`, `D:\georeference-rest-api.json`, colección Postman QA (4 copias idénticas, md5 igual).

## 1. Errores comprobados

| # | Error | Evidencia |
|---|---|---|
| 1 | **Mandábamos el mismo RUT en `marketplaceRut` y `sellerRut`.** Chilexpress responde `statusCode -16`: "Rut de Seller [..] y Marketplace [..] no fueron configurados correctamente como Marketplace". | Reproducido en QA con el RUT de pruebas del propio contrato (96756430 en ambos): HTTP 400, -16. Con los campos omitidos: OT creada. |
| 2 | **`groupReference` iba con el número de pedido.** El contrato exige vacío en OT individual. | Tabla de campos del contrato. |
| 3 | **La reimpresión de etiquetas nunca habría funcionado.** En la reimpresión `data.detail` es un objeto y la etiqueta viene en `data.label`; el parser la buscaba en `detail[0].label`. | Respuesta real capturada en QA. |
| 4 | **Respuesta de Chilexpress sin validar.** No se revisaban `statusCode` general ni del detalle ni que la OT fuera válida: una OT `0` con HTTP 200 se habría guardado y el pedido quedaba "enviado" sin envío. | Revisión de `client.ts` y `shipping-admin-service.ts`. |
| 5 | **El error de Chilexpress no quedaba en los logs** y el mensaje al admin ignoraba `errors[]`. | `generateChilexpressOtAdmin` no registraba nada. |
| 6 | **Sin protección contra OT duplicadas.** Chilexpress **no** deduplica por referencia: dos creaciones con la misma referencia generan dos OT (probado en QA). Doble clic, dos pestañas o un timeout podían duplicar un despacho facturable. | Prueba QA [4]. |
| 7 | **Datos del cliente sin normalizar.** El checkout acepta teléfonos de cualquier largo (`min(8)`), Chilexpress acepta máx. 15; calles >100 caracteres. | Esquema del checkout vs contrato. |
| 8 | **Sin aislamiento de ambientes.** `.env.local` apunta a las direcciones de Chilexpress de producción + base de producción, pero sus claves son de **QA** (dan 401 contra producción; la TCC y el RUT locales están vacíos). En Vercel las variables Chilexpress están en *Production y Preview*, es decir, un preview usaría las credenciales productivas. Nada en el código impedía crear una OT real desde un preview. (Corrige mi informe anterior, que decía que localhost tenía claves productivas.) | `.env.local` (401 en producción), variables de Vercel (solo metadatos; son "sensibles"). |
| 9 | `handleGenerateTicket` (lista de pedidos) sin `try/catch/finally`: un fallo de red dejaba la fila en "cargando". | Regla del proyecto. |

## 2. Correcciones hechas en localhost

- Header **sin** `marketplaceRut`/`sellerRut` (solo se incluyen si alguien los pasa explícitamente, para una cuenta marketplace).
- `groupReference: ""`; campos numéricos como números (igual que el ejemplo oficial; QA acepta también texto); contactos D, R y direcciones DEST, DEV en el orden del ejemplo oficial.
- Normalización y validación previa al envío según el contrato (teléfono solo dígitos 8–15, largos máximos, enteros, peso a 2 decimales). Un dato inválido da un error claro **antes** de llamar a Chilexpress.
- Respuesta validada: `statusCode` = 0, detalle = 0, un solo detalle, OT válida (>0), `countOfGeneratedOrders` = 1 y referencia coincidente. Si hay OT pero los códigos son incoherentes → resultado **incierto**; sin OT y con código de error → **rechazado**.
- Errores tipados `rejected` / `uncertain`: 4xx = rechazo; timeout, red caída, 5xx o 2xx incoherente = incierto. Mensajes sin claves (se enmascara todo lo que parezca una API key de 32 hex) y logs `[chilexpress:ot]` sin payload, cabeceras ni datos del cliente.
- **Anti-duplicado** (`ot-guard.ts` + `shipping-admin-service.ts`): candado por pedido en la base (`pg_try_advisory_xact_lock` dentro de una transacción) → la segunda solicitud simultánea recibe "generación en curso"; relectura del pedido dentro del candado; ante resultado incierto se deja la marca `[CX-OT-INCIERTO …]` en las notas internas y **no se crea otra OT**: primero se consulta Chilexpress por la referencia (`POST /tracking`) y, si aparece, se adopta esa OT y se recupera su etiqueta; si no se puede confirmar, se pide verificar en el Portal Empresa. Si la OT se creó pero falló el guardado en la base, queda marca y mensaje con el número de OT.
- Parser de reimpresión corregido (`data.label`) y la etiqueta reimpresa se valida contra la OT pedida.
- **Seguro de ambientes**: crear una OT contra `services.wschilexpress.com` solo se permite en producción de Vercel (`VERCEL_ENV=production`) o en un build de producción fuera de Vercel; localhost y preview se bloquean (escape: `CHILEXPRESS_ALLOW_REAL_OT=true`). QA siempre permitido.
- API `generar-ot` responde 409 en conflictos; lista de pedidos con `try/catch/finally`.
- `npm run test:shipping` ya no carga `.env.local` (producción): usa `tests-unit/test.env` con valores falsos.

## 3. Archivos

Modificados: `package.json`, `src/integrations/shipping/chilexpress/{client,config,types}.ts`, `src/features/admin/services/shipping-admin-service.ts`, `src/app/api/admin/pedidos/[id]/generar-ot/route.ts`, `src/app/admin/(panel)/pedidos/page.tsx`, `tests-unit/chilexpress-{transport-orders,label-reprint}.test.ts`.
Nuevos: `src/integrations/shipping/chilexpress/{errors,shipment-rules,ot-guard}.ts`, `tests-unit/chilexpress-{http-errors,ot-guard}.test.ts`, `tests-unit/test.env`.

## 4. Pruebas

- `npm run test:shipping`: **58/58** (antes 27). `npx tsc --noEmit`: sin errores. `npm run lint`: sin errores (2 warnings previos en `integrations/email/index.ts`).
- **QA real (solo credenciales de prueba del kit; TCC y RUT de pruebas del contrato):**
  - Sin campos RUT: **OT creada**, `statusCode 0`, etiqueta JPEG de ~58 KB, certificado asignado.
  - Reimpresión: etiqueta devuelta (`labelType` 2 binaria, 1 EPL, 0 solo datos); la copia trae `genericString1: "COPIA"`.
  - `POST /tracking` por referencia: encuentra la OT (estado "EN PRE-RECEPCION").
  - Variantes aceptadas: solo `marketplaceRut`, solo `sellerRut`, ambos `""`, `marketplaceRut` + `sellerRut ""`. **Rechazada solo la que repite el RUT en ambos (-16).**
  - Chilexpress **no deduplica**: 2 creaciones con la misma referencia = 2 OT.
  - Todas las OT de una misma TCC y día comparten el mismo certificado (en QA llegó a 13).
  - Con la API real de producción bloqueada: localhost → "Bloqueado" antes de salir a la red.
- No se probó contra producción ni se creó ninguna OT real.

## 5. Payload

Anterior (producción, anonimizado):
```json
{ "header": { "certificateNumber": 0, "customerCardNumber": "<TCC>", "countyOfOriginCoverageCode": "ANTO", "labelType": 2,
              "marketplaceRut": "<RUT empresa>", "sellerRut": "<RUT empresa>" },
  "details": [{ "addresses": [ {DEST…}, {DEV…} ], "contacts": [ {R…}, {D…} ],
    "packages": [{ "weight": "0.75", "height": "8", "width": "20", "length": "25", "serviceDeliveryCode": "53", "productCode": "3",
                   "deliveryReference": "ORD-0048", "groupReference": "ORD-0048", "declaredValue": "88000", "declaredContent": "1" }] }] }
```
Corregido (datos ficticios):
```json
{ "header": { "certificateNumber": 0, "customerCardNumber": "<TCC>", "countyOfOriginCoverageCode": "ANTO", "labelType": 2 },
  "details": [{
    "addresses": [
      { "addressId": 0, "countyCoverageCode": "SFEL", "streetName": "CALLE DESTINO", "streetNumber": "123", "supplement": "", "addressType": "DEST", "deliveryOnCommercialOffice": false, "observation": "" },
      { "addressId": 0, "countyCoverageCode": "ANTO", "streetName": "Calle Origen", "streetNumber": "470", "supplement": "", "addressType": "DEV", "deliveryOnCommercialOffice": false, "observation": "" } ],
    "contacts": [
      { "name": "NOMBRE DESTINATARIO", "phoneNumber": "56912345678", "mail": "destinatario@correo.cl", "contactType": "D" },
      { "name": "NOMBRE REMITENTE", "phoneNumber": "56912345678", "mail": "remitente@correo.cl", "contactType": "R" } ],
    "packages": [{ "weight": 0.75, "height": 8, "width": 20, "length": 25, "serviceDeliveryCode": 53, "productCode": 3,
                   "deliveryReference": "ORD-0048", "groupReference": "", "declaredValue": 88000, "declaredContent": 1 }] }] }
```

## 6. Fase 2 — Cotizador (auditoría, sin cambios de precio)

- Usa **`/rates/business`** (Cotizador Empresa), no `/rates/courier`.
- **Sí envía la TCC** (`customerCardNumber` = `CHILEXPRESS_TCC`) en cada cotización.
- El precio cobrado es `serviceValueDiscount` si es un número > 0; si no, `serviceValue`; luego se elige **el servicio más barato de todos los devueltos** (`shipping-service.ts`: `selectLowestEffectiveRate`, `Math.round(effectiveValue)`).
- **ORD-0048 ($9.546):** 2 libros, Caja S 8×20×25 cm, 750 g (600 g + 150 g de caja), valor declarado $88.000, origen ANTO → destino SFEL (San Felipe), servicio **53 "BASCX en 3 días háb."**. El pedido no guardó la lista de tarifas ni cuál de los dos campos se usó, así que **no se puede reconstruir** si $9.546 vino de `serviceValue` o de `serviceValueDiscount`. Hecho: `shipping_cost = 9546` = `effectiveValue` del servicio elegido.
- Coherencia cotización ↔ OT: peso, medidas, servicio, coberturas y producto/contenido salen del mismo snapshot y coinciden. Diferencia menor: el valor declarado en la cotización es `max(0, subtotal)` y en la OT `max(1000, subtotal)` (solo difiere si el subtotal es menor a $1.000).
- **Hallazgo:** el código de servicio **53 no figura** en la lista documentada (2, 3, 4, 5, 8, 41–44). Con `deliveryTime: 0` ("todos") también llegan servicios de devolución (LOG DEV); hoy ninguno se excluye.
- No se llamó a la API de producción (cotizar usaría credenciales productivas). Si lo autorizas, se puede cotizar de nuevo ORD-0048 en solo lectura.

## 7. Fase 3 — Operación logística (auditoría)

- **Guardado:** OT en `orders.chilexpress_transport_order_number`; etiqueta en bucket privado `chilexpress-labels` (solo la ruta en `chilexpress_label_url`). **El certificado no se guarda** (no hay columna); ahora se lee de la respuesta pero no se persiste.
- **Reimpresión:** existe (`/transport-orders-labels`, nunca crea otra OT); estaba rota por el parser y ya está corregida y probada en QA.
- **Certificados:** no hay cierre (`PUT /transport-order-certificates`, pide `dropNumber` = número de retiro) ni consulta.
- **Etiqueta vs despachado:** generar la etiqueta pasa el pedido directo a `shipped` (decisión del commit `5653b90`). No existe un estado "etiqueta generada / por despachar". Propuesta (no aplicada): dejarlo en `preparing` y pasar a `shipped` al entregar el paquete.
- **Seguimiento:** no hay seguimiento ni webhooks. `sendOrderShippedEmail` existe pero **nunca se llama**: el cliente no recibe aviso ni número de OT.
- **Anulación de OT:** no implementada (Postman trae `PUT /transport-orders/cancellation`).
- **Ambientes:** ver error 8. Pendiente de tu acción en Vercel: separar las variables de Preview.

## 8. Requiere confirmación de Chilexpress

1. Que omitir `marketplaceRut`/`sellerRut` es la configuración correcta de nuestra TCC en producción (en QA funciona omitidos, vacíos o solo uno; solo falla repetir el RUT).
2. Qué es el servicio **53 (BASCX)**, por qué no está en la lista documentada y si nuestra TCC está habilitada para generar OT con él.
3. Si `serviceValueDiscount` incluye o no IVA, y si las tarifas son netas.
4. Si hay que **cerrar certificados** y cómo se coordina el retiro (`dropNumber`) frente a dejar los paquetes en sucursal.
5. Qué `declaredContent` corresponde a libros (hoy 1 = Artículos personales; existe 2 = Educación) y si cambia precio o seguro.
6. Si debemos excluir los servicios de devolución al cotizar (`deliveryTime`).
7. Que los intentos fallidos de hoy (HTTP 400, -16) no crearon OT ni cobro.
8. Cómo habilitar webhooks de seguimiento.

## 9. Preparación para desplegar

- Código listo y probado localmente; **no** está commiteado ni desplegado.
- Al desplegar, el primer clic en "Generar etiqueta" de ORD-0048 en el admin crea la **OT real y facturable**. Si Chilexpress la rechaza por otra causa (TCC no habilitada para el servicio 53, p. ej.), el intento no deja OT y el mensaje del rechazo queda en pantalla y en los logs.
- Antes: decidir si se corrige el Preview de Vercel (variables Chilexpress solo en Production).

---

# Segunda ronda (1-dic-2026, tarde): tarifas, servicio 53, IVA y pendientes

Contexto: ORD-0048 se despachó **a mano en sucursal**. La compradora pagó $9.546 de despacho; la librería pagó $10.900 en el mesón (con factura). **No se generó ninguna OT para ORD-0048 ni se tocó el pedido.**

## 10. Cotizador General vs Empresa (mismo paquete de ORD-0048)

Paquete: ANTO → SFEL, 2 libros, Caja S 8×20×25 cm, 0,75 kg (peso facturable 0,75: no se cobró volumétrico), valor declarado $88.000.

| Servicio | Empresa `/rates/business` (producción, con TCC) | Empresa sin TCC (QA) | **General `/rates/courier` (QA)** |
|---|---|---|---|
| **53 BASCX / "Básico" (3 días háb.)** | **$9.546** | $9.546 | **$10.908** |
| 5 XTRE (Extremos) | $13.371 | $13.371 | $14.325 |
| 3 Express / Estándar día sig. | $15.358 | $15.358 | $15.501 |
| 11 Entrega sábado | $15.358 | $15.358 | $15.501 |
| 14 / 16 Log Dev (devolución) | $15.358 / $13.371 | — | $15.501 / $14.325 |

- **Tu hipótesis se confirma.** El mismo servicio 53 cuesta **$10.908** en el cotizador general (precio de mesón) y **$9.546** en el de empresa. Lo que pagó Mónica ($10.900) coincide con el precio general. El cotizador de la tienda **no está mal**: cotiza con tarifa empresa, y en sucursal no se usó la TCC.
- Las tarifas de empresa de QA son **idénticas** a las de producción (13.371 / 15.358 / 9.546), así que la comparación en QA es representativa. Lo que no se pudo hacer es consultar el cotizador general **en producción**: la única clave de Rating que hay en este computador es de QA. El script `scripts/chilexpress-comparar-tarifas.mjs` (solo lectura) lo hace con la clave productiva cuando la pongas en el entorno.
- **Convenio y TCC:** la TCC sí se envía en cada cotización (`customerCardNumber`). Indicio de que Chilexpress la aplica: en el cotizador **empresa**, los servicios de devolución (14, 16) solo se devuelven cuando la solicitud lleva TCC (en QA, sin TCC no aparecen). **Pero** Chilexpress documenta que el cotizador "no considera descuentos ni tarifas especiales acordadas". `serviceValueDiscount` es igual a `serviceValue` en todos los servicios (nunca hay descuento). Por eso **$9.546 es la tarifa empresa de lista, no necesariamente lo que facturará tu convenio**: lo define el *Anexo de Tarifas* de la propuesta (28-jul-2026), que no tengo.
- **Con TCC en sucursal:** el convenio dice que los clientes TCC pueden usar "los servicios de nuestra red de sucursales con cargo a la TCC". Mónica pudo despachar en el mesón cargándolo a la TCC (se factura el mes siguiente) en vez de pagar en efectivo/tarjeta.
- **Reclamo por los $1.354:** la diferencia ($10.900 − $9.546) viene de no usar la TCC en el mesón. Hipótesis (no confirmada): el mesón cobró tarifa general porque el despacho no se cargó a la TCC. Conviene presentar el reclamo por internet con la factura y pedir el reembolso o el cargo a la TCC; la respuesta de Chilexpress es la que cuenta.

## 11. Servicio 53 BASCX

- **Es el servicio "Básico", 3 días hábiles, el más barato** (QA lo nombra "BASICO"; producción "BASCX"). Está en el cotizador para nuestra TCC.
- **Se puede usar para crear OT:** probado en QA, `serviceDeliveryCode: 53` crea la OT y la etiqueta, y la respuesta lo llama "BASCX". La lista del PDF/contrato ("3 = CHEX, 4 = XTEN, 5 = XTRE") está incompleta; también aparecen 8 (AMPM), 11 (sábado), 41–44.
- **Corresponde seleccionarlo**: es de ida, más barato que XTRE con el mismo plazo. Queda por confirmar que **nuestra TCC de producción** puede crear OT con él (QA no lo prueba: se probó con la TCC de pruebas).
- **Riesgo corregido:** con `deliveryTime 0` Chilexpress devuelve también servicios de **logística de devolución** (Log Dev, códigos 14/16/43/44). Nada los excluía; si algún día uno fuera el más barato, se habría cobrado un servicio de devolución. Ahora se excluyen por código y por nombre.

## 12. IVA

- **No se puede determinar solo con código.** Ni el contrato, ni el PDF de integración, ni la propuesta/T&C dicen si las tarifas del cotizador incluyen IVA. La propuesta menciona UF y "facturación" sin precisar neto/bruto.
- Indicios: la diferencia General/Empresa es 12,5 % (9.546 / 10.908 = 0,875), no 19 %, así que **la diferencia no es IVA**. El precio de mesón ($10.900) ≈ precio general de la API ($10.908), lo que sugiere que el precio de la API es el que paga un cliente final (con IVA).
- **Cómo comprobarlo sin esperar a Chilexpress:** mirar la **factura de Mónica por los $10.900**: si muestra *neto $9.160 + IVA $1.740*, el precio de mesón (y por tanto el de la API general) incluye IVA. Y la **primera factura mensual de la TCC** mostrará si los $9.546 se facturan como neto (+IVA) o bruto.
- **No se modificaron precios ni se agregó IVA**, como pediste.

## 13. Pendientes técnicos: qué se resolvió en código y qué no

| Pendiente | Estado |
|---|---|
| Servicios de devolución podían elegirse | **Corregido**: `isReturnService` + selección solo de ida (`shipping-service.ts`). |
| Valor declarado distinto en cotización y OT | **Corregido**: `resolveDeclaredWorth` único para ambos. |
| Reimpresión: mensaje confuso | **Corregido**: avisa que Chilexpress solo reimprime en *Pre-Recepción* (dato oficial) y registra el error sin datos sensibles. |
| Despachos hechos a mano sin trazabilidad (caso ORD-0048) | **Agregado**: "Registrar OT y marcar enviado" en el detalle del pedido (`POST /api/admin/pedidos/[id]/despacho-manual`). No llama a Chilexpress; guarda la OT, deja nota y deshabilita la etiqueta automática (evita una segunda OT). |
| Marketplace/seller RUT | **Confirmado por documento oficial**: "orientado a clientes con modelo Marketplace" → no aplica a Crecer; omitidos. |
| Certificados | **Resuelto a nivel de diseño**: el certificado se crea solo, se renueva una vez al día (máx. 750 OT) y sirve para agendar retiros en el Portal Empresa. No hay que cerrarlo para dejar paquetes en sucursal. Hoy no se guarda el número (ver abajo). |
| Cancelación de OT | No está en los contratos OpenAPI (solo en Postman). No se implementa sin documentación. |
| Guardar certificado y la lista de tarifas en el pedido | **No hecho**: requiere agregar columnas a `orders` (migración en producción). Recomendado, pero lo dejo para tu autorización. |
| Correo "pedido enviado" con número de OT | **No hecho**: `sendOrderShippedEmail` existe y nunca se llama; es decisión de negocio (¿al generar etiqueta o al despachar?). |
| Estado "etiqueta lista" vs "enviado" | **No hecho**: cambia el flujo acordado. |
| Variables de Chilexpress en Preview de Vercel | **Acción tuya** en Vercel; el código ya bloquea OT reales fuera de producción. |

## 14. Lo que solo puede responder Chilexpress (lista final)

1. ¿Nuestra TCC de producción está habilitada para **crear OT con el servicio 53 (BASCX)**? (El cotizador nos lo ofrece.)
2. ¿Cuál es la **tarifa del convenio** (Anexo de Tarifas) para BASCX ANTO→SFEL, 0,75 kg? ¿Coincide con $9.546?
3. ¿Las tarifas del cotizador (empresa y general) **incluyen IVA**? ¿Y las que se facturan por TCC?
4. Reembolso o cargo a la TCC de los **$10.900** pagados en mesón por ORD-0048 (con la factura).
5. Que los intentos fallidos de hoy (HTTP 400, código -16) **no generaron OT ni cobro**.
6. Habilitación de **webhooks/seguimiento** para nuestra cuenta (y la anulación de OT por API, que no figura en el contrato).

Preguntas que **ya no** hace falta enviar: marketplace/seller (respondido por documento), cierre de certificados (no necesario para sucursal), qué es el servicio 53 (resuelto), cómo excluir devolución (resuelto con `deliveryTime`/filtro), qué `declaredContent` corresponde a libros (hoy 1 = Artículos personales; no se observó efecto en el precio, pero no hay confirmación).

---

# Tercera ronda (1-dic-2026, noche): flujo logístico, correo, trazabilidad y seguimiento

Decisión del dueño: **no se modifican los precios del despacho.** Todo lo de esta ronda está en localhost, sin commit, sin despliegue, sin migración aplicada y sin OT reales.

## 15. Etiqueta ≠ despacho

- **Antes:** generar la OT pasaba el pedido directo a "enviado".
- **Ahora:** generar la etiqueta deja el pedido en **"Preparando"**, con su OT, etiqueta y certificado disponibles (`shipping-admin-service.ts`, `generateChilexpressOtAdmin`).
- Cuando la administradora entrega el paquete a Chilexpress, pulsa **"Marcar como enviado (ya entregué el paquete)"** en el detalle del pedido (usa el cambio de estado existente, con `try/catch/finally`).
- También se puede pasar de "pagado" a "enviado" directo (despachos hechos a mano) y registrar la OT después.
- Dashboard: nueva fila **"Preparando"** (antes esos pedidos no se contaban). Lista de pedidos: mensajes actualizados. Transiciones de `order-service.ts` y `order-admin-service.ts` actualizadas (en "preparando" un pedido de despacho puede pasar a "enviado" o "cancelado").

## 16. Correo "tu pedido está en camino"

- Se envía **al pasar un pedido de despacho a "enviado"** (cambio de estado) y **al registrar una OT manual** (que también marca "enviado"). Lleva el **número de OT** y un botón al **sitio oficial de seguimiento**.
- **Enlace:** Chilexpress **no publica un enlace directo** que rellene el número (solo el formulario de `https://www.chilexpress.cl/estado-envio-paquete-courier`; `/seguimiento` da 404). El correo apunta a esa página e indica el número; no se inventó ningún parámetro. Si Chilexpress confirma un enlace directo, se cambia una constante (`CHILEXPRESS_TRACKING_PAGE_URL`).
- **Sin duplicados** (`shipment-notification-service.ts`): reserva atómica en la base (`shipped_email_claimed_at` / `shipped_email_sent_at`), liberación si el envío falla, vencimiento de la reserva a los 5 min si el proceso muere, y `idempotencyKey` de Resend por pedido como segunda barrera.
- **Sin OT no se envía y no se "quema" el envío:** si un pedido se marca enviado antes de conocer la OT, el correo sale completo cuando se registra la OT.
- Pedidos con OT manual: el correo sale **una sola vez**, con ese número.
- Además: el nombre y el número de pedido se **escapan** en el HTML del correo (antes se insertaban sin escapar).
- `sendOrderShippedEmail` ahora devuelve `true/false` (antes `void`), para saber si realmente salió.
- El detalle del pedido muestra "Correo de despacho enviado el …" o "aún no se ha enviado".

## 17. Trazabilidad de la cotización (migración `0022_chilexpress_trazabilidad_despacho`)

**NO aplicada en producción.** Son 11 `ADD COLUMN IF NOT EXISTS`, todas nullable, sin tocar nada existente. Validada reproduciendo todo el historial de migraciones en un Postgres real en memoria (PGlite): las 11 columnas quedan creadas y la 0022 se puede correr dos veces sin error.

| Columna en `orders` | Qué guarda |
|---|---|
| `chilexpress_quote_service_value` | Tarifa original del servicio elegido |
| `chilexpress_quote_service_value_discount` | Tarifa con descuento (null si Chilexpress no la informó) |
| `chilexpress_quote_effective_value` | Tarifa considerada por el sistema (descuento si existe, si no la original) |
| `chilexpress_quote_declared_worth` | Valor declarado usado |
| `chilexpress_quoted_at` | Fecha y hora de la cotización |
| `chilexpress_quote_rates` (jsonb) | Todas las opciones de ida que vio el cliente (código, nombre, tarifas) |
| `chilexpress_certificate_number` | Certificado, al generar la OT (o al recuperarla por seguimiento) |
| `chilexpress_ot_attempt_status` / `chilexpress_ot_attempted_at` | Intento de crear OT sin resolver (`creating` / `uncertain`) |
| `shipped_email_claimed_at` / `shipped_email_sent_at` | Reserva y marca de envío del correo de despacho |

Ya existían y se conservan: servicio y código, coberturas, peso y dimensiones (snapshot del paquete), y `shipping_cost` = **lo efectivamente cobrado al cliente**. La cotización se captura en `createOrder` (`buildQuoteSnapshot`, función pura probada) y no se recalcula nunca. El detalle del pedido en el admin muestra el bloque "Cotización original del despacho". **No se expone en la API pública.**

**ORDEN DE DESPLIEGUE OBLIGATORIO:** (1) aplicar la migración 0022 → (2) desplegar el código. Si el código nuevo corre antes que la migración, el checkout y el admin fallan (las consultas y la creación de pedidos usan las columnas nuevas). Con la migración aplicada primero, el código viejo sigue funcionando sin problema (son columnas nuevas y opcionales).

## 18. Consulta individual del estado (sin webhooks): **sí es viable y está implementada**

- Probada con el código real contra QA: `POST /tracking` por número de OT y RUT de la empresa devuelve estado (`EN PRE-RECEPCION`), ubicación, servicio, certificado, historial de eventos y datos de entrega. Con una OT inexistente da -41 y con otro RUT -40.
- **Qué hay:** botón **"Consultar estado en Chilexpress"** en el detalle del pedido (`GET /api/admin/pedidos/[id]/seguimiento`), solo lectura. La OT sale de la base, nunca del navegador. Es **bajo demanda**: no se actualiza solo (para eso harían falta webhooks).
- Reutiliza la clave y el RUT que ya tenemos. En producción necesita `CHILEXPRESS_SENDER_RUT` correcto (ya lo está: el valor aparece en el error de Chilexpress).
- También se usa para reconciliar un intento incierto (buscar la OT por la referencia = número de pedido).
- No se infiere "entregado" automáticamente: el vocabulario de estados de producción no está documentado; solo se muestra lo que Chilexpress informa.

## 19. Protección contra duplicados — verificación y reforzamiento

Hallazgo: la versión anterior dejaba la marca de "incierto" **después** de llamar a Chilexpress; si en ese momento la base fallaba, no quedaba constancia y un reintento duplicaba la OT. **Corregido con el patrón "intención antes de la llamada"** (`ot-guard.ts`):

1. Candado por pedido (dos solicitudes simultáneas → solo una avanza).
2. Se relee el pedido dentro del candado: si ya tiene OT, no se crea otra.
3. Si hay un intento previo sin resolver → no se crea a ciegas: se consulta Chilexpress por la referencia; si la OT existe se **adopta** (guardando OT, etiqueta y certificado); si no se puede confirmar, se **bloquea**.
4. **Antes** de llamar a Chilexpress se escribe el intento (`creating`) con una conexión aparte (no depende de la transacción). **Si no se puede escribir, no se llama a Chilexpress.**
5. Resultado: éxito → se guarda y se limpia; rechazo explícito o error previo al envío → se limpia (reintento seguro); incierto o falla al guardar → queda marcado.
6. Si algo falla después de dejar constancia (incluido el commit), el mensaje avisa que la OT pudo crearse y el pedido queda bloqueado; **"Permitir reintentar"** (solo tras revisar el Portal Empresa) o **"Registrar OT"** lo destraban.

Casos cubiertos por pruebas automáticas (12): camino feliz y orden (intención antes de crear), dos solicitudes simultáneas, OT ya existente, intención que no se puede escribir (no se llama a Chilexpress), rechazo, datos inválidos, timeout con y sin OT creada, consulta de reconciliación caída, **falla de persistencia tras crear la OT**, **peor caso: fallan guardar y marcar incierto (la intención previa igual bloquea)** y proceso muerto a mitad de camino.

Límite honesto: la **contención real entre dos conexiones** (el candado `pg_try_advisory_xact_lock`) no se pudo probar localmente, porque `.env.local` es la base de producción y PGlite es de una sola conexión. Se probó que el SQL corre y se adquiere el candado, y la lógica con un candado simulado. Conviene una prueba de doble clic real en el primer despacho.

## 20. Pruebas ejecutadas (localhost, sin tocar producción)

| Verificación | Resultado |
|---|---|
| `npm run test:shipping` | **83/83** (antes 64) |
| `npx tsc --noEmit` | sin errores |
| `npm run lint` | sin errores; 1 warning previo (`integrations/email/index.ts`) |
| Migración + SQL real (PGlite) | 11 columnas OK, idempotente; reserva del correo: solo uno gana, se retoma tras 6 min, nunca reenvía, no avisa si no está "enviado" |
| QA real | seguimiento por OT y por referencia, OT inexistente (-41) |
| `npm run build` | **OK** (89/89 páginas; incluye las rutas nuevas `despacho-manual`, `seguimiento` y `descartar-intento`). Solo con la descarga de Google Fonts simulada, porque en este computador falla (ver sección 21) |

## 21. Hallazgos nuevos

1. **API pública de pedidos expone datos personales (preexistente, grave).** `GET /api/ordenes/ORD-00xx` no pide autenticación y devuelve nombre, correo, teléfono, dirección y las **notas internas del admin**; los números de pedido son correlativos y adivinables. No lo toqué (cambiaría la página de confirmación) ni lo consulté en producción para no leer datos de clientes. Recomendado como tarea aparte: devolver solo lo mínimo en la API pública (estado, total, número) o exigir un token del pedido.
2. **Build local:** `next build` falla en este computador al bajar las fuentes de Google (`next/font`, problema ya documentado en memoria). Para comprobar que mi código compila para producción corrí el build simulando solo la descarga de fuentes (resultado en la sección 20). Falta confirmar que Vercel sigue construyendo bien (no pude verificarlo).
3. **Migraciones históricas:** el historial de `drizzle/migrations` no se puede reproducir limpio desde cero (10 sentencias fallan por cambios aplicados a mano antes, p. ej. `shipping_config`, `text_position`). La 0022 no depende de eso.
4. `updateOrderStatus` sobrescribe las notas internas con `null` si el cambio de estado no trae notas (hoy el admin siempre las envía; preexistente).

## 22. Estado de preparación y pasos de despliegue

Orden recomendado (con tu autorización expresa en cada paso):
1. Revisar y aprobar los cambios locales.
2. **Aplicar la migración 0022 en producción** (aditiva; el código viejo no se ve afectado).
3. Commit, push y despliegue.
4. En el admin, para **ORD-0048**: si está "pagado", usar **"Registrar OT y marcar enviado"** con el número de OT que entregó la sucursal. Eso lo marca enviado, guarda la OT (bloquea una segunda etiqueta) y **avisa a la compradora** con su número de seguimiento. **No** usar "Generar etiqueta".
5. Primer despacho con la integración: generar la etiqueta de un pedido real, revisar que quede en "Preparando", imprimir, y luego "Marcar como enviado" → comprobar el correo.

## 23. Lo que sigue siendo consulta a Chilexpress

Se mantiene la lista de la sección 14, más:
- ¿Existe un **enlace directo de seguimiento** que reciba el número de OT? (hoy el correo apunta al formulario).
- ¿Cuál es la **lista de estados** de producción y cuál equivale a "entregado"? (permitiría automatizar el cierre).
