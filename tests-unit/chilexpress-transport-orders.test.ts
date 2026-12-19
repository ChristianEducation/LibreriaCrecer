import assert from "node:assert/strict";
import test from "node:test";

import {
  assertTransportOrderCreated,
  buildTransportOrderPayload,
  isValidTransportOrderNumber,
  parseTransportOrderResponse,
} from "../src/integrations/shipping/chilexpress/client";
import { isChilexpressProductionEndpoint, isRealShipmentAllowed } from "../src/integrations/shipping/chilexpress/config";
import { ChilexpressApiError, ChilexpressPreflightError } from "../src/integrations/shipping/chilexpress/errors";
import type { ChilexpressShipmentRequest } from "../src/integrations/shipping/chilexpress/types";

const baseRequest: ChilexpressShipmentRequest = {
  orderNumber: "ORD-0042",
  serviceTypeCode: "3",
  originCoverageCode: "ANTO",
  destinationCoverageCode: "PROV",
  package: { weightKg: 1.5, heightCm: 8, widthCm: 20, lengthCm: 28 },
  declaredWorth: 15000,
  labelType: 2,
  recipient: { name: "Nombre Destinatario", email: "nombreDestinatario@email.cl", phone: "+56 9 1234 5678" },
  address: { street: "AVENIDA MANUEL MONTT", number: "427", apartment: "", commune: "PROVIDENCIA", observation: "" },
  sender: {
    name: "Crecer Libreria",
    email: "contacto@crecerlibreria.cl",
    phone: "56981336797",
    street: "Arturo Prat",
    number: "470",
    apartment: null,
    commune: "Antofagasta",
  },
};

const build = (overrides: Partial<ChilexpressShipmentRequest> = {}) =>
  buildTransportOrderPayload({
    request: { ...baseRequest, ...overrides },
    customerCardNumber: "18578680",
    productType: 3,
    declaredContent: 1,
  });

// ---------- Header ----------

test("el header NO incluye marketplaceRut ni sellerRut (Crecer no es marketplace; ambos son opcionales)", () => {
  const payload = build();

  assert.deepEqual(payload.header, {
    certificateNumber: 0,
    customerCardNumber: "18578680",
    countyOfOriginCoverageCode: "ANTO",
    labelType: 2,
  });
  assert.ok(!("marketplaceRut" in payload.header));
  assert.ok(!("sellerRut" in payload.header));
  assert.ok(!JSON.stringify(payload).includes("Rut"));
});

test("solo incluye los RUT si se piden explicitamente (cuentas Marketplace) y los valida sin DV", () => {
  const withRut = buildTransportOrderPayload({
    request: baseRequest,
    customerCardNumber: "18578680",
    productType: 3,
    declaredContent: 1,
    marketplaceRut: "96756430",
  });
  assert.equal((withRut.header as { marketplaceRut?: string }).marketplaceRut, "96756430");
  assert.ok(!("sellerRut" in withRut.header));

  assert.throws(
    () =>
      buildTransportOrderPayload({
        request: baseRequest,
        customerCardNumber: "18578680",
        productType: 3,
        declaredContent: 1,
        sellerRut: "96.756.430-3",
      }),
    ChilexpressPreflightError,
  );
});

// ---------- Direcciones, contactos y paquete ----------

test("arma direcciones DEST/DEV y contactos D/R como el ejemplo oficial (Postman)", () => {
  const payload = build();

  const [dest, dev] = payload.details[0].addresses;
  assert.equal(dest.addressType, "DEST");
  assert.equal(dest.countyCoverageCode, "PROV");
  assert.equal(dest.streetName, "AVENIDA MANUEL MONTT");
  assert.equal(dest.streetNumber, "427");
  assert.equal(dest.deliveryOnCommercialOffice, false);
  assert.equal(dev.addressType, "DEV");
  assert.equal(dev.countyCoverageCode, "ANTO");
  assert.equal(dev.streetName, "Arturo Prat");

  const [destinatario, remitente] = payload.details[0].contacts;
  assert.equal(destinatario.contactType, "D");
  assert.equal(destinatario.name, "Nombre Destinatario");
  assert.equal(remitente.contactType, "R");
  assert.equal(remitente.name, "Crecer Libreria");
});

