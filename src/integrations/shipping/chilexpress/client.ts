import {
  assertChilexpressEndpoint,
  assertChilexpressKey,
  chilexpressConfig,
  isRealShipmentAllowed,
  isValidChilexpressRut,
} from "./config";
import { ChilexpressApiError, ChilexpressPreflightError, sanitizeChilexpressText } from "./errors";
import { normalizeShipmentRequest } from "./shipment-rules";
import type {
  ChilexpressCoverageArea,
  ChilexpressCoverageRequest,
  ChilexpressRateOption,
  ChilexpressRateRequest,
  ChilexpressShipmentRequest,
  ChilexpressShipmentResponse,
  ChilexpressTrackingResult,
} from "./types";

const REQUEST_TIMEOUT_MS = 15_000;

function normalizeEndpoint(endpoint: string, path: string): string {
  return `${endpoint}${path.startsWith("/") ? path : `/${path}`}`;
}

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

function getHeaderName(): string {
  return "Ocp-Apim-Subscription-Key";
}

function normalizeRegionCode(regionCode: string | undefined): string {
  const normalized = normalizeText(regionCode ?? "");
  const regionMap: Record<string, string> = {
    "arica y parinacota": "R15",
    tarapaca: "R1",
    antofagasta: "R2",
    atacama: "R3",
    coquimbo: "R4",
    valparaiso: "R5",
    "metropolitana de santiago": "RM",
    metropolitana: "RM",
    "region metropolitana": "RM",
    "o'higgins": "R6",
    ohiggins: "R6",
    maule: "R7",
    nuble: "R16",
    biobio: "R8",
    "la araucania": "R9",
    "los rios": "R14",
    "los lagos": "R10",
    aysen: "R11",
    "magallanes y la antartica chilena": "R12",
    magallanes: "R12",
    "1": "R1",
    "01": "R1",
    r1: "R1",
    "2": "R2",
    "02": "R2",
    r2: "R2",
    "3": "R3",
    "03": "R3",
    r3: "R3",
    "4": "R4",
    "04": "R4",
    r4: "R4",
    "5": "R5",
    "05": "R5",
    r5: "R5",
    "6": "R6",
    "06": "R6",
    r6: "R6",
    "7": "R7",
    "07": "R7",
    r7: "R7",
    "8": "R8",
    "08": "R8",
    r8: "R8",
    "9": "R9",
    "09": "R9",
    r9: "R9",
    "10": "R10",
    r10: "R10",
    "11": "R11",
    r11: "R11",
    "12": "R12",
    r12: "R12",
    "13": "RM",
    rm: "RM",
    "14": "R14",
    r14: "R14",
    "15": "R15",
    r15: "R15",
    "16": "R16",
    r16: "R16",
  };

  return regionMap[normalized] ?? regionCode?.trim() ?? "R2";
}

async function requestChilexpress<TResponse>({
  apiKey,
  endpoint,
  path,
  method,
  body,
}: {
  apiKey: string;
  endpoint: string;
  path: string;
  method: "GET" | "POST";
  body?: Record<string, unknown>;
}): Promise<TResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const url = normalizeEndpoint(endpoint, path);

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          [getHeaderName()]: apiKey,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        cache: "no-store",
      });
    } catch (error) {
      // Timeout o red caida: la solicitud pudo haber llegado y procesarse. Resultado INCIERTO.
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new ChilexpressApiError(
        aborted
          ? "Chilexpress no respondio dentro del tiempo limite."
          : "No se pudo comunicar con Chilexpress.",
        { kind: "uncertain" },
      );
    }

    let payload: (TResponse & ChilexpressEnvelope) | null;
    try {
      payload = (await response.json()) as TResponse & ChilexpressEnvelope;
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const apiStatusCode = typeof payload?.statusCode === "number" ? payload.statusCode : null;
      const description = sanitizeChilexpressText(payload?.statusDescription ?? payload?.message ?? "");
      const apiErrors = (Array.isArray(payload?.errors) ? payload.errors : [])
        .map((entry) => sanitizeChilexpressText(entry))
        .filter(Boolean)
        .slice(0, 10);

      const parts = [
        `Chilexpress respondio HTTP ${response.status}${apiStatusCode !== null && apiStatusCode !== response.status ? ` (codigo ${apiStatusCode})` : ""}`,
        description,
        ...apiErrors,
      ].filter(Boolean);

      // 5xx: el servidor pudo fallar despues de crear la OT -> incierto. 4xx: rechazo explicito.
      throw new ChilexpressApiError(parts.join(": "), {
        kind: response.status >= 500 ? "uncertain" : "rejected",
        httpStatus: response.status,
        apiStatusCode,
        apiErrors,
      });
    }

    // 2xx sin cuerpo JSON legible: el llamador decide si es utilizable.
    return (payload ?? ({} as TResponse & ChilexpressEnvelope)) as TResponse;
  } finally {
    clearTimeout(timeout);
  }
}

