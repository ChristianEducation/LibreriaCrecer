import assert from "node:assert/strict";
import test from "node:test";

// Aislamiento: ANTES de importar el cliente se pisan las variables de entorno con valores falsos y se
// reemplaza fetch. Aunque el .env.local real (produccion) se cargue con --env-file, estas pruebas NUNCA
// pueden llamar a Chilexpress: el host es .invalid y fetch es un stub.
process.env.CHILEXPRESS_SHIPMENT_API_KEY = "0123456789abcdef0123456789abcdef";
process.env.CHILEXPRESS_SHIPMENT_ENDPOINT = "https://chilexpress.invalid/transport-orders/api/v1.0";
process.env.CHILEXPRESS_TCC = "18578680";
process.env.CHILEXPRESS_SENDER_RUT = "96756430";

type FetchCall = { url: string; method: string; body: Record<string, unknown> | null; headers: Record<string, string> };
const calls: FetchCall[] = [];
let respond: () => Promise<Response> = async () => {
  throw new Error("fetch sin configurar");
};

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  calls.push({
    url: String(input),
    method: String(init?.method),
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    headers: (init?.headers ?? {}) as Record<string, string>,
  });
  return respond();
}) as typeof fetch;

const json = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// require (no import dinamico): tsx compila a CJS y no admite top-level await. Se carga DESPUES de pisar el entorno.
const { createShipment, findTransportOrderByReference, reprintLabel } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../src/integrations/shipping/chilexpress/client") as typeof import("../src/integrations/shipping/chilexpress/client");
const { ChilexpressApiError, ChilexpressPreflightError, sanitizeChilexpressText } =
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../src/integrations/shipping/chilexpress/errors") as typeof import("../src/integrations/shipping/chilexpress/errors");

const request = {
  orderNumber: "ORD-0042",
  serviceTypeCode: "3",
  originCoverageCode: "ANTO",
  destinationCoverageCode: "PROV",
  package: { weightKg: 1.5, heightCm: 8, widthCm: 20, lengthCm: 28 },
  declaredWorth: 15000,
  labelType: 2 as const,
  recipient: { name: "Nombre Destinatario", email: "d@email.cl", phone: "56912345678" },
  address: { street: "AVENIDA MANUEL MONTT", number: "427", apartment: "", commune: "PROVIDENCIA", observation: "" },
  sender: { name: "Crecer", email: "c@email.cl", phone: "56981336797", street: "Arturo Prat", number: "470", apartment: null, commune: "Antofagasta" },
};
const options = { productType: 3, declaredContent: 1 };

const created = (overrides: Record<string, unknown> = {}) => ({
  data: {
    header: { certificateNumber: 712100832940, countOfGeneratedOrders: 1 },
    detail: [{ transportOrderNumber: 712100833404, reference: "ORD-0042", serviceDescription: "CHEX", label: { labelData: "iVBORw0KGgo=", labelType: "Binary" }, statusCode: 0, statusDescription: "Extraccion exitosa" }],
  },
  statusCode: 0,
  statusDescription: "Extraccion exitosa",
  errors: null,
  ...overrides,
});

test("createShipment: manda el body sin RUT, con la clave en cabecera y devuelve la OT validada", async () => {
  calls.length = 0;
  respond = json(200, created());

  const result = await createShipment(request, options);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.ok(calls[0].url.endsWith("/transport-orders"));
  assert.ok(!JSON.stringify(calls[0].body).includes("Rut"), "el payload no debe llevar marketplaceRut ni sellerRut");
  assert.equal((calls[0].body?.header as { customerCardNumber: string }).customerCardNumber, "18578680");
  assert.equal(calls[0].headers["Ocp-Apim-Subscription-Key"], "0123456789abcdef0123456789abcdef");
  assert.equal(result.transportOrderNumber, "712100833404");
  assert.equal(result.certificateNumber, "712100832940");
  assert.equal(result.labelMimeType, "image/png");
});

test("HTTP 400 del contrato (statusCode 90) = rechazado, con el detalle de errors[]", async () => {
  respond = json(400, { statusCode: 90, statusDescription: "El JSON de entrada no es valido", errors: ["The CustomerCardNumber field is required."] });

  await assert.rejects(
    () => createShipment(request, options),
    (error: unknown) =>
      error instanceof ChilexpressApiError &&
      error.kind === "rejected" &&
      error.httpStatus === 400 &&
      error.apiStatusCode === 90 &&
      error.apiErrors[0] === "The CustomerCardNumber field is required." &&
      /CustomerCardNumber/.test(error.message),
  );
});

