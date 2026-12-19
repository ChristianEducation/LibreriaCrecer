import assert from "node:assert/strict";
import test from "node:test";

import { normalizeRateOption } from "../src/integrations/shipping/chilexpress/client";
import { parseManualTransportOrderNumber } from "../src/integrations/shipping/chilexpress/shipment-rules";
import { buildQuoteSnapshot, isReturnService, resolveDeclaredWorth, selectLowestEffectiveRate } from "../src/features/checkout/services/shipping-service";

// Fixture: respuesta REAL de produccion (/api/shipping/cotizar, 1-dic-2026) para ORD-0048:
// ANTO -> SFEL, 2 libros, Caja S 8x20x25 cm, 0.75 kg, valor declarado $88.000.
const ord0048Rates = [
  { serviceTypeCode: 53, serviceDescription: "BASCX en 3 días háb.", serviceValue: "9546", serviceValueDiscount: "9546" },
  { serviceTypeCode: 5, serviceDescription: "XTRE hasta 3 días háb.", serviceValue: "13371", serviceValueDiscount: "13371" },
  { serviceTypeCode: 16, serviceDescription: "XTRE Log Dev hasta 3 días háb", serviceValue: "13371", serviceValueDiscount: "13371" },
  { serviceTypeCode: 3, serviceDescription: "Estándar día hab. sig. PM", serviceValue: "15358", serviceValueDiscount: "15358" },
  { serviceTypeCode: 11, serviceDescription: "EDS Entrega sábado sgte.", serviceValue: "15358", serviceValueDiscount: "15358" },
  { serviceTypeCode: 14, serviceDescription: "CHEX Log Dev día sig PM", serviceValue: "15358", serviceValueDiscount: "15358" },
].map((raw) => normalizeRateOption(raw)!);

test("ORD-0048: se elige el servicio 53 (BASCX) por $9.546, el mas barato de los de ida", () => {
  const selected = selectLowestEffectiveRate(ord0048Rates);
  assert.equal(selected?.serviceTypeCode, "53");
  assert.equal(selected?.effectiveValue, 9546);
});

test("los servicios de devolucion (Log Dev / LDEV) se detectan por codigo y por nombre", () => {
  assert.equal(isReturnService({ serviceTypeCode: "14", serviceDescription: "CHEX Log Dev día sig PM" }), true);
  assert.equal(isReturnService({ serviceTypeCode: "16", serviceDescription: "XTRE Log Dev hasta 3 días háb" }), true);
  assert.equal(isReturnService({ serviceTypeCode: "99", serviceDescription: "EXPRESS LDEV" }), true);
  assert.equal(isReturnService({ serviceTypeCode: "43", serviceDescription: "LOG DEV ENC. GRANDES" }), true);
  assert.equal(isReturnService({ serviceTypeCode: "53", serviceDescription: "BASCX en 3 días háb." }), false);
  assert.equal(isReturnService({ serviceTypeCode: "5", serviceDescription: "XTRE hasta 3 días háb." }), false);
});

test("un servicio de devolucion JAMAS se elige aunque sea el mas barato", () => {
  const rates = [
    normalizeRateOption({ serviceTypeCode: 16, serviceDescription: "XTRE Log Dev", serviceValue: "5000" })!,
    normalizeRateOption({ serviceTypeCode: 5, serviceDescription: "XTRE hasta 3 días háb.", serviceValue: "13371" })!,
  ];
  assert.equal(selectLowestEffectiveRate(rates)?.serviceTypeCode, "5");

  const onlyReturns = [normalizeRateOption({ serviceTypeCode: 14, serviceDescription: "CHEX Log Dev", serviceValue: "5000" })!];
  assert.equal(selectLowestEffectiveRate(onlyReturns), null);
});

test("sin tarifas devuelve null", () => {
  assert.equal(selectLowestEffectiveRate([]), null);
});