type ChilexpressEnvelope = {
  statusCode?: number;
  statusDescription?: string;
  message?: string;
  errors?: unknown;
};

function extractCoverageAreas(payload: unknown): ChilexpressCoverageArea[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const data = "data" in payload ? (payload as { data?: unknown }).data : payload;
  const coverageAreas = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { coverageAreas?: unknown }).coverageAreas)
      ? (data as { coverageAreas: unknown[] }).coverageAreas
      : [];

  return coverageAreas.filter((item): item is ChilexpressCoverageArea => {
    return Boolean(item && typeof item === "object");
  });
}

/**
 * `serviceValueDiscount` es el valor final del servicio segun rest-rating-api.json
 * (solo lo devuelve /rates/business). Si no viene o no es un numero valido, cae a
 * `serviceValue`. `effectiveValue` es lo unico que debe leer el resto del sistema.
 */
export function normalizeRateOption(raw: unknown): ChilexpressRateOption | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  const option = raw as {
    serviceTypeCode?: string | number;
    serviceDescription?: string;
    serviceValue?: string | number;
    serviceValueDiscount?: string | number | null;
    deliveryType?: number;
    conditions?: string;
  };

  const serviceTypeCode = String(option.serviceTypeCode ?? "").trim();
  const serviceValue = Number(option.serviceValue);

  if (!serviceTypeCode || !Number.isFinite(serviceValue)) {
    return null;
  }

  const parsedDiscount =
    option.serviceValueDiscount !== undefined && option.serviceValueDiscount !== null
      ? Number(option.serviceValueDiscount)
      : NaN;
  const serviceValueDiscount = Number.isFinite(parsedDiscount) && parsedDiscount > 0 ? parsedDiscount : null;

  return {
    serviceTypeCode,
    serviceDescription: option.serviceDescription ?? "",
    serviceValue,
    serviceValueDiscount,
    effectiveValue: serviceValueDiscount ?? serviceValue,
    deliveryType: option.deliveryType,
    conditions: option.conditions,
  };
}

function extractRateOptions(payload: unknown): ChilexpressRateOption[] {
  if (!payload || typeof payload !== "object") {
    return [];
  }

  const data = "data" in payload ? (payload as { data?: unknown }).data : payload;
  const options = data && typeof data === "object"
    ? (data as { courierServiceOptions?: unknown }).courierServiceOptions
    : undefined;

  if (!Array.isArray(options)) {
    return [];
  }

  return options
    .map((option) => normalizeRateOption(option))
    .filter((option): option is ChilexpressRateOption => option !== null);
}

/**
 * Detecta el mime type real de `label.labelData` (base64) por su contenido,
 * en vez de asumir un formato fijo. La usa tambien label-storage.ts para
 * decidir la extension del archivo que se sube a Supabase Storage.
 */
export function detectLabelMimeType(base64Data: string): string {
  if (base64Data.startsWith("/9j/")) return "image/jpeg";
  if (base64Data.startsWith("iVBOR")) return "image/png";
  if (base64Data.startsWith("JVBER")) return "application/pdf";
  return "application/octet-stream";
}

type RawTransportOrderDetail = {
  transportOrderNumber?: number | string;
  reference?: string;
  serviceDescription?: string;
  statusCode?: number;
  statusDescription?: string;
  label?: { labelData?: string; labelType?: string } | null;
};

function toFiniteNumberOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** Una OT real son varios digitos y nunca 0 (el contrato la define numeric(12)). */
export function isValidTransportOrderNumber(value: string | null): value is string {
  return value !== null && /^[1-9]\d{5,14}$/.test(value);
}

/**
 * No asume que `transportOrderNumber` es siempre string: la API a veces lo
 * entrega numerico. `labelData` se devuelve crudo (base64) — el llamador
 * decide si lo sube a Storage; este cliente no arma data URIs ni persiste
 * nada (integrations/shipping/chilexpress/label-storage.ts se encarga de eso).
 */