test("el telefono se normaliza a solo digitos y respeta el maximo de 15", () => {
  const payload = build();
  assert.equal(payload.details[0].contacts[0].phoneNumber, "56912345678");

  assert.throws(() => build({ recipient: { ...baseRequest.recipient, phone: "1234567890123456" } }), /entre 8 y 15 digitos/);
  assert.throws(() => build({ recipient: { ...baseRequest.recipient, phone: "123" } }), /entre 8 y 15 digitos/);
});

test("el paquete usa tipos numericos, groupReference vacio y la referencia del pedido", () => {
  const payload = build();
  const [pkg] = payload.details[0].packages;

  assert.equal(pkg.weight, 1.5);
  assert.equal(pkg.height, 8);
  assert.equal(pkg.width, 20);
  assert.equal(pkg.length, 28);
  assert.equal(pkg.serviceDeliveryCode, 3);
  assert.equal(pkg.productCode, 3);
  assert.equal(pkg.deliveryReference, "ORD-0042");
  // Contrato: "Para OT individuales, el campo debera enviarse vacio".
  assert.equal(pkg.groupReference, "");
  assert.equal(pkg.declaredValue, 15000);
  assert.equal(pkg.declaredContent, 1);
  assert.ok(!("receivableAmountInDelivery" in pkg));
});

test("redondea peso a 2 decimales y dimensiones a enteros", () => {
  const payload = build({ package: { weightKg: 0.754, heightCm: 8.4, widthCm: 19.6, lengthCm: 27.5 } });
  const [pkg] = payload.details[0].packages;
  assert.equal(pkg.weight, 0.75);
  assert.equal(pkg.height, 8);
  assert.equal(pkg.width, 20);
  assert.equal(pkg.length, 28);
});

test("rechaza datos que Chilexpress no acepta antes de llamar a la red", () => {
  assert.throws(() => build({ address: { ...baseRequest.address, street: "x".repeat(101) } }), /calle de destino/);
  assert.throws(() => build({ address: { ...baseRequest.address, number: "12345678901" } }), /numero de calle de destino/);
  assert.throws(() => build({ serviceTypeCode: "BASCX" }), /servicio/);
  assert.throws(() => build({ package: { weightKg: 0, heightCm: 8, widthCm: 20, lengthCm: 28 } }), /peso/);
  assert.throws(() => build({ originCoverageCode: "ANTOFAGASTA" }), /cobertura de origen/);
  assert.throws(
    () => buildTransportOrderPayload({ request: baseRequest, customerCardNumber: "no-numerica", productType: 3, declaredContent: 1 }),
    /TCC/,
  );
});

// ---------- Aislamiento de ambientes ----------

test("OT reales (host de produccion) solo se permiten en produccion de Vercel; QA siempre", () => {
  const prod = "https://services.wschilexpress.com/transport-orders/api/v1.0";
  const qa = "https://qaservices.wschilexpress.com/transport-orders/api/v1.0";

  // QA y hosts de prueba: permitido en cualquier entorno.
  assert.equal(isRealShipmentAllowed(qa, { NODE_ENV: "development" }), true);
  assert.equal(isRealShipmentAllowed("https://testservices.wschilexpress.com/x", { VERCEL_ENV: "preview" }), true);

  // Produccion de Vercel: permitido.
  assert.equal(isRealShipmentAllowed(prod, { VERCEL_ENV: "production", NODE_ENV: "production" }), true);
  // Preview de Vercel (NODE_ENV tambien es "production" ahi) y localhost: bloqueado.
  assert.equal(isRealShipmentAllowed(prod, { VERCEL_ENV: "preview", NODE_ENV: "production" }), false);
  assert.equal(isRealShipmentAllowed(prod, { VERCEL_ENV: "development" }), false);
  assert.equal(isRealShipmentAllowed(prod, { NODE_ENV: "development" }), false);
  assert.equal(isRealShipmentAllowed(prod, {}), false);
  // Fuera de Vercel pero en un build de produccion: permitido.
  assert.equal(isRealShipmentAllowed(prod, { NODE_ENV: "production" }), true);
  // Escape explicito.
  assert.equal(isRealShipmentAllowed(prod, { NODE_ENV: "development", CHILEXPRESS_ALLOW_REAL_OT: "true" }), true);
  assert.equal(isChilexpressProductionEndpoint(prod), true);
  assert.equal(isChilexpressProductionEndpoint("no es una url"), false);
});

// ---------- Respuesta ----------

