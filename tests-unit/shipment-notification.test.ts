import assert from "node:assert/strict";
import test from "node:test";

import { buildOrderShippedEmail, CHILEXPRESS_TRACKING_PAGE_URL } from "../src/integrations/email/templates/order-shipped";
import { runShippedNotification, type ShippedNotificationDeps } from "../src/features/checkout/services/shipment-notification-service";

/** Pedido simulado con reserva atomica real (un UPDATE ... WHERE equivalente) y contadores de correos. */
function makeOrder(options: {
  transportOrderNumber?: string | null;
  status?: string;
  sendResult?: boolean | "throw";
  markSentFails?: boolean;
  email?: string | null;
}) {
  const row = {
    status: options.status ?? "shipped",
    ot: options.transportOrderNumber === undefined ? "712100833404" : options.transportOrderNumber,
    claimed: false,
    sent: false,
  };
  const emails: Array<{ toEmail: string; orderNumber: string; customerName: string; transportOrderNumber: string }> = [];
  const logs: string[] = [];

  const deps: ShippedNotificationDeps = {
    claim: async () => {
      if (row.status !== "shipped" || row.sent || row.claimed) return null;
      row.claimed = true;
      return { orderNumber: "ORD-0048", transportOrderNumber: row.ot };
    },
    currentStatus: async () => row.status,
    release: async () => {
      row.claimed = false;
    },
    markSent: async () => {
      if (options.markSentFails) throw new Error("base de datos caida");
      row.sent = true;
    },
    loadCustomer: async () => (options.email === null ? null : { name: "Ana Perez", email: options.email ?? "ana@example.com" }),
    send: async (params) => {
      await new Promise((resolve) => setTimeout(resolve, 10)); // ventana para que otra llamada simultanea intente reservar
      if (options.sendResult === "throw") throw new Error("Resend caido");
      if (options.sendResult === false) return false;
      emails.push(params);
      return true;
    },
    log: (event) => logs.push(event),
  };

  return { row, emails, logs, run: () => runShippedNotification(deps) };
}

test("envia el correo con el numero de seguimiento y lo marca como enviado", async () => {
  const order = makeOrder({});
  assert.equal(await order.run(), "sent");

  assert.equal(order.emails.length, 1);
  assert.equal(order.emails[0].transportOrderNumber, "712100833404");
  assert.equal(order.emails[0].toEmail, "ana@example.com");
  assert.equal(order.row.sent, true);
});

test("NO se duplica: un segundo intento despues del envio no manda nada", async () => {
  const order = makeOrder({});
  await order.run();
  assert.equal(await order.run(), "already_sent_or_in_progress");
  assert.equal(order.emails.length, 1);
});

test("NO se duplica con dos llamadas simultaneas (reserva atomica)", async () => {
  const order = makeOrder({});
  const outcomes = await Promise.all([order.run(), order.run(), order.run()]);

  assert.equal(order.emails.length, 1, "solo un correo");
  assert.equal(outcomes.filter((o) => o === "sent").length, 1);
});

test("pedido con OT registrada manualmente: manda el correo con ese numero, una sola vez", async () => {
  const order = makeOrder({ transportOrderNumber: "712678942102" });
  assert.equal(await order.run(), "sent");
  assert.equal(order.emails[0].transportOrderNumber, "712678942102");
  assert.equal(await order.run(), "already_sent_or_in_progress");
  assert.equal(order.emails.length, 1);
});

test("enviado SIN OT: no se manda ni se quema el envio; al registrar la OT despues, el correo sale completo", async () => {
  const order = makeOrder({ transportOrderNumber: null });
  assert.equal(await order.run(), "skipped_no_transport_order");
  assert.equal(order.emails.length, 0);
  assert.equal(order.row.sent, false);
  assert.equal(order.row.claimed, false, "la reserva se libera");

  order.row.ot = "712678942102"; // la administradora registra la OT
  assert.equal(await order.run(), "sent");
  assert.equal(order.emails.length, 1);
});

test("si el correo falla (Resend), se libera la reserva y se puede reintentar", async () => {
  const order = makeOrder({ sendResult: false });
  assert.equal(await order.run(), "failed");
  assert.equal(order.row.claimed, false);
  assert.equal(order.row.sent, false);

  const retry = makeOrder({});
  retry.row.claimed = false;
  assert.equal(await retry.run(), "sent");
});

test("si Resend lanza una excepcion, nunca se propaga y la reserva se libera", async () => {
  const order = makeOrder({ sendResult: "throw" });
  assert.equal(await order.run(), "failed");
  assert.equal(order.row.claimed, false);
  assert.ok(order.logs.includes("error"));
});

test("si el correo YA se envio pero falla marcarlo, NO se libera la reserva (no se reenvia)", async () => {
  const order = makeOrder({ markSentFails: true });
  assert.equal(await order.run(), "failed");
  assert.equal(order.emails.length, 1);
  assert.equal(order.row.claimed, true, "se conserva la reserva para no reenviar");

  assert.equal(await order.run(), "already_sent_or_in_progress");
  assert.equal(order.emails.length, 1);
});

test("un pedido que no esta enviado no recibe correo", async () => {
  const order = makeOrder({ status: "preparing" });
  assert.equal(await order.run(), "skipped_not_shipped");
  assert.equal(order.emails.length, 0);
});

test("cliente sin correo: no revienta y no marca como enviado", async () => {
  const order = makeOrder({ email: null });
  assert.equal(await order.run(), "failed");
  assert.equal(order.row.sent, false);
});

test("el correo incluye el numero de seguimiento, el enlace oficial y escapa datos del cliente", () => {
  const html = buildOrderShippedEmail({
    orderNumber: "ORD-0048",
    customerName: '<script>alert("x")</script> Ana',
    chilexpressTransportOrderNumber: "712678942102",
  });

  assert.ok(html.includes("712678942102"));
  assert.ok(html.includes(CHILEXPRESS_TRACKING_PAGE_URL));
  assert.ok(!html.includes("<script>"), "el nombre del cliente debe ir escapado");
  assert.ok(html.includes("&lt;script&gt;"));
});