export function parseTransportOrderResponse(payload: unknown): ChilexpressShipmentResponse {
  const data =
    payload && typeof payload === "object" && "data" in payload
      ? (payload as { data?: unknown }).data
      : undefined;

  const apiStatusCode =
    payload && typeof payload === "object" ? toFiniteNumberOrNull((payload as { statusCode?: unknown }).statusCode) : null;
  const headerRaw = data && typeof data === "object" ? (data as { header?: unknown }).header : undefined;
  const header = headerRaw && typeof headerRaw === "object" ? (headerRaw as { certificateNumber?: unknown; countOfGeneratedOrders?: unknown }) : undefined;
  const rawCertificate = header?.certificateNumber;
  const certificateNumber =
    rawCertificate !== undefined && rawCertificate !== null && String(rawCertificate).trim() !== "" && String(rawCertificate) !== "0"
      ? String(rawCertificate)
      : null;
  const generatedOrders = toFiniteNumberOrNull(header?.countOfGeneratedOrders);

  const detailRaw = data && typeof data === "object" ? (data as { detail?: unknown }).detail : undefined;
  const details = Array.isArray(detailRaw) ? detailRaw : detailRaw ? [detailRaw] : [];
  const first = details[0] as RawTransportOrderDetail | undefined;

  if (!first) {
    return {
      transportOrderNumber: null,
      certificateNumber,
      reference: null,
      serviceDescription: null,
      apiStatusCode,
      detailStatusCode: null,
      generatedOrders,
      detailCount: 0,
      labelData: null,
      labelMimeType: null,
      raw: payload,
    };
  }

  // En la CREACION la etiqueta viene dentro del detalle (data.detail[0].label). En la REIMPRESION
  // (probado en QA) `data.detail` es un objeto y la etiqueta viene como hermana: data.label.
  const siblingLabel =
    data && typeof data === "object" ? (data as { label?: { labelData?: string; labelType?: string } | null }).label : undefined;
  const rawLabelData = (first.label ?? siblingLabel)?.labelData?.trim();
  // labelType=2 siempre entrega base64 binario. Si llegara una URL (caso no
  // documentado para este labelType), no se puede decodificar como base64:
  // se descarta para no subir basura a Storage.
  const labelData = rawLabelData && rawLabelData.length > 0 && !/^https?:\/\//i.test(rawLabelData) ? rawLabelData : null;

  return {
    transportOrderNumber:
      first.transportOrderNumber !== undefined && first.transportOrderNumber !== null
        ? String(first.transportOrderNumber)
        : null,
    certificateNumber,
    reference: first.reference ?? null,
    serviceDescription: first.serviceDescription ?? null,
    apiStatusCode,
    detailStatusCode: toFiniteNumberOrNull(first.statusCode),
    generatedOrders,
    detailCount: details.length,
    labelData,
    labelMimeType: labelData ? detectLabelMimeType(labelData) : null,
    raw: payload,
  };
}

/**
 * Valida que una respuesta 2xx de POST /transport-orders sea realmente una OT creada:
 *   - statusCode general = 0 y statusCode del detalle = 0 (si viene),
 *   - exactamente un detalle (enviamos un bulto), con numero de OT valido (>0),
 *   - countOfGeneratedOrders = 1 (si viene) y la referencia devuelta coincide con la nuestra.
 * Si hay una OT valida pero los codigos son incoherentes, el resultado es INCIERTO (la OT puede
 * existir y no hay que reintentar a ciegas). Si no hay OT y hay un codigo de error, fue RECHAZADA.
 */