test("el error de Marketplace de produccion queda como rechazo explicito (no se marca incierto)", async () => {
  respond = json(400, {
    statusCode: -5,
    statusDescription: "Los valores de Rut de Seller [78079331] y Marketplace [78079331] no fueron configurados correctamente como Marketplace",
    errors: null,
  });

  await assert.rejects(
    () => createShipment(request, options),
    (error: unknown) => error instanceof ChilexpressApiError && error.kind === "rejected" && /Marketplace/.test(error.message),
  );
});

test("HTTP 500, timeout y caida de red = INCIERTO (la OT pudo crearse)", async () => {
  respond = json(500, { milliseconds: 0, statusCode: 0, statusDescription: "string", errors: ["string"] });
  await assert.rejects(() => createShipment(request, options), (e: unknown) => e instanceof ChilexpressApiError && e.kind === "uncertain" && e.httpStatus === 500);

  respond = async () => {
    const abort = new Error("aborted");
    abort.name = "AbortError";
    throw abort;
  };
  await assert.rejects(() => createShipment(request, options), (e: unknown) => e instanceof ChilexpressApiError && e.kind === "uncertain" && /tiempo limite/.test(e.message));

  respond = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(() => createShipment(request, options), (e: unknown) => e instanceof ChilexpressApiError && e.kind === "uncertain");
});

test("HTTP 200 con statusCode de error y sin OT = rechazado; con OT 0 = incierto", async () => {
  respond = json(200, { data: null, statusCode: -3, statusDescription: "Cobertura invalida", errors: null });
  await assert.rejects(() => createShipment(request, options), (e: unknown) => e instanceof ChilexpressApiError && e.kind === "rejected");

  respond = json(200, created({ data: { header: { countOfGeneratedOrders: 1 }, detail: [{ transportOrderNumber: 0, reference: "ORD-0042", statusCode: 0 }] } }));
  await assert.rejects(() => createShipment(request, options), (e: unknown) => e instanceof ChilexpressApiError && e.kind === "uncertain");
});

test("datos invalidos se detectan ANTES de llamar a la red", async () => {
  calls.length = 0;
  respond = json(200, created());

  await assert.rejects(
    () => createShipment({ ...request, recipient: { ...request.recipient, phone: "12" } }, options),
    (e: unknown) => e instanceof ChilexpressPreflightError && e.code === "invalid_shipment_data",
  );
  assert.equal(calls.length, 0);
});

test("los mensajes nunca filtran claves: se enmascara todo lo que parezca una API key", async () => {
  assert.equal(sanitizeChilexpressText("clave 0123456789abcdef0123456789abcdef invalida"), "clave *** invalida");

  respond = json(401, { statusCode: 401, message: "Access denied. Subscription key 0123456789abcdef0123456789abcdef is invalid" });
  await assert.rejects(
    () => createShipment(request, options),
    (e: unknown) => e instanceof ChilexpressApiError && e.kind === "rejected" && !e.message.includes("0123456789abcdef0123456789abcdef"),
  );
});

test("reprintLabel: rechaza una respuesta cuya OT no es la pedida", async () => {
  respond = json(200, created({ data: { detail: [{ transportOrderNumber: 999999999999, label: { labelData: "iVBORw0KGgo=" }, statusCode: 0 }] } }));
  await assert.rejects(() => reprintLabel("712100833404", 2), (e: unknown) => e instanceof ChilexpressApiError);

  respond = json(200, created());
  const ok = await reprintLabel("712100833404", 2);
  assert.equal(ok.transportOrderNumber, "712100833404");
});

test("findTransportOrderByReference: encuentra la OT, interpreta -41 como no encontrada y deja pasar fallas tecnicas", async () => {
  calls.length = 0;
  respond = json(200, { data: { transportOrderData: { transportOrderNumber: "712100833404", certificateNumber: "712100832940", reference: "ORD-0042", status: "ADMITIDA" } }, statusCode: 0, errors: null });
  const found = await findTransportOrderByReference("ORD-0042");
  assert.deepEqual(found.found && found.transportOrderNumber, "712100833404");
  assert.ok(calls[0].url.endsWith("/tracking"));
  assert.deepEqual(calls[0].body, { transportOrderNumber: 0, reference: "ORD-0042", rut: 96756430, showTrackingEvents: 0 });

  respond = json(400, { data: null, statusCode: -41, statusDescription: "La OT no se encuentra disponible para consultar", errors: null });
  const missing = await findTransportOrderByReference("ORD-0042");
  assert.equal(missing.found, false);

  respond = async () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(() => findTransportOrderByReference("ORD-0042"), ChilexpressApiError);
});

