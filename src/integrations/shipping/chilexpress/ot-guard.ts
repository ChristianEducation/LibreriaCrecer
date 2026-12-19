import { ChilexpressApiError, ChilexpressPreflightError, describeChilexpressError } from "./errors";
import type { ChilexpressShipmentResponse, ChilexpressTrackingResult } from "./types";

/**
 * Proteccion contra OT duplicadas (cada OT es un despacho facturable y Chilexpress NO deduplica
 * por referencia: dos creaciones con la misma referencia producen dos OT).
 *
 * Patron "intencion escrita ANTES de la llamada" (write-ahead):
 *  1. Candado por pedido: dos solicitudes simultaneas no pueden entrar a la vez.
 *  2. Se relee el pedido DENTRO del candado: si ya tiene OT, no se crea otra.
 *  3. Si el pedido tiene un intento previo sin resolver ('creating' o 'uncertain'), NO se crea a
 *     ciegas: se consulta Chilexpress por la referencia (el numero de pedido). Si la OT existe, se
 *     adopta; si no se puede confirmar, se bloquea y se pide verificacion humana.
 *  4. ANTES de llamar a Chilexpress se escribe, de forma durable, el intento ('creating'). Si el
 *     proceso muere, la base falla o hay un timeout despues de que Chilexpress creo la OT, la marca
 *     ya esta escrita y el siguiente intento reconcilia en vez de duplicar. Si no se puede escribir
 *     la intencion, NO se llama a Chilexpress.
 *  5. Resultado: exito -> se guarda OT y se limpia el intento; rechazo explicito o error previo al
 *     envio -> se limpia (reintento seguro); resultado incierto o falla al guardar -> queda marcado.
 *
 * Este modulo no toca base de datos ni red: todo entra por `deps`, asi se prueba sin efectos.
 */

export type OtAttemptStatus = "creating" | "uncertain";

export type GuardedOtFailureCode =
  | "generation_in_progress"
  | "already_exists"
  | "ot_uncertain"
  | "ot_created_not_saved"
  | "chilexpress_rejected"
  | "invalid_shipment_data"
  | "missing_config"
  | "chilexpress_unavailable";

export type GuardedOtResult<T> =
  | { success: true; data: T; adopted: boolean }
  | { success: false; code: GuardedOtFailureCode; message: string };

export type GuardedOtDeps<T> = {
  /** Candado por pedido. false = otra solicitud ya esta generando la OT de este pedido. */
  tryAcquireLock(): Promise<boolean>;
  /** Estado FRESCO del pedido (releido dentro del candado). */
  loadState(): Promise<{ transportOrderNumber: string | null; attemptStatus: OtAttemptStatus | null }>;
  /** Escribe de forma durable el intento 'creating' ANTES de llamar a Chilexpress. Si falla, no se llama. */
  markIntent(): Promise<void>;
  /** Borra el intento (reintento seguro). */
  clearIntent(): Promise<void>;
  /** Marca el intento como 'uncertain'. */
  markUncertain(reason: string): Promise<void>;
  /** Busca en Chilexpress una OT previa por la referencia del pedido. Puede lanzar. */
  lookupExisting(): Promise<ChilexpressTrackingResult>;
  /** Recupera la etiqueta de una OT ya existente (sin crear otra). */
  recoverExisting(transportOrderNumber: string): Promise<ChilexpressShipmentResponse>;
  /** Crea la OT real. */
  create(): Promise<ChilexpressShipmentResponse>;
  /** Guarda OT, etiqueta y certificado en el pedido y limpia el intento. */
  persist(shipment: ChilexpressShipmentResponse, meta: { adopted: boolean }): Promise<T>;
  log(event: string, details: Record<string, unknown>): void;
};

const MSG = {
  inProgress: "Ya hay una generacion de etiqueta en curso para este pedido. Espera unos segundos y recarga la pagina.",
  exists: "Este pedido ya tiene OT Chilexpress.",
  blocked:
    "Un intento anterior de generar la etiqueta quedo sin resolver: Chilexpress pudo haber creado la OT. NO se creo otra para evitar un cobro doble. Revisa el pedido en el Portal Empresa de Chilexpress (referencia = numero de pedido). Si la OT existe, registrala con \"Registrar OT\". Si confirmas que NO existe, usa \"Permitir reintentar\".",
  uncertainNow:
    "Chilexpress no confirmo el resultado (puede haber creado la OT). NO reintentes todavia: revisa el pedido en el Portal Empresa de Chilexpress (referencia = numero de pedido). El pedido quedo bloqueado para evitar una OT duplicada.",
  cannotWriteIntent:
    "No se pudo dejar constancia del intento en la base de datos, asi que no se llamo a Chilexpress. Intenta nuevamente en unos segundos.",
} as const;

