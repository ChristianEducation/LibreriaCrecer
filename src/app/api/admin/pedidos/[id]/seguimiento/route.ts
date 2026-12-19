import { NextResponse } from "next/server";

import { getShipmentTrackingAdmin } from "@/features/admin/services/shipping-admin-service";

type Params = { id: string };

/**
 * Estado actual del envio en Chilexpress (consulta individual). Solo lectura; la OT sale de la base.
 * Protegida por el middleware de admin (/api/admin/*).
 */
export async function GET(_: Request, context: { params: Promise<Params> }) {
  try {
    const { id } = await context.params;
    const result = await getShipmentTrackingAdmin(id);

    if (!result.success) {
      const status = result.code === "order_not_found" ? 404 : result.code === "chilexpress_unavailable" ? 502 : 422;
      return NextResponse.json({ error: result.code, message: result.message }, { status });
    }

    return NextResponse.json({ data: result.data });
  } catch (error) {
    console.error("GET /api/admin/pedidos/[id]/seguimiento failed", error);
    return NextResponse.json({ error: "internal_server_error", message: "No se pudo consultar el seguimiento." }, { status: 500 });
  }
}