// Fixture: respuesta REAL de QA (1-dic-2026) de POST /tracking para una OT recien creada ("EN PRE-RECEPCION").
const qaTracking = {
  data: {
    addressData: { destinationCoverageCode: "SAN FELIPE", originCoverageCode: "ANTOFAGASTA", address: "CALLE DESTINO, 123," },
    deliveryData: { receptorRut: "", receptorName: "", deliveryDate: "", deliveryHour: "", deliveryDateTime: "", podUrl: null },
    trackingEvents: [],
    transportOrderData: {
      transportOrderNumber: "712678942102",
      certificateNumber: "712678941520",
      reference: "TEST-QA-1",
      product: "ENCOMIENDA",
      service: "BASCX",
      dimensions: "25 x 20 x 8",
      weight: "0.75",
      status: "EN PRE-RECEPCION",
      locationStatus: "ANTOFAGASTA",
    },
  },
  statusCode: 0,
  statusDescription: "Extraccion exitosa",
  errors: null,
};

test("getTransportOrderTracking: consulta por numero de OT (sin webhooks) y entrega estado, servicio y certificado", async () => {
  const { getTransportOrderTracking } = require("../src/integrations/shipping/chilexpress/client") as typeof import("../src/integrations/shipping/chilexpress/client");
  calls.length = 0;
  respond = json(200, qaTracking);

  const result = await getTransportOrderTracking("712678942102", { includeEvents: true });

  assert.ok(result.found);
  if (result.found) {
    assert.equal(result.status, "EN PRE-RECEPCION");
    assert.equal(result.service, "BASCX");
    assert.equal(result.certificateNumber, "712678941520");
    assert.equal(result.locationStatus, "ANTOFAGASTA");
    assert.deepEqual(result.events, []);
    assert.equal(result.delivery, null);
  }
  assert.ok(calls[0].url.endsWith("/tracking"));
  assert.deepEqual(calls[0].body, { transportOrderNumber: 712678942102, reference: "", showTrackingEvents: 1, rut: 96756430 });
});

test("getTransportOrderTracking: ordena los eventos del mas reciente al mas antiguo y expone la entrega", async () => {
  const { getTransportOrderTracking } = require("../src/integrations/shipping/chilexpress/client") as typeof import("../src/integrations/shipping/chilexpress/client");
  respond = json(200, {
    ...qaTracking,
    data: {
      ...qaTracking.data,
      deliveryData: { receptorName: "ANA PEREZ", deliveryDateTime: "2026-12-05T16:06:00.0000000+00:00" },
      trackingEvents: [
        { eventDateTime: "2026-12-03T09:05:00.0000000+00:00", description: "PIEZA EN RUTA", location: null, motive: null, code: { clientEventDescription: "EN RUTA" } },
        { eventDateTime: "2026-12-05T16:06:00.0000000+00:00", description: "PIEZA ENTREGADA A DESTINATARIO", location: null, motive: null, code: { clientEventDescription: "ENTREGADO" } },
      ],
    },
  });

  const result = await getTransportOrderTracking("712678942102", { includeEvents: true });
  assert.ok(result.found);
  if (result.found) {
    assert.equal(result.events[0].description, "PIEZA ENTREGADA A DESTINATARIO");
    assert.equal(result.events[1].description, "PIEZA EN RUTA");
    assert.equal(result.delivery?.receptorName, "ANA PEREZ");
  }
});

test("getTransportOrderTracking: -41 y -40 son 'no disponible', no fallas; un numero de OT invalido se rechaza antes de llamar", async () => {
  const { getTransportOrderTracking } = require("../src/integrations/shipping/chilexpress/client") as typeof import("../src/integrations/shipping/chilexpress/client");
  respond = json(400, { data: null, statusCode: -41, statusDescription: "La OT no se encuentra disponible para consultar", errors: null });
  const unavailable = await getTransportOrderTracking("712678942102");
  assert.equal(unavailable.found, false);
  assert.equal(!unavailable.found && unavailable.apiStatusCode, -41);

  calls.length = 0;
  await assert.rejects(() => getTransportOrderTracking("0"), ChilexpressPreflightError);
  await assert.rejects(() => getTransportOrderTracking("abc"), ChilexpressPreflightError);
  assert.equal(calls.length, 0);
});