const okResponse = (overrides: Record<string, unknown> = {}, detail: Record<string, unknown> = {}) => ({
  data: {
    header: { certificateNumber: 712100832940, countOfGeneratedOrders: 1 },
    detail: [
      {
        transportOrderNumber: 712100833404,
        reference: "ORD-0042",
        serviceDescription: "CHEX",
        label: { labelData: "/9j/4AAQSkZJRgABAQ==", labelType: "Binary" },
        statusCode: 0,
        statusDescription: "Extraccion exitosa",
        ...detail,
      },
    ],
  },
  statusCode: 0,
  statusDescription: "Extraccion exitosa",
  errors: null,
  ...overrides,
});

// Fixture: ejemplo real de respuesta 200 de rest-transport-orders-api.json
test("parsea la respuesta oficial de Generar envio y coacciona transportOrderNumber a string", () => {
  const response = parseTransportOrderResponse(okResponse({}, { reference: "TEST-EOC-17", label: { labelData: "", labelType: "Binary" } }));

  assert.equal(response.transportOrderNumber, "712100833404");
  assert.equal(typeof response.transportOrderNumber, "string");
  assert.equal(response.certificateNumber, "712100832940");
  assert.equal(response.reference, "TEST-EOC-17");
  assert.equal(response.serviceDescription, "CHEX");
  assert.equal(response.apiStatusCode, 0);
  assert.equal(response.detailStatusCode, 0);
  assert.equal(response.generatedOrders, 1);
  assert.equal(response.detailCount, 1);
  // labelData vacio en el fixture -> no hay nada que guardar en Storage.
  assert.equal(response.labelData, null);
  assert.equal(response.labelMimeType, null);
});

test("expone labelData crudo (sin data URI) y detecta el mime", () => {
  const response = parseTransportOrderResponse({
    data: { detail: [{ transportOrderNumber: "99726299584", reference: "27699451457", label: { labelData: "/9j/4AAQSkZJRgABAQ==", labelType: "Binary" } }] },
  });

  assert.equal(response.transportOrderNumber, "99726299584");
  assert.equal(response.labelData, "/9j/4AAQSkZJRgABAQ==");
  assert.equal(response.labelMimeType, "image/jpeg");
});

test("responde con campos null si la API no devuelve detail", () => {
  const response = parseTransportOrderResponse({ data: { header: {} }, statusCode: -1 });
  assert.equal(response.transportOrderNumber, null);
  assert.equal(response.detailCount, 0);
  assert.equal(response.labelData, null);
});

test("acepta una OT creada solo si statusCode=0, detalle=0, una OT valida y la referencia coincide", () => {
  const ok = assertTransportOrderCreated(parseTransportOrderResponse(okResponse()), { reference: "ORD-0042" });
  assert.equal(ok.transportOrderNumber, "712100833404");
});

test("una OT 0 con statusCode 0 NO es una OT valida (incierto: no se marca como enviado)", () => {
  assert.equal(isValidTransportOrderNumber("0"), false);
  assert.equal(isValidTransportOrderNumber("712100833404"), true);

  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse(okResponse({}, { transportOrderNumber: 0 })), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "uncertain",
  );
});

test("statusCode distinto de 0 sin OT = rechazado (se puede reintentar)", () => {
  const rejected = okResponse({ statusCode: -3, statusDescription: "Cobertura no valida", errors: ["detalle"] });
  (rejected.data.detail[0] as Record<string, unknown>).transportOrderNumber = undefined;

  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse(rejected), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "rejected" && /Cobertura no valida/.test(error.message),
  );
});

test("codigo individual distinto de 0 con OT presente = incierto (la OT pudo crearse)", () => {
  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse(okResponse({}, { statusCode: -7 })), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "uncertain",
  );
});

test("referencia distinta, varios detalles o countOfGeneratedOrders != 1 = incierto", () => {
  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse(okResponse({}, { reference: "OTRO-PEDIDO" })), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "uncertain",
  );

  const two = okResponse();
  two.data.detail.push({ ...two.data.detail[0], transportOrderNumber: 712100833405 });
  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse(two), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "uncertain",
  );

  const three = okResponse();
  three.data.header.countOfGeneratedOrders = 2;
  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse(three), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "uncertain",
  );
});

test("respuesta 2xx sin statusCode ni OT = incierto, nunca exito", () => {
  assert.throws(
    () => assertTransportOrderCreated(parseTransportOrderResponse({}), { reference: "ORD-0042" }),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "uncertain",
  );
});
