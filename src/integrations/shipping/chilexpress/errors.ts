/**
 * Errores tipados de la integracion Chilexpress.
 *
 * Distincion clave para no duplicar ordenes de transporte (OT):
 *  - "rejected": Chilexpress respondio y rechazo la solicitud (HTTP 4xx o codigo de
 *    error sin OT). La OT NO se creo: reintentar es seguro.
 *  - "uncertain": no sabemos si la OT se creo (timeout, red caida, HTTP 5xx, respuesta
 *    2xx incoherente). Reintentar a ciegas puede crear una OT duplicada y facturable.
 */

export type ChilexpressErrorKind = "rejected" | "uncertain";

/** Enmascara cualquier cosa con forma de clave (32 hex) antes de mostrar o loguear texto. */
export function sanitizeChilexpressText(value: unknown, maxLength = 300): string {
  const text = typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
  return text
    .replace(/\b[0-9a-f]{32}\b/gi, "***")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export class ChilexpressApiError extends Error {
  readonly kind: ChilexpressErrorKind;
  readonly httpStatus: number | null;
  readonly apiStatusCode: number | null;
  readonly apiErrors: string[];

  constructor(
    message: string,
    details: {
      kind: ChilexpressErrorKind;
      httpStatus?: number | null;
      apiStatusCode?: number | null;
      apiErrors?: string[];
    },
  ) {
    super(message);
    this.name = "ChilexpressApiError";
    this.kind = details.kind;
    this.httpStatus = details.httpStatus ?? null;
    this.apiStatusCode = details.apiStatusCode ?? null;
    this.apiErrors = details.apiErrors ?? [];
  }
}

/** Datos propios invalidos o configuracion faltante: se detecta ANTES de llamar a Chilexpress. */
export class ChilexpressPreflightError extends Error {
  readonly code: "invalid_shipment_data" | "missing_config";

  constructor(code: "invalid_shipment_data" | "missing_config", message: string) {
    super(message);
    this.name = "ChilexpressPreflightError";
    this.code = code;
  }
}

/** Resumen seguro para logs: sin payload, sin cabeceras, sin claves, sin datos del cliente. */
export function describeChilexpressError(error: unknown): Record<string, unknown> {
  if (error instanceof ChilexpressApiError) {
    return {
      type: error.name,
      kind: error.kind,
      httpStatus: error.httpStatus,
      apiStatusCode: error.apiStatusCode,
      apiErrors: error.apiErrors,
      message: sanitizeChilexpressText(error.message),
    };
  }

  if (error instanceof ChilexpressPreflightError) {
    return { type: error.name, code: error.code, message: sanitizeChilexpressText(error.message) };
  }

  return {
    type: error instanceof Error ? error.name : typeof error,
    message: sanitizeChilexpressText(error instanceof Error ? error.message : error),
  };
}