function failureFromError(error: unknown): { success: false; code: GuardedOtFailureCode; message: string } {
  if (error instanceof ChilexpressPreflightError) {
    return { success: false, code: error.code, message: error.message };
  }
  if (error instanceof ChilexpressApiError && error.kind === "rejected") {
    return { success: false, code: "chilexpress_rejected", message: `Chilexpress rechazo la solicitud. ${error.message}` };
  }
  return {
    success: false,
    code: "chilexpress_unavailable",
    message: "No se pudo generar la etiqueta por un error interno. Revisa los logs del servidor.",
  };
}

async function safely(deps: { log: GuardedOtDeps<unknown>["log"] }, event: string, action: () => Promise<void>) {
  try {
    await action();
  } catch (error) {
    deps.log(event, describeChilexpressError(error));
  }
}

export async function runGuardedOtCreation<T>(deps: GuardedOtDeps<T>): Promise<GuardedOtResult<T>> {
  const locked = await deps.tryAcquireLock();
  if (!locked) {
    deps.log("lock_busy", {});
    return { success: false, code: "generation_in_progress", message: MSG.inProgress };
  }

  const state = await deps.loadState();
  if (state.transportOrderNumber) {
    return { success: false, code: "already_exists", message: MSG.exists };
  }

  // Intento previo sin resolver (cualquier estado): nunca crear a ciegas. Primero reconciliar.
  if (state.attemptStatus) {
    let existing: ChilexpressTrackingResult | null = null;
    try {
      existing = await deps.lookupExisting();
    } catch (error) {
      deps.log("lookup_failed", describeChilexpressError(error));
    }

    if (existing?.found) {
      let shipment: ChilexpressShipmentResponse;
      try {
        shipment = await deps.recoverExisting(existing.transportOrderNumber);
      } catch (error) {
        deps.log("recover_label_failed", describeChilexpressError(error));
        // La OT existe: se adopta igual; la etiqueta se recupera luego con "Recuperar / reimprimir etiqueta".
        shipment = {
          transportOrderNumber: existing.transportOrderNumber,
          certificateNumber: existing.certificateNumber,
          reference: existing.reference,
          serviceDescription: null,
          apiStatusCode: null,
          detailStatusCode: null,
          generatedOrders: null,
          detailCount: 1,
          labelData: null,
          labelMimeType: null,
          raw: null,
        };
      }
      // El certificado de la consulta es mas confiable que el de una reimpresion (que puede venir vacio).
      shipment = { ...shipment, certificateNumber: shipment.certificateNumber ?? existing.certificateNumber };

      try {
        const data = await deps.persist(shipment, { adopted: true });
        deps.log("adopted_existing_ot", { transportOrderNumber: shipment.transportOrderNumber });
        return { success: true, data, adopted: true };
      } catch (error) {
        deps.log("persist_failed_after_adopt", { ...describeChilexpressError(error), transportOrderNumber: existing.transportOrderNumber });
        return {
          success: false,
          code: "ot_created_not_saved",
          message: `La OT ${existing.transportOrderNumber} existe en Chilexpress pero no se pudo guardar en el pedido. Reintenta; no se creara otra.`,
        };
      }
    }

    return { success: false, code: "ot_uncertain", message: MSG.blocked };
  }

  // Intencion ANTES de la llamada. Sin constancia durable no se llama a Chilexpress.
  try {
    await deps.markIntent();
  } catch (error) {
    deps.log("mark_intent_failed", describeChilexpressError(error));
    return { success: false, code: "chilexpress_unavailable", message: MSG.cannotWriteIntent };
  }

  let shipment: ChilexpressShipmentResponse;
  try {
    shipment = await deps.create();
  } catch (error) {
    deps.log("create_failed", describeChilexpressError(error));

    if (error instanceof ChilexpressApiError && error.kind === "uncertain") {
      await safely(deps, "mark_uncertain_failed", () => deps.markUncertain(error.message));
      return { success: false, code: "ot_uncertain", message: MSG.uncertainNow };
    }

    // Rechazo explicito o error previo al envio: la OT NO existe, el reintento es seguro.
    await safely(deps, "clear_intent_failed", () => deps.clearIntent());
    return failureFromError(error);
  }

  try {
    const data = await deps.persist(shipment, { adopted: false });
    return { success: true, data, adopted: false };
  } catch (error) {
    // La OT YA existe en Chilexpress. La intencion ya esta escrita (paso previo), asi que un reintento
    // la reconcilia por referencia. Ademas se intenta pasar el intento a 'uncertain' y se deja el
    // numero de OT en el log del servidor.
    deps.log("persist_failed_after_create", { ...describeChilexpressError(error), transportOrderNumber: shipment.transportOrderNumber });
    await safely(deps, "mark_uncertain_failed", () => deps.markUncertain(`OT ${shipment.transportOrderNumber} creada pero no guardada`));
    return {
      success: false,
      code: "ot_created_not_saved",
      message: `Chilexpress creo la OT ${shipment.transportOrderNumber} pero no se pudo guardar en el pedido. Anotala: al reintentar se recuperara sin crear otra, o registrala con "Registrar OT".`,
    };
  }
}
