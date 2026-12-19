import { and, eq, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "@/integrations/drizzle";
import { orderCustomers, orders } from "@/integrations/drizzle/schema";
import { CHILEXPRESS_TRACKING_PAGE_URL } from "@/integrations/email/templates/order-shipped";

export type ShippedNotificationOutcome =
  | "sent"
  | "skipped_no_transport_order"
  | "skipped_not_shipped"
  | "already_sent_or_in_progress"
  | "failed";

/** Una reserva de envio mas vieja que esto se considera abandonada (el proceso murio) y se puede retomar. */
export const CLAIM_TTL_MINUTES = 5;

export type ShippedNotificationDeps = {
  /** UPDATE atomico: devuelve la reserva solo a quien la gana. null = ya enviado o reservado por otro. */
  claim(): Promise<{ orderNumber: string; transportOrderNumber: string | null } | null>;
  /** Estado actual del pedido, para distinguir "no esta enviado" de "ya se envio". */
  currentStatus(): Promise<string | null>;
  release(): Promise<void>;
  markSent(): Promise<void>;
  loadCustomer(): Promise<{ name: string; email: string } | null>;
  send(params: { toEmail: string; orderNumber: string; customerName: string; transportOrderNumber: string }): Promise<boolean>;
  log(event: string, details: Record<string, unknown>): void;
};

/**
 * Logica pura del correo "tu pedido esta en camino" (sin base de datos ni red: todo entra por `deps`).
 *
 * Evita duplicados con una RESERVA ATOMICA:
 *   - solo gana quien encuentra `shipped_email_sent_at IS NULL` y ninguna reserva vigente;
 *   - si el envio funciona se marca `shipped_email_sent_at`; si falla, la reserva se libera para reintentar;
 *   - si el proceso muere con la reserva puesta, vence a los CLAIM_TTL_MINUTES y otro intento puede retomarla;
 *   - ademas Resend recibe una idempotencyKey por pedido (segunda barrera).
 * Sin numero de OT NO se envia ni se marca como enviado: asi, si despues se registra la OT, el cliente
 * recibe el correo completo (un correo sin numero de seguimiento no sirve y quemaria el unico envio).
 * Nunca lanza: el cambio de estado ya ocurrio y no debe revertirse por un problema de correo.
 */
export async function runShippedNotification(deps: ShippedNotificationDeps): Promise<ShippedNotificationOutcome> {
  let claimed = false;
  let emailAccepted = false;

  try {
    const claim = await deps.claim();

    if (!claim) {
      const status = await deps.currentStatus();
      return status !== null && status !== "shipped" ? "skipped_not_shipped" : "already_sent_or_in_progress";
    }
    claimed = true;

    if (!claim.transportOrderNumber) {
      await deps.release();
      claimed = false;
      return "skipped_no_transport_order";
    }

    const customer = await deps.loadCustomer();
    if (!customer?.email) {
      await deps.release();
      claimed = false;
      return "failed";
    }

    const sent = await deps.send({
      toEmail: customer.email,
      orderNumber: claim.orderNumber,
      customerName: customer.name,
      transportOrderNumber: claim.transportOrderNumber,
    });

    if (!sent) {
      await deps.release();
      claimed = false;
      return "failed";
    }

    emailAccepted = true;
    await deps.markSent();
    claimed = false;
    return "sent";
  } catch (error) {
    deps.log("error", { message: error instanceof Error ? error.message : String(error) });
    // Si Resend ya acepto el correo NO se libera la reserva (evita reenviar); si el marcado fallo, la
    // idempotencyKey de Resend frena un segundo envio y la reserva vence sola.
    if (claimed && !emailAccepted) {
      try {
        await deps.release();
      } catch {
        // la reserva vence sola a los CLAIM_TTL_MINUTES
      }
    }
    return "failed";
  }
}

/** Condicion SQL de la reserva (exportada para validar el SQL real en pruebas). */
export function buildShippedEmailClaimWhere(orderId: string) {
  return and(
    eq(orders.id, orderId),
    eq(orders.status, "shipped"),
    eq(orders.deliveryMethod, "shipping"),
    isNull(orders.shippedEmailSentAt),
    or(
      isNull(orders.shippedEmailClaimedAt),
      lt(orders.shippedEmailClaimedAt, sql`now() - make_interval(mins => ${CLAIM_TTL_MINUTES})`),
    ),
  );
}

/** Aviso al cliente de que su pedido de despacho paso a "enviado". Ver runShippedNotification. */
export async function notifyOrderShipped(orderId: string): Promise<ShippedNotificationOutcome> {
  return runShippedNotification({
    claim: async () => {
      const [row] = await db
        .update(orders)
        .set({ shippedEmailClaimedAt: new Date() })
        .where(buildShippedEmailClaimWhere(orderId))
        .returning({ orderNumber: orders.orderNumber, transportOrderNumber: orders.chilexpressTransportOrderNumber });
      return row ?? null;
    },
    currentStatus: async () => {
      const [row] = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).limit(1);
      return row?.status ?? null;
    },
    release: async () => {
      await db.update(orders).set({ shippedEmailClaimedAt: null }).where(eq(orders.id, orderId));
    },
    markSent: async () => {
      await db.update(orders).set({ shippedEmailSentAt: new Date() }).where(eq(orders.id, orderId));
    },
    loadCustomer: async () => {
      const [row] = await db
        .select({ firstName: orderCustomers.firstName, lastName: orderCustomers.lastName, email: orderCustomers.email })
        .from(orderCustomers)
        .where(eq(orderCustomers.orderId, orderId))
        .limit(1);
      return row ? { name: `${row.firstName} ${row.lastName}`.trim(), email: row.email } : null;
    },
    send: async ({ toEmail, orderNumber, customerName, transportOrderNumber }) => {
      // Carga diferida: el modulo de correo construye el cliente de Resend al importarse (y falla sin API key).
      const { sendOrderShippedEmail } = await import("@/integrations/email");
      return sendOrderShippedEmail({
        toEmail,
        orderNumber,
        customerName,
        chilexpressTransportOrderNumber: transportOrderNumber,
        trackingUrl: CHILEXPRESS_TRACKING_PAGE_URL,
        idempotencyKey: `order-shipped/${orderId}`,
      });
    },
    log: (event, details) => console.error("[shipped-email]", event, { orderId, ...details }),
  });
}
