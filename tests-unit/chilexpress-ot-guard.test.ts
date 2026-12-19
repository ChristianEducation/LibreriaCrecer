import assert from "node:assert/strict";
import test from "node:test";

import { ChilexpressApiError, ChilexpressPreflightError } from "../src/integrations/shipping/chilexpress/errors";
import { runGuardedOtCreation, type GuardedOtDeps, type OtAttemptStatus } from "../src/integrations/shipping/chilexpress/ot-guard";
import type { ChilexpressShipmentResponse, ChilexpressTrackingResult } from "../src/integrations/shipping/chilexpress/types";

const shipment = (ot = "712100833404"): ChilexpressShipmentResponse => ({
  transportOrderNumber: ot,
  certificateNumber: "712100832940",
  reference: "ORD-0042",
  serviceDescription: "BASCX",
  apiStatusCode: 0,
  detailStatusCode: 0,
  generatedOrders: 1,
  detailCount: 1,
  labelData: "iVBORw0KGgo=",
  labelMimeType: "image/png",
  raw: null,
});

const notFound: ChilexpressTrackingResult = { found: false, apiStatusCode: -41, description: "no disponible" };
const found = (ot: string): ChilexpressTrackingResult => ({
  found: true,
  transportOrderNumber: ot,
  certificateNumber: "712100832940",
  reference: "ORD-0042",
  status: "EN PRE-RECEPCION",
  service: "BASCX",
  locationStatus: "ANTOFAGASTA",
  events: [],
  delivery: null,
});

/**
 * Pedido simulado: la "base de datos" es el objeto `db`. `intent` representa la columna
 * chilexpress_ot_attempt_status, que se escribe con una conexion aparte (sobrevive a todo lo que pase despues).
 * Se pueden inyectar fallas en cada punto para simular caidas de la base o del proceso.
 */
function makeOrder(options: {
  create?: () => Promise<ChilexpressShipmentResponse>;
  lookup?: () => Promise<ChilexpressTrackingResult>;
  persistFails?: boolean;
  markIntentFails?: boolean;
  markUncertainFails?: boolean;
  clearIntentFails?: boolean;
  initialAttempt?: OtAttemptStatus | null;
}) {
  const db = { ot: null as string | null, intent: (options.initialAttempt ?? null) as OtAttemptStatus | null, lockHeld: false };
  const calls: string[] = [];
  const counters = { create: 0, persist: 0, lookup: 0, recover: 0 };
  const logs: string[] = [];

  const deps: GuardedOtDeps<{ ot: string | null }> = {
    tryAcquireLock: async () => {
      if (db.lockHeld) return false;
      db.lockHeld = true;
      return true;
    },
    loadState: async () => ({ transportOrderNumber: db.ot, attemptStatus: db.intent }),
    markIntent: async () => {
      calls.push("markIntent");
      if (options.markIntentFails) throw new Error("base de datos caida");
      db.intent = "creating";
    },
    clearIntent: async () => {
      calls.push("clearIntent");
      if (options.clearIntentFails) throw new Error("base de datos caida");
      db.intent = null;
    },
    markUncertain: async () => {
      calls.push("markUncertain");
      if (options.markUncertainFails) throw new Error("base de datos caida");
      db.intent = "uncertain";
    },
    lookupExisting: async () => {
      counters.lookup++;
      return options.lookup ? options.lookup() : notFound;
    },
    recoverExisting: async (ot) => {
      counters.recover++;
      return shipment(ot);
    },
    create: async () => {
      calls.push("create");
      counters.create++;
      await new Promise((resolve) => setTimeout(resolve, 20)); // permite que una 2da solicitud simultanea intente entrar
      return options.create ? options.create() : shipment();
    },
    persist: async (s) => {
      counters.persist++;
      if (options.persistFails) throw new Error("base de datos caida");
      db.ot = s.transportOrderNumber;
      db.intent = null;
      return { ot: db.ot };
    },
    log: (event) => logs.push(event),
  };

  const run = async () => {
    const result = await runGuardedOtCreation(deps);
    db.lockHeld = false; // el candado se libera al cerrar la transaccion
    return result;
  };

  return { db, calls, counters, logs, run };
}

test("camino feliz: deja la intencion ANTES de llamar a Chilexpress, crea una sola OT y limpia el intento", async () => {
  const order = makeOrder({});
  const result = await order.run();

  assert.equal(result.success, true);
  assert.deepEqual(order.calls, ["markIntent", "create"]);
  assert.equal(order.counters.create, 1);
  assert.equal(order.db.ot, "712100833404");
  assert.equal(order.db.intent, null);
});

test("dos solicitudes simultaneas: solo una crea la OT, la otra recibe generation_in_progress", async () => {
  const order = makeOrder({});
  const [a, b] = await Promise.all([order.run(), order.run()]);

  assert.equal(order.counters.create, 1, "Chilexpress solo debe recibir UNA creacion");
  assert.equal([a, b].filter((r) => r.success).length, 1);
  const loser = [a, b].find((r) => !r.success);
  assert.ok(loser && !loser.success && loser.code === "generation_in_progress");
});

test("si el pedido ya tiene OT al entrar al candado, no se crea otra", async () => {
  const order = makeOrder({});
  order.db.ot = "712100833404";

  const result = await order.run();
  assert.ok(!result.success && result.code === "already_exists");
  assert.equal(order.counters.create, 0);
  assert.deepEqual(order.calls, []);
});