export function assertTransportOrderCreated(
  response: ChilexpressShipmentResponse,
  expected: { reference: string },
): ChilexpressShipmentResponse {
  const hasOt = isValidTransportOrderNumber(response.transportOrderNumber);
  const generatedOk = response.generatedOrders === null || response.generatedOrders === 1;
  const referenceOk = response.reference === null || response.reference === expected.reference;
  const healthy =
    hasOt &&
    response.apiStatusCode === 0 &&
    (response.detailStatusCode === null || response.detailStatusCode === 0) &&
    response.detailCount === 1 &&
    generatedOk &&
    referenceOk;

  if (healthy) {
    return response;
  }

  const raw = (response.raw && typeof response.raw === "object" ? response.raw : {}) as {
    statusDescription?: unknown;
    errors?: unknown;
  };
  const description = sanitizeChilexpressText(raw.statusDescription ?? "");
  const apiErrors = (Array.isArray(raw.errors) ? raw.errors : []).map((entry) => sanitizeChilexpressText(entry)).filter(Boolean);
  const summary = [
    `Respuesta de Chilexpress no valida para crear la OT (codigo ${response.apiStatusCode ?? "?"}, detalle ${response.detailStatusCode ?? "?"})`,
    description,
    ...apiErrors,
  ]
    .filter(Boolean)
    .join(": ");

  const definitelyRejected =
    !hasOt &&
    ((response.apiStatusCode !== null && response.apiStatusCode !== 0) ||
      (response.detailStatusCode !== null && response.detailStatusCode !== 0));

  throw new ChilexpressApiError(summary, {
    kind: definitelyRejected ? "rejected" : "uncertain",
    apiStatusCode: response.apiStatusCode,
    apiErrors,
  });
}

function getStringField(source: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!source) {
    return undefined;
  }

  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }

  return undefined;
}

export async function getCoverageAreas(regionCode: string | undefined): Promise<ChilexpressCoverageArea[]> {
  assertChilexpressKey(chilexpressConfig.coverageApiKey, "CHILEXPRESS_COVERAGE_API_KEY");
  assertChilexpressEndpoint(chilexpressConfig.coverageEndpoint, "CHILEXPRESS_COVERAGE_ENDPOINT");

  const query = new URLSearchParams({
    RegionCode: normalizeRegionCode(regionCode),
    type: "0",
  });

  const payload = await requestChilexpress<unknown>({
    apiKey: chilexpressConfig.coverageApiKey,
    endpoint: chilexpressConfig.coverageEndpoint,
    path: `/coverage-areas?${query.toString()}`,
    method: "GET",
  });

  return extractCoverageAreas(payload);
}

export async function getCoverageCode(params: ChilexpressCoverageRequest): Promise<string | null> {
  const coverageAreas = await getCoverageAreas(params.regionCode);
  const requestedCommune = normalizeText(params.commune);
  const coverage = coverageAreas.find((area) => {
    return [area.countyName, area.coverageName].some((name) => {
      return name ? normalizeText(name) === requestedCommune : false;
    });
  });

  return coverage?.countyCode ?? null;
}

export async function getRates(params: ChilexpressRateRequest): Promise<ChilexpressRateOption[]> {
  assertChilexpressKey(chilexpressConfig.ratingApiKey, "CHILEXPRESS_RATING_API_KEY");
  assertChilexpressEndpoint(chilexpressConfig.ratingEndpoint, "CHILEXPRESS_RATING_ENDPOINT");

  const payload = await requestChilexpress<unknown>({
    apiKey: chilexpressConfig.ratingApiKey,
    endpoint: chilexpressConfig.ratingEndpoint,
    path: "/rates/business",
    method: "POST",
    // DefinitionRequestBusiness (rest-rating-api.json) tipa package/declaredWorth
    // como string, no numeric — se respeta el contrato tal cual, no lo que
    // "parece razonable".
    body: {
      originCountyCode: params.originCoverageCode,
      destinationCountyCode: params.destinationCoverageCode,
      package: {
        weight: String(params.package.weightKg),
        height: String(params.package.heightCm),
        width: String(params.package.widthCm),
        length: String(params.package.lengthCm),
      },
      productType: params.productType ?? 3,
      contentType: params.contentType ?? 1,
      declaredWorth: String(params.declaredWorth ?? 1000),
      deliveryTime: params.deliveryTime ?? 0,
      // TCC: cuenta empresa de Crecer. Nunca lo manda el frontend.
      customerCardNumber: params.customerCardNumber ?? chilexpressConfig.tcc,
    },
  });

  return extractRateOptions(payload);
}

/**
 * Arma el body oficial de /transport-orders (header + details[].addresses/contacts/packages)
 * segun rest-transport-orders-api.json y el ejemplo "Generar envio" de la coleccion Postman.
 * Exportado como funcion pura para poder testearlo sin llamar a la red.
 *
 * - `marketplaceRut` y `sellerRut` son OPCIONALES en el contrato y Crecer NO es un marketplace:
 *   por defecto se OMITEN del header. Mandar el RUT de la empresa en ambos hacia que Chilexpress
 *   validara una relacion Marketplace/Seller inexistente y rechazara la OT. Solo se incluyen si el
 *   llamador los pasa explicitamente (cuentas Marketplace).
 * - `groupReference` va vacio: el contrato lo reserva para multibulto ("Para OT individuales, el
 *   campo debera enviarse vacio").
 * - Los campos numericos del contrato (peso, medidas, codigos, valor declarado) van como numeros,
 *   igual que en el ejemplo oficial; customerCardNumber y streetNumber van como texto.
 */
