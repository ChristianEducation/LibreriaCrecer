import { NextResponse } from "next/server";
import { z } from "zod";

import { registerManualTransportOrderAdmin } from "@/features/admin/services/shipping-admin-service";

type Params = { id: string };

const BodySchema = z.object({ transportOrderNumber: z.string().trim().min(1).max(40) });

/**
 * Registra una OT creada fuera de la integracion (sucursal / Portal Empresa). No llama a Chilexpress.
 * Protegida por el middleware de admin (/api/admin/*).
 */
export async function POST(request: Request, context: { params: Promise<Params> }) {
  try {
    const { id } = await context.params;
    const parsed = BodySchema.safeParse(await request.json().catch(() => null));

    if (!parsed.success) {
      return NextResponse.json({ error: "validation_error", message: "Indica el numero de OT." }, { status: 400 });
    }

    const result = await registerManualTransportOrderAdmin(id, parsed.data.transportOrderNumber);

    if (!result.success) {
      const status = result.code === "order_not_found" ? 404 : ["already_exists", "generation_in_progress"].includes(result.code) ? 409 : 400;
      return NextResponse.json({ error: result.code, message: result.message }, { status });
    }

    return NextResponse.json({ data: result.data });
  } catch (error) {
    console.error("POST /api/admin/pedidos/[id]/despacho-manual failed", error);
    return NextResponse.json({ error: "internal_server_error", message: "No se pudo registrar la OT." }, { status: 500 });
  }
}
