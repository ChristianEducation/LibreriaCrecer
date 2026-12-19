import { NextResponse } from "next/server";

import { discardOtAttemptAdmin } from "@/features/admin/services/shipping-admin-service";

type Params = { id: string };

/**
 * "Permitir reintentar": la administradora confirma que NO existe una OT para un intento sin resolver.
 * Solo borra la marca del intento; no llama a Chilexpress. Protegida por el middleware de admin.
 */
export async function POST(_: Request, context: { params: Promise<Params> }) {
  try {
    const { id } = await context.params;
    const result = await discardOtAttemptAdmin(id);

    if (!result.success) {
      const status = result.code === "order_not_found" ? 404 : ["already_exists", "generation_in_progress", "no_attempt"].includes(result.code) ? 409 : 400;
      return NextResponse.json({ error: result.code, message: result.message }, { status });
    }

    return NextResponse.json({ data: result.data });
  } catch (error) {
    console.error("POST /api/admin/pedidos/[id]/descartar-intento failed", error);
    return NextResponse.json({ error: "internal_server_error", message: "No se pudo limpiar el intento." }, { status: 500 });
  }
}
