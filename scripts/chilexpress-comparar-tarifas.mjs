// SOLO LECTURA: compara el Cotizador General (/rates/courier) con el Cotizador Empresa (/rates/business)
// para un mismo paquete. NO crea OT, NO cuesta, NO toca la base de datos.
//
// Uso (PowerShell, desde la raiz del proyecto; las variables deben ser las de PRODUCCION):
//   $env:CHILEXPRESS_RATING_API_KEY="<clave de Rating de produccion>"
//   $env:CHILEXPRESS_RATING_ENDPOINT="https://services.wschilexpress.com/rating/api/v1.0"
//   $env:CHILEXPRESS_TCC="<tu TCC>"        # opcional: agrega la comparacion "Empresa CON TCC"
//   node scripts/chilexpress-comparar-tarifas.mjs
// Por defecto usa los parametros de ORD-0048. Para otro paquete:
//   node scripts/chilexpress-comparar-tarifas.mjs ANTO SFEL 0.75 8 20 25 88000
//
// Nunca imprime claves ni la TCC.

const key = process.env.CHILEXPRESS_RATING_API_KEY?.trim();
const base = process.env.CHILEXPRESS_RATING_ENDPOINT?.trim().replace(/\/+$/, "");
const tcc = process.env.CHILEXPRESS_TCC?.trim();
if (!key || !base) {
  console.error("Faltan CHILEXPRESS_RATING_API_KEY y/o CHILEXPRESS_RATING_ENDPOINT.");
  process.exit(1);
}

const [origin = "ANTO", destination = "SFEL", weight = "0.75", height = "8", width = "20", length = "25", declared = "88000"] = process.argv.slice(2);
const common = {
  originCountyCode: origin,
  destinationCountyCode: destination,
  package: { weight, height, width, length },
  productType: 3,
  contentType: 1,
  declaredWorth: String(declared),
  deliveryTime: 0,
};

async function quote(label, path, extra = {}) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Ocp-Apim-Subscription-Key": key },
    body: JSON.stringify({ ...common, ...extra }),
  });
  const json = await res.json().catch(() => null);
  const options = json?.data?.courierServiceOptions ?? [];
  console.log(`\n### ${label} (HTTP ${res.status}, statusCode ${json?.statusCode ?? "?"})`);
  if (!options.length) {
    console.log("  sin servicios:", String(json?.statusDescription ?? json?.message ?? "").slice(0, 120));
    return;
  }
  for (const o of options.sort((a, b) => Number(a.serviceValueDiscount ?? a.serviceValue) - Number(b.serviceValueDiscount ?? b.serviceValue))) {
    console.log(
      `  svc ${String(o.serviceTypeCode).padStart(3)} | ${String(o.serviceDescription).padEnd(34)} | serviceValue ${String(o.serviceValue).padStart(6)} | serviceValueDiscount ${String(o.serviceValueDiscount ?? "-").padStart(6)} | peso facturable ${o.finalWeight}`,
    );
  }
}

console.log(`Paquete: ${origin} -> ${destination}, ${weight} kg, ${height}x${width}x${length} cm, valor declarado ${declared}`);
await quote("COTIZADOR GENERAL  /rates/courier", "/rates/courier");
await quote("COTIZADOR EMPRESA SIN TCC  /rates/business", "/rates/business");
if (tcc) await quote("COTIZADOR EMPRESA CON TCC  /rates/business", "/rates/business", { customerCardNumber: tcc });
console.log(
  "\nRecuerda: segun Chilexpress, estas tarifas NO consideran descuentos ni tarifas especiales acordadas. El valor final lo fija el Anexo de Tarifas del convenio.",
);