test("el valor declarado es el mismo al cotizar y al generar la OT (minimo configurado, enteros)", () => {
  assert.equal(resolveDeclaredWorth(88000, 1000), 88000);
  assert.equal(resolveDeclaredWorth(500, 1000), 1000);
  assert.equal(resolveDeclaredWorth(undefined, 1000), 1000);
  assert.equal(resolveDeclaredWorth(0, 1000), 1000);
  assert.equal(resolveDeclaredWorth(1999.6, 1000), 2000);
});

test("numero de OT manual: acepta solo digitos validos, ignora espacios, rechaza 0 y texto", () => {
  assert.equal(parseManualTransportOrderNumber("712678942102"), "712678942102");
  assert.equal(parseManualTransportOrderNumber(" 7126 7894 2102 "), "712678942102");
  assert.equal(parseManualTransportOrderNumber("0"), null);
  assert.equal(parseManualTransportOrderNumber("000000712678"), null);
  assert.equal(parseManualTransportOrderNumber("OT-12345678"), null);
  assert.equal(parseManualTransportOrderNumber("123"), null);
  assert.equal(parseManualTransportOrderNumber(""), null);
  assert.equal(parseManualTransportOrderNumber(null), null);
});

// ---------- Trazabilidad de la cotizacion ----------

test("buildQuoteSnapshot congela servicio, tarifa original, con descuento, efectiva, valor declarado, fecha y opciones", () => {
  const selected = selectLowestEffectiveRate(ord0048Rates)!;
  const quotedAt = new Date("2026-12-01T16:54:08.000Z");
  const outbound = ord0048Rates.filter((rate) => !isReturnService(rate));

  const snapshot = buildQuoteSnapshot({ selectedRate: selected, rates: outbound, declaredWorth: 88000, quotedAt });

  assert.equal(snapshot.chilexpressQuoteServiceValue, 9546);
  assert.equal(snapshot.chilexpressQuoteServiceValueDiscount, 9546); // Chilexpress lo informo (igual al original)
  assert.equal(snapshot.chilexpressQuoteEffectiveValue, 9546);
  assert.equal(snapshot.chilexpressQuoteDeclaredWorth, 88000);
  assert.equal(snapshot.chilexpressQuotedAt, quotedAt);
  assert.equal(snapshot.chilexpressQuoteRates.length, 4, "solo servicios de ida (sin Log Dev)");
  assert.deepEqual(snapshot.chilexpressQuoteRates[0], {
    serviceTypeCode: "53",
    serviceDescription: "BASCX en 3 días háb.",
    serviceValue: 9546,
    serviceValueDiscount: 9546,
    effectiveValue: 9546,
  });
});

test("buildQuoteSnapshot: sin descuento informado queda null y la tarifa efectiva es la original", () => {
  const rate = normalizeRateOption({ serviceTypeCode: 5, serviceDescription: "XTRE", serviceValue: "13371" })!;
  const snapshot = buildQuoteSnapshot({ selectedRate: rate, rates: [rate], declaredWorth: 1000, quotedAt: new Date() });

  assert.equal(snapshot.chilexpressQuoteServiceValue, 13371);
  assert.equal(snapshot.chilexpressQuoteServiceValueDiscount, null);
  assert.equal(snapshot.chilexpressQuoteEffectiveValue, 13371);
});

test("buildQuoteSnapshot: con descuento real, la efectiva es la del descuento y la original se conserva", () => {
  const rate = normalizeRateOption({ serviceTypeCode: 2, serviceDescription: "PRIORITARIO", serviceValue: "8569", serviceValueDiscount: "5713" })!;
  const snapshot = buildQuoteSnapshot({ selectedRate: rate, rates: [rate], declaredWorth: 2333, quotedAt: new Date() });

  assert.equal(snapshot.chilexpressQuoteServiceValue, 8569);
  assert.equal(snapshot.chilexpressQuoteServiceValueDiscount, 5713);
  assert.equal(snapshot.chilexpressQuoteEffectiveValue, 5713);
});