export function buildTransportOrderPayload(params: {
  request: ChilexpressShipmentRequest;
  customerCardNumber: string;
  productType: number;
  declaredContent: number;
  marketplaceRut?: string | null;
  sellerRut?: string | null;
}) {
  const { request, productType, declaredContent } = params;
  const shipment = normalizeShipmentRequest(request, params.customerCardNumber);

  const header: {
    certificateNumber: number;
    customerCardNumber: string;
    countyOfOriginCoverageCode: string;
    labelType: 0 | 1 | 2;
    marketplaceRut?: string;
    sellerRut?: string;
  } = {
    certificateNumber: 0,
    customerCardNumber: shipment.customerCardNumber,
    countyOfOriginCoverageCode: shipment.originCoverageCode,
    labelType: request.labelType,
  };

  const marketplaceRut = params.marketplaceRut?.trim();
  const sellerRut = params.sellerRut?.trim();
  if (marketplaceRut) {
    if (!isValidChilexpressRut(marketplaceRut)) {
      throw new ChilexpressPreflightError("invalid_shipment_data", "marketplaceRut debe ir sin puntos ni digito verificador.");
    }
    header.marketplaceRut = marketplaceRut;
  }
  if (sellerRut) {
    if (!isValidChilexpressRut(sellerRut)) {
      throw new ChilexpressPreflightError("invalid_shipment_data", "sellerRut debe ir sin puntos ni digito verificador.");
    }
    header.sellerRut = sellerRut;
  }

  return {
    header,
    details: [
      {
        addresses: [
          {
            addressId: 0,
            countyCoverageCode: shipment.destinationCoverageCode,
            streetName: shipment.destination.streetName,
            streetNumber: shipment.destination.streetNumber,
            supplement: shipment.destination.supplement,
            addressType: "DEST",
            deliveryOnCommercialOffice: false,
            observation: shipment.destination.observation,
          },
          {
            addressId: 0,
            countyCoverageCode: shipment.originCoverageCode,
            streetName: shipment.sender.streetName,
            streetNumber: shipment.sender.streetNumber,
            supplement: shipment.sender.supplement,
            addressType: "DEV",
            deliveryOnCommercialOffice: false,
            observation: "",
          },
        ],
        contacts: [
          {
            name: shipment.recipient.name,
            phoneNumber: shipment.recipient.phone,
            mail: shipment.recipient.mail,
            contactType: "D",
          },
          {
            name: shipment.senderContact.name,
            phoneNumber: shipment.senderContact.phone,
            mail: shipment.senderContact.mail,
            contactType: "R",
          },
        ],
        packages: [
          {
            weight: shipment.package.weight,
            height: shipment.package.height,
            width: shipment.package.width,
            length: shipment.package.length,
            serviceDeliveryCode: shipment.package.serviceDeliveryCode,
            productCode: productType,
            deliveryReference: shipment.package.deliveryReference,
            groupReference: "",
            declaredValue: shipment.package.declaredValue,
            declaredContent,
          },
        ],
      },
    ],
  };
}

export async function createShipment(
  request: ChilexpressShipmentRequest,
  options: { productType: number; declaredContent: number },
): Promise<ChilexpressShipmentResponse> {
  // Todo lo que falla antes de la llamada es ChilexpressPreflightError: sabemos que NO se envio nada.
  for (const [value, name] of [
    [chilexpressConfig.shipmentApiKey, "CHILEXPRESS_SHIPMENT_API_KEY"],
    [chilexpressConfig.shipmentEndpoint, "CHILEXPRESS_SHIPMENT_ENDPOINT"],
    [chilexpressConfig.tcc, "CHILEXPRESS_TCC"],
  ] as const) {
    if (!value) {
      throw new ChilexpressPreflightError("missing_config", `${name} es obligatoria para generar la etiqueta Chilexpress.`);
    }
  }

  if (!isRealShipmentAllowed(chilexpressConfig.shipmentEndpoint)) {
    throw new ChilexpressPreflightError(
      "missing_config",
      "Bloqueado: este entorno (localhost o preview) apunta a Chilexpress de PRODUCCION y crearia un despacho real y facturable. Usa el ambiente QA con credenciales de prueba.",
    );
  }

  const body = buildTransportOrderPayload({
    request,
    customerCardNumber: chilexpressConfig.tcc,
    productType: options.productType,
    declaredContent: options.declaredContent,
  });

  const payload = await requestChilexpress<unknown>({
    apiKey: chilexpressConfig.shipmentApiKey,
    endpoint: chilexpressConfig.shipmentEndpoint,
    path: "/transport-orders",
    method: "POST",
    body,
  });

  return assertTransportOrderCreated(parseTransportOrderResponse(payload), {
    reference: body.details[0].packages[0].deliveryReference,
  });
}