test("si NO se puede escribir la intencion, no se llama a Chilexpress", async () => {
  const order = makeOrder({ markIntentFails: true });

  const result = await order.run();
  assert.ok(!result.success && result.code === "chilexpress_unavailable");
  assert.equal(order.counters.create, 0, "sin constancia durable no se contacta a Chilexpress");
});

test("rechazo explicito de Chilexpress: se limpia el intento y el reintento es seguro", async () => {
  const order = makeOrder({
    create: async () => {
      throw new ChilexpressApiError("Chilexpress respondio HTTP 400: mal", { kind: "rejected", httpStatus: 400 });
    },
  });

  const result = await order.run();
  assert.ok(!result.success && result.code === "chilexpress_rejected");
  assert.equal(order.db.intent, null);
  assert.deepEqual(order.calls, ["markIntent", "create", "clearIntent"]);
});

test("datos invalidos o config faltante: error claro, intento limpio", async () => {
  const order = makeOrder({
    create: async () => {
      throw new ChilexpressPreflightError("invalid_shipment_data", "telefono invalido");
    },
  });

  const result = await order.run();
  assert.ok(!result.success && result.code === "invalid_shipment_data" && /telefono/.test(result.message));
  assert.equal(order.db.intent, null);
});

test("timeout: queda 'uncertain' y un reintento NO crea otra OT", async () => {
  const order = makeOrder({
    create: async () => {
      throw new ChilexpressApiError("Chilexpress no respondio dentro del tiempo limite.", { kind: "uncertain" });
    },
  });

  const first = await order.run();
  assert.ok(!first.success && first.code === "ot_uncertain");
  assert.equal(order.db.intent, "uncertain");

  const retry = await order.run(); // Chilexpress aun no confirma (-41): se bloquea
  assert.ok(!retry.success && retry.code === "ot_uncertain" && /Portal Empresa/.test(retry.message));
  assert.equal(order.counters.create, 1, "no debe haber una segunda creacion");
  assert.equal(order.counters.lookup, 1);
});

test("tras un timeout, si Chilexpress si creo la OT: se adopta, se recupera la etiqueta y se limpia el intento", async () => {
  const order = makeOrder({
    create: async () => {
      throw new ChilexpressApiError("timeout", { kind: "uncertain" });
    },
    lookup: async () => found("712100833777"),
  });

  await order.run();
  const retry = await order.run();

  assert.ok(retry.success && retry.adopted);
  assert.equal(order.db.ot, "712100833777");
  assert.equal(order.db.intent, null);
  assert.equal(order.counters.create, 1, "nunca se crea una segunda OT");
  assert.equal(order.counters.recover, 1);
});

test("si falla la consulta de reconciliacion tambien se bloquea (conservador)", async () => {
  const order = makeOrder({
    initialAttempt: "uncertain",
    lookup: async () => {
      throw new ChilexpressApiError("sin red", { kind: "uncertain" });
    },
  });

  const result = await order.run();
  assert.ok(!result.success && result.code === "ot_uncertain");
  assert.equal(order.counters.create, 0);
});

test("FALLA DE PERSISTENCIA tras crear la OT: queda marcado, el mensaje trae el numero y el reintento la recupera sin duplicar", async () => {
  const order = makeOrder({ persistFails: true, lookup: async () => found("712100833404") });
  const first = await order.run();

  assert.ok(!first.success && first.code === "ot_created_not_saved" && /712100833404/.test(first.message));
  assert.equal(order.db.intent, "uncertain");
  assert.equal(order.counters.create, 1);

  // La base se recupera: el reintento reconcilia por referencia y guarda esa OT (no crea otra).
  const healed = makeOrder({ initialAttempt: "uncertain", lookup: async () => found("712100833404") });
  const retry = await healed.run();
  assert.ok(retry.success && retry.adopted);
  assert.equal(healed.db.ot, "712100833404");
  assert.equal(healed.counters.create, 0, "el reintento no vuelve a llamar a crear");
});

test("PEOR CASO: Chilexpress crea la OT y despues fallan guardar Y marcar incierto — la intencion previa igual bloquea el duplicado", async () => {
  const order = makeOrder({ persistFails: true, markUncertainFails: true, lookup: async () => notFound });
  const first = await order.run();

  assert.ok(!first.success && first.code === "ot_created_not_saved");
  // markUncertain fallo, pero la intencion se escribio ANTES de crear: el pedido sigue marcado ('creating').
  assert.equal(order.db.intent, "creating");
  assert.equal(order.db.ot, null);
  assert.equal(order.counters.create, 1);

  // Un nuevo intento no puede crear otra OT aunque Chilexpress todavia diga "no disponible".
  const retry = await order.run();
  assert.ok(!retry.success && retry.code === "ot_uncertain");
  assert.equal(order.counters.create, 1, "jamas se crea una segunda OT");
});

test("el proceso muere a mitad de camino (intento 'creating' sin resolver): el siguiente intento reconcilia, no crea", async () => {
  const dead = makeOrder({ initialAttempt: "creating", lookup: async () => notFound });
  const blocked = await dead.run();
  assert.ok(!blocked.success && blocked.code === "ot_uncertain");
  assert.equal(dead.counters.create, 0);

  const alive = makeOrder({ initialAttempt: "creating", lookup: async () => found("712100833888") });
  const adopted = await alive.run();
  assert.ok(adopted.success && adopted.adopted);
  assert.equal(alive.db.ot, "712100833888");
  assert.equal(alive.counters.create, 0);
});