/**
 * Consulta individual (POST /tracking). Solo lectura; no depende de webhooks. Requiere el RUT de la
 * empresa dueña de la OT (sin DV): con otro RUT Chilexpress responde -40; con una OT inexistente o aun
 * no disponible, -41. Se puede consultar por numero de OT o por la referencia que nosotros mandamos
 * (deliveryReference = numero de pedido).
 *
 * OJO: statusCode -41 ("La OT no se encuentra disponible para consultar") no distingue entre
 * "no existe" y "aun no disponible": por eso `found: false` NUNCA se usa como prueba de que se
 * puede crear otra OT sin verificacion humana.
 */
async function requestTracking(body: {
  transportOrderNumber: number;
  reference: string;
  showTrackingEvents: 0 | 1;
}): Promise<ChilexpressTrackingResult> {
  if (!chilexpressConfig.shipmentApiKey || !chilexpressConfig.shipmentEndpoint) {
    throw new ChilexpressPreflightError("missing_config", "Faltan CHILEXPRESS_SHIPMENT_API_KEY / CHILEXPRESS_SHIPMENT_ENDPOINT.");
  }
  if (!isValidChilexpressRut(chilexpressConfig.senderRut)) {
    throw new ChilexpressPreflightError("missing_config", "CHILEXPRESS_SENDER_RUT debe ser el RUT de la empresa sin puntos ni digito verificador.");
  }

  try {
    const payload = await requestChilexpress<unknown>({
      apiKey: chilexpressConfig.shipmentApiKey,
      endpoint: chilexpressConfig.shipmentEndpoint,
      path: "/tracking",
      method: "POST",
      body: { ...body, rut: Number(chilexpressConfig.senderRut) },
    });

    return parseTrackingResponse(payload);
  } catch (error) {
    // 4xx con codigo de negocio (-40 RUT, -41 no disponible): no es una falla tecnica.
    if (error instanceof ChilexpressApiError && error.kind === "rejected") {
      return { found: false, apiStatusCode: error.apiStatusCode, description: sanitizeChilexpressText(error.message) };
    }
    throw error;
  }
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Interpreta data.transportOrderData / trackingEvents / deliveryData. Solo devuelve lo que la UI necesita. */
export function parseTrackingResponse(payload: unknown): ChilexpressTrackingResult {
  const data = payload && typeof payload === "object" ? (payload as { data?: Record<string, unknown> | null }).data : undefined;
  const ot = (data?.transportOrderData ?? undefined) as Record<string, unknown> | undefined;
  const otNumber = ot?.transportOrderNumber !== undefined && ot?.transportOrderNumber !== null ? String(ot.transportOrderNumber).replace(/\.0+$/, "") : null;

  if (!isValidTransportOrderNumber(otNumber)) {
    return { found: false, apiStatusCode: null, description: "Respuesta sin numero de OT." };
  }

  const rawEvents = Array.isArray(data?.trackingEvents) ? (data?.trackingEvents as Array<Record<string, unknown>>) : [];
  const events = rawEvents
    .map((event) => ({
      dateTime: textOrNull(event.eventDateTime),
      description: textOrNull(event.description) ?? "",
      location: textOrNull(event.location),
      motive: textOrNull(event.motive),
      clientDescription: textOrNull((event.code as Record<string, unknown> | undefined)?.clientEventDescription),
    }))
    .filter((event) => event.description !== "")
    .sort((a, b) => (b.dateTime ?? "").localeCompare(a.dateTime ?? ""));

  const deliveryRaw = (data?.deliveryData ?? undefined) as Record<string, unknown> | undefined;
  const receptorName = textOrNull(deliveryRaw?.receptorName);
  const deliveredAt = textOrNull(deliveryRaw?.deliveryDateTime);

  return {
    found: true,
    transportOrderNumber: otNumber,
    certificateNumber: textOrNull(ot?.certificateNumber),
    reference: textOrNull(ot?.reference),
    status: textOrNull(ot?.status),
    service: textOrNull(ot?.service),
    locationStatus: textOrNull(ot?.locationStatus),
    events,
    delivery: receptorName || deliveredAt ? { receptorName, deliveredAt } : null,
  };
}

/** Busca una OT por la referencia que mandamos (numero de pedido). Sirve para reconciliar tras un timeout. */
export async function findTransportOrderByReference(reference: string): Promise<ChilexpressTrackingResult> {
  return requestTracking({ transportOrderNumber: 0, reference, showTrackingEvents: 0 });
}

/** Estado actual (y opcionalmente historial) de una OT existente, por su numero. Solo lectura. */
export async function getTransportOrderTracking(
  transportOrderNumber: string,
  options: { includeEvents?: boolean } = {},
): Promise<ChilexpressTrackingResult> {
  const parsed = Number(transportOrderNumber);
  if (!isValidTransportOrderNumber(transportOrderNumber) || !Number.isSafeInteger(parsed)) {
    throw new ChilexpressPreflightError("invalid_shipment_data", "Numero de OT invalido para consultar el seguimiento.");
  }
  return requestTracking({ transportOrderNumber: parsed, reference: "", showTrackingEvents: options.includeEvents ? 1 : 0 });
}

/**
 * Body de POST /transport-orders-labels (TransportOrderLabelRequest). A
 * diferencia del body de creacion de OT, `transportOrderNumber` va como
 * `number` (no string) segun el schema oficial. Es deliberadamente un
 * objeto plano sin `header`/`details` — no tiene la forma de una creacion
 * de OT, porque no lo es.
 */
export function buildLabelReprintRequest(
  transportOrderNumber: string,
  labelType: 0 | 1 | 2,
): { transportOrderNumber: number; labelType: 0 | 1 | 2 } {
  const parsedOtNumber = Number(transportOrderNumber);

  if (!Number.isFinite(parsedOtNumber)) {
    throw new Error(`transportOrderNumber invalido: "${transportOrderNumber}" no es un numero.`);
  }

  return { transportOrderNumber: parsedOtNumber, labelType };
}

/**
 * Reimpresion/recuperacion de etiqueta para una OT YA EXISTENTE
 * (POST /transport-orders-labels, operationId GenerateLabelForTO). Nunca
 * crea una OT nueva — eso solo lo hace createShipment(). La respuesta tiene
 * exactamente la misma forma que la de creacion, por eso reutiliza
 * parseTransportOrderResponse().
 */
export async function reprintLabel(
  transportOrderNumber: string,
  labelType: 0 | 1 | 2,
): Promise<ChilexpressShipmentResponse> {
  assertChilexpressKey(chilexpressConfig.shipmentApiKey, "CHILEXPRESS_SHIPMENT_API_KEY");
  assertChilexpressEndpoint(chilexpressConfig.shipmentEndpoint, "CHILEXPRESS_SHIPMENT_ENDPOINT");

  const body = buildLabelReprintRequest(transportOrderNumber, labelType);

  const payload = await requestChilexpress<unknown>({
    apiKey: chilexpressConfig.shipmentApiKey,
    endpoint: chilexpressConfig.shipmentEndpoint,
    path: "/transport-orders-labels",
    method: "POST",
    body,
  });

  const parsed = parseTransportOrderResponse(payload);

  // Seguridad: la etiqueta que se guarda debe ser de la OT pedida y la respuesta debe ser exitosa.
  if (
    (parsed.apiStatusCode !== null && parsed.apiStatusCode !== 0) ||
    (parsed.detailStatusCode !== null && parsed.detailStatusCode !== 0) ||
    (parsed.transportOrderNumber !== null && parsed.transportOrderNumber !== String(body.transportOrderNumber))
  ) {
    throw new ChilexpressApiError("Chilexpress devolvio una respuesta de reimpresion no valida para esta OT.", {
      kind: "rejected",
      apiStatusCode: parsed.apiStatusCode,
    });
  }

  return parsed;
}

// Mantenido por si en el futuro se necesita leer campos crudos de una respuesta
// no estandar sin pasar por el parser tipado.
export function getRawStringField(source: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  return getStringField(source, keys);
}
