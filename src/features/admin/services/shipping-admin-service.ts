import { asc, eq, sql } from "drizzle-orm";

import { createShipment, findTransportOrderByReference, getTransportOrderTracking, reprintLabel } from "@/integrations/shipping/chilexpress/client";
import { ChilexpressApiError, describeChilexpressError } from "@/integrations/shipping/chilexpress/errors";
import { parseManualTransportOrderNumber } from "@/integrations/shipping/chilexpress/shipment-rules";
import { notifyOrderShipped } from "@/features/checkout/services/shipment-notification-service";
import { runGuardedOtCreation } from "@/integrations/shipping/chilexpress/ot-guard";
import { getSignedChilexpressLabelUrl, isLegacyLabelValue, storeChilexpressLabel } from "@/integrations/shipping/chilexpress/label-storage";
import { db } from "@/integrations/drizzle";
import { orderAddresses, orderCustomers, orderItems, orders, shippingConfig, shippingPackages } from "@/integrations/drizzle/schema";
import { calculateShippingCost, getActiveShippingConfig, resolveDeclaredWorth } from "@/features/checkout/services/shipping-service";

type ShippingPackageInput = {
  name: string;
  maxWeightGrams: number;
  packageWeightGrams: number;
  heightCm: number;
  widthCm: number;
  lengthCm: number;
  maxItems: number;
  isDefault?: boolean;
  isActive?: boolean;
};

type ShippingConfigInput = {
  originRegion: string;
  originCommune: string;
  originCoverageCode?: string | null;
  originStreet?: string | null;
  originStreetNumber?: string | null;
  originSupplement?: string | null;
  senderName?: string | null;
  senderPhone?: string | null;
  senderEmail?: string | null;
  estimatedBookWeightGrams: number;
  serviceTypeCode?: string | null;
  declaredWorth: number;
};

function mapPackage(row: typeof shippingPackages.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    maxWeightGrams: row.maxWeightGrams,
    packageWeightGrams: row.packageWeightGrams,
    heightCm: row.dimensions.heightCm,
    widthCm: row.dimensions.widthCm,
    lengthCm: row.dimensions.lengthCm,
    maxItems: row.maxItems,
    isDefault: row.isDefault,
    isActive: row.isActive,
  };
}

/** Delega en la unica fuente de verdad de shipping_config (shipping-service.ts). */
export async function getShippingConfigAdmin() {
  return getActiveShippingConfig();
}

export async function updateShippingConfigAdmin(input: ShippingConfigInput) {
  const [existing] = await db
    .select({ id: shippingConfig.id })
    .from(shippingConfig)
    .where(eq(shippingConfig.provider, "chilexpress"))
    .limit(1);

  const values = {
    provider: "chilexpress",
    originRegion: input.originRegion,
    originCommune: input.originCommune,
    originCoverageCode: input.originCoverageCode || null,
    originStreet: input.originStreet || null,
    originStreetNumber: input.originStreetNumber || null,
    originSupplement: input.originSupplement || null,
    senderName: input.senderName || null,
    senderPhone: input.senderPhone || null,
    senderEmail: input.senderEmail || null,
    estimatedBookWeightGrams: input.estimatedBookWeightGrams,
    serviceTypeCode: input.serviceTypeCode || null,
    declaredWorth: input.declaredWorth,
    isActive: true,
    updatedAt: new Date(),
  };

  if (!existing) {
    const [created] = await db.insert(shippingConfig).values(values).returning();
    return created;
  }

  const [updated] = await db
    .update(shippingConfig)
    .set(values)
    .where(eq(shippingConfig.id, existing.id))
    .returning();

  return updated;
}

export async function getShippingPackagesAdmin() {
  const rows = await db
    .select()
    .from(shippingPackages)
    .orderBy(asc(shippingPackages.isActive), asc(shippingPackages.name));

  return rows.map(mapPackage);
}

export async function createShippingPackageAdmin(input: ShippingPackageInput) {
  const [created] = await db
    .insert(shippingPackages)
    .values({
      name: input.name,
      dimensions: {
        weightKg: input.maxWeightGrams / 1000,
        heightCm: input.heightCm,
        widthCm: input.widthCm,
        lengthCm: input.lengthCm,
      },
      maxWeightGrams: input.maxWeightGrams,
      packageWeightGrams: input.packageWeightGrams,
      maxItems: input.maxItems,
      isDefault: input.isDefault ?? false,
      isActive: input.isActive ?? true,
    })
    .returning();

  return mapPackage(created);
}

export async function updateShippingPackageAdmin(id: string, input: Partial<ShippingPackageInput>) {
  const [current] = await db
    .select()
    .from(shippingPackages)
    .where(eq(shippingPackages.id, id))
    .limit(1);

  if (!current) {
    return null;
  }

  const maxWeightGrams = input.maxWeightGrams ?? current.maxWeightGrams;
  const heightCm = input.heightCm ?? current.dimensions.heightCm;
  const widthCm = input.widthCm ?? current.dimensions.widthCm;
  const lengthCm = input.lengthCm ?? current.dimensions.lengthCm;

  const [updated] = await db
    .update(shippingPackages)
    .set({
      name: input.name ?? current.name,
      dimensions: {
        weightKg: maxWeightGrams / 1000,
        heightCm,
        widthCm,
        lengthCm,
      },
      maxWeightGrams,
      packageWeightGrams: input.packageWeightGrams ?? current.packageWeightGrams,
      maxItems: input.maxItems ?? current.maxItems,
      isDefault: input.isDefault ?? current.isDefault,
      isActive: input.isActive ?? current.isActive,
      updatedAt: new Date(),
    })
    .where(eq(shippingPackages.id, id))
    .returning();

  return mapPackage(updated);
}

export async function deleteShippingPackageAdmin(id: string) {
  const [updated] = await db
    .update(shippingPackages)
    .set({ isActive: false, updatedAt: new Date() })
    .where(eq(shippingPackages.id, id))
    .returning();

  return updated ? mapPackage(updated) : null;
}

export async function generateChilexpressOtAdmin(orderId: string) {
  const [order] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      deliveryMethod: orders.deliveryMethod,
      chilexpressTransportOrderNumber: orders.chilexpressTransportOrderNumber,
      chilexpressServiceTypeCode: orders.chilexpressServiceTypeCode,
      chilexpressServiceDescription: orders.chilexpressServiceDescription,
      chilexpressOriginCoverageCode: orders.chilexpressOriginCoverageCode,
      chilexpressDestinationCoverageCode: orders.chilexpressDestinationCoverageCode,
      chilexpressPackageWeightGrams: orders.chilexpressPackageWeightGrams,
      chilexpressPackageHeightCm: orders.chilexpressPackageHeightCm,
      chilexpressPackageWidthCm: orders.chilexpressPackageWidthCm,
      chilexpressPackageLengthCm: orders.chilexpressPackageLengthCm,
      shippingCost: orders.shippingCost,
      subtotal: orders.subtotal,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order) {
    return { success: false as const, code: "order_not_found", message: "Pedido no encontrado." };
  }

  if (order.deliveryMethod !== "shipping") {
    return { success: false as const, code: "invalid_delivery", message: "Solo pedidos con despacho pueden generar OT." };
  }

  if (order.status !== "paid") {
    return { success: false as const, code: "invalid_status", message: "Solo pedidos pagados pueden generar OT." };
  }

  if (order.chilexpressTransportOrderNumber) {
    return { success: false as const, code: "already_exists", message: "Este pedido ya tiene OT Chilexpress." };
  }

  const [customer] = await db
    .select({
      firstName: orderCustomers.firstName,
      lastName: orderCustomers.lastName,
      email: orderCustomers.email,
      phone: orderCustomers.phone,
    })
    .from(orderCustomers)
    .where(eq(orderCustomers.orderId, order.id))
    .limit(1);

  const [address] = await db
    .select()
    .from(orderAddresses)
    .where(eq(orderAddresses.orderId, order.id))
    .limit(1);

  if (!customer || !address) {
    return { success: false as const, code: "missing_data", message: "Faltan datos de cliente o dirección." };
  }

  const items = await db.select({ quantity: orderItems.quantity }).from(orderItems).where(eq(orderItems.orderId, order.id));
  const totalQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
  const config = await getActiveShippingConfig();

  // Se declara fuera del try: el catch necesita saber si ya se dejo constancia del intento.
  let intentWritten = false;

  try {
    let serviceTypeCode = order.chilexpressServiceTypeCode;
    let serviceDescription = order.chilexpressServiceDescription;
    let originCoverageCode = order.chilexpressOriginCoverageCode;
    let destinationCoverageCode = order.chilexpressDestinationCoverageCode;
    let packageWeightKg =
      order.chilexpressPackageWeightGrams !== null
        ? Math.max(0.1, Math.round((order.chilexpressPackageWeightGrams / 1000) * 100) / 100)
        : null;
    let packageHeightCm = order.chilexpressPackageHeightCm;
    let packageWidthCm = order.chilexpressPackageWidthCm;
    let packageLengthCm = order.chilexpressPackageLengthCm;

    const hasCompleteSnapshot =
      serviceTypeCode !== null &&
      originCoverageCode !== null &&
      destinationCoverageCode !== null &&
      packageWeightKg !== null &&
      packageHeightCm !== null &&
      packageWidthCm !== null &&
      packageLengthCm !== null;

    if (!hasCompleteSnapshot) {
      // Pedido creado antes de esta correccion (sin snapshot guardado al
      // pagar): se resuelve una unica vez ahora, con la misma logica que usa
      // el checkout. Para pedidos nuevos esto nunca deberia ejecutarse.
      const quote = await calculateShippingCost({
        destination: { commune: address.commune, regionCode: address.region },
        quantity: totalQuantity,
        declaredWorth: resolveDeclaredWorth(order.subtotal, config.declaredWorth),
      });

      if (!quote.success) {
        // Propaga el codigo real (puede ser missing_coverage, rates_unavailable
        // o no_compatible_package) — no se fuerza a un unico codigo generico.
        return { success: false as const, code: quote.code, message: quote.message };
      }

      serviceTypeCode = quote.data.selectedRate.serviceTypeCode;
      serviceDescription = quote.data.selectedRate.serviceDescription;
      originCoverageCode = quote.data.originCoverageCode;
      destinationCoverageCode = quote.data.destinationCoverageCode;
      packageWeightKg = quote.data.package.weightKg;
      packageHeightCm = quote.data.package.heightCm;
      packageWidthCm = quote.data.package.widthCm;
      packageLengthCm = quote.data.package.lengthCm;
    }

    if (!serviceTypeCode || !originCoverageCode || !destinationCoverageCode) {
      return { success: false as const, code: "missing_coverage", message: "Faltan datos de cobertura/servicio para generar la OT." };
    }

    if (!config.senderName || !config.senderPhone || !config.senderEmail || !config.originStreet || !config.originStreetNumber) {
      return {
        success: false as const,
        code: "missing_sender_config",
        message: "Falta completar los datos de remitente y direccion de origen en /admin/envios antes de generar OT.",
      };
    }

    const shipmentRequest = {
      orderNumber: order.orderNumber,
      serviceTypeCode,
      originCoverageCode,
      destinationCoverageCode,
      package: {
        weightKg: packageWeightKg!,
        heightCm: packageHeightCm!,
        widthCm: packageWidthCm!,
        lengthCm: packageLengthCm!,
      },
      declaredWorth: resolveDeclaredWorth(order.subtotal, config.declaredWorth),
      labelType: 2 as const,
      recipient: {
        name: `${customer.firstName} ${customer.lastName}`.trim(),
        email: customer.email,
        phone: customer.phone,
      },
      address: {
        street: address.street,
        number: address.number,
        apartment: address.apartment,
        commune: address.commune,
        observation: address.deliveryInstructions,
      },
      sender: {
        name: config.senderName,
        email: config.senderEmail,
        phone: config.senderPhone,
        street: config.originStreet,
        number: config.originStreetNumber,
        apartment: config.originSupplement,
        commune: config.originCommune,
      },
    };

    const log = (event: string, details: Record<string, unknown>) => {
      const logger = event === "lock_busy" || event === "adopted_existing_ot" ? console.warn : console.error;
      // Solo numero de pedido + datos del error ya sanitizados: nunca payload, cabeceras ni datos del cliente.
      logger("[chilexpress:ot]", event, { orderNumber: order.orderNumber, ...details });
    };

    // Todo ocurre dentro de una transaccion que sostiene un candado por pedido: dos solicitudes
    // simultaneas no pueden crear dos OT (la segunda recibe "generation_in_progress").
    // El intento ('creating') se escribe con la conexion `db` (autocommit, fuera de la transaccion del
    // candado) y ANTES de llamar a Chilexpress: asi sobrevive aunque la transaccion o el proceso fallen.
    const setAttempt = async (status: "creating" | "uncertain" | null) => {
      await db
        .update(orders)
        .set({
          chilexpressOtAttemptStatus: status,
          chilexpressOtAttemptedAt: status === null ? null : new Date(),
          updatedAt: new Date(),
        })
        .where(eq(orders.id, order.id));
    };

    const outcome = await db.transaction(async (tx) =>
      runGuardedOtCreation({
        tryAcquireLock: async () => {
          const rows = (await tx.execute(
            sql`select pg_try_advisory_xact_lock(hashtextextended(${`chilexpress-ot:${order.id}`}, 0)) as locked`,
          )) as unknown as Array<{ locked: boolean }>;
          return rows[0]?.locked === true;
        },
        loadState: async () => {
          const [fresh] = await tx
            .select({ ot: orders.chilexpressTransportOrderNumber, attempt: orders.chilexpressOtAttemptStatus })
            .from(orders)
            .where(eq(orders.id, order.id))
            .limit(1);
          const attempt = fresh?.attempt === "creating" || fresh?.attempt === "uncertain" ? fresh.attempt : null;
          return { transportOrderNumber: fresh?.ot ?? null, attemptStatus: attempt };
        },
        markIntent: async () => {
          await setAttempt("creating");
          intentWritten = true;
        },
        clearIntent: () => setAttempt(null),
        markUncertain: async () => setAttempt("uncertain"),
        lookupExisting: () => findTransportOrderByReference(order.orderNumber),
        recoverExisting: (transportOrderNumber) => reprintLabel(transportOrderNumber, 2),
        create: () => createShipment(shipmentRequest, { productType: config.productType, declaredContent: config.contentType }),
        log,
        persist: async (shipment) => {
          if (!shipment.transportOrderNumber) {
            throw new Error("La respuesta no trae numero de OT.");
          }

          // No se guarda el base64/data URI completo en `orders`: se decodifica y
          // sube al bucket privado, y solo el path queda en chilexpress_label_url.
          let chilexpressLabelUrl: string | null = null;
          if (shipment.labelData) {
            try {
              const stored = await storeChilexpressLabel({
                orderNumber: order.orderNumber,
                transportOrderNumber: shipment.transportOrderNumber,
                labelData: shipment.labelData,
              });
              chilexpressLabelUrl = stored?.path ?? null;
            } catch (error) {
              // La OT ya se genero en Chilexpress y no se puede deshacer: no se
              // bloquea el despacho si falla solo el guardado de la etiqueta. Se
              // guarda sin etiqueta y se puede recuperar con "Recuperar / reimprimir etiqueta".
              log("label_storage_failed", { ...describeChilexpressError(error), transportOrderNumber: shipment.transportOrderNumber });
            }
          }

          const [updated] = await tx
            .update(orders)
            .set({
              chilexpressTransportOrderNumber: shipment.transportOrderNumber,
              chilexpressLabelUrl,
              chilexpressCertificateNumber: shipment.certificateNumber,
              chilexpressServiceTypeCode: serviceTypeCode,
              chilexpressServiceDescription: shipment.serviceDescription ?? serviceDescription,
              chilexpressOriginCoverageCode: originCoverageCode,
              chilexpressDestinationCoverageCode: destinationCoverageCode,
              chilexpressOtAttemptStatus: null,
              chilexpressOtAttemptedAt: null,
              // Generar la OT y su etiqueta NO es despachar: el pedido queda en "preparando" (con OT y
              // etiqueta disponibles) hasta que la administradora entregue el paquete a Chilexpress y lo
              // marque como enviado. shippingCost NO se toca: es la tarifa que el cliente ya pago.
              status: "preparing",
              updatedAt: new Date(),
            })
            .where(eq(orders.id, order.id))
            .returning({
              id: orders.id,
              status: orders.status,
              chilexpressTransportOrderNumber: orders.chilexpressTransportOrderNumber,
              chilexpressLabelUrl: orders.chilexpressLabelUrl,
              shippingCost: orders.shippingCost,
            });

          return updated;
        },
      }),
    );

    if (!outcome.success) {
      return { success: false as const, code: outcome.code, message: outcome.message };
    }

    return { success: true as const, data: outcome.data };
  } catch (error) {
    console.error("[chilexpress:ot] unexpected", { orderNumber: order.orderNumber, intentWritten, ...describeChilexpressError(error) });

    // Falla DESPUES de dejar constancia del intento (p. ej. el commit de la transaccion): la OT pudo haberse
    // creado en Chilexpress. Se deja el intento como 'uncertain' (mejor esfuerzo) y se avisa; un reintento
    // reconcilia por referencia en vez de duplicar.
    if (intentWritten) {
      try {
        await db
          .update(orders)
          .set({ chilexpressOtAttemptStatus: "uncertain", chilexpressOtAttemptedAt: new Date(), updatedAt: new Date() })
          .where(eq(orders.id, order.id));
      } catch (markError) {
        console.error("[chilexpress:ot] no se pudo marcar incierto", { orderNumber: order.orderNumber, ...describeChilexpressError(markError) });
      }

      return {
        success: false as const,
        code: "ot_uncertain",
        message:
          "Hubo un error interno despues de contactar a Chilexpress: la OT pudo haberse creado. NO reintentes a ciegas: revisa el pedido en el Portal Empresa (referencia = numero de pedido). El pedido quedo bloqueado para evitar una OT duplicada.",
      };
    }

    // Falla antes de contactar a Chilexpress: se devuelve un mensaje generico (nunca el texto interno).
    return {
      success: false as const,
      code: "chilexpress_unavailable",
      message: "No se pudo generar la etiqueta por un error interno. Revisa los logs del servidor.",
    };
  }
}

export type ChilexpressLabelAccess = { legacy: boolean; url: string };

/**
 * Resuelve como acceder a la etiqueta de un pedido: pedidos nuevos guardan un
 * path de Storage (se firma una URL temporal), pedidos historicos guardan un
 * data URI/URL completo (se devuelve tal cual, sin firmar). Solo debe
 * llamarse desde una ruta ya protegida por el middleware de admin.
 */
export async function getChilexpressLabelAccess(orderId: string): Promise<ChilexpressLabelAccess | null> {
  const [order] = await db
    .select({ chilexpressLabelUrl: orders.chilexpressLabelUrl })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order?.chilexpressLabelUrl) {
    return null;
  }

  if (isLegacyLabelValue(order.chilexpressLabelUrl)) {
    return { legacy: true, url: order.chilexpressLabelUrl };
  }

  const signedUrl = await getSignedChilexpressLabelUrl(order.chilexpressLabelUrl);
  if (!signedUrl) {
    return null;
  }

  return { legacy: false, url: signedUrl };
}

/**
 * Recupera/reimprime la etiqueta de una OT YA EXISTENTE (POST
 * /transport-orders-labels) y la guarda en el bucket privado. NUNCA crea una
 * OT nueva ni llama a /transport-orders — solo usa reprintLabel(), que pega
 * a un endpoint distinto. No toca shippingCost, serviceTypeCode, coberturas,
 * snapshot del paquete ni status: la OT existente es la unica fuente de
 * verdad, esto solo reobtiene su etiqueta.
 */
export async function reprintChilexpressLabelAdmin(orderId: string) {
  const [order] = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      chilexpressTransportOrderNumber: orders.chilexpressTransportOrderNumber,
    })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order) {
    return { success: false as const, code: "order_not_found", message: "Pedido no encontrado." };
  }

  // El numero de OT sale siempre de nuestra BD, nunca de un dato confiado al navegador.
  if (!order.chilexpressTransportOrderNumber) {
    return {
      success: false as const,
      code: "no_transport_order",
      message: "Este pedido todavía no tiene una OT Chilexpress generada.",
    };
  }

  let shipment;
  try {
    shipment = await reprintLabel(order.chilexpressTransportOrderNumber, 2);
  } catch (error) {
    // Info tecnica solo al log del servidor — nunca se expone la API key ni
    // detalles internos al Admin. No se toca la OT ni el pedido.
    console.error("[chilexpress:reprint] fallo", { orderNumber: order.orderNumber, ...describeChilexpressError(error) });

    // Chilexpress solo reimprime mientras la OT esta en "Pre-Recepcion" (antes de recibir el paquete).
    if (error instanceof ChilexpressApiError && error.kind === "rejected") {
      return {
        success: false as const,
        code: "chilexpress_rejected",
        message: `Chilexpress rechazó la reimpresión. Solo se puede reimprimir una etiqueta mientras la OT está en Pre-Recepción (antes de que Chilexpress reciba el paquete). ${error.message}`,
      };
    }

    return {
      success: false as const,
      code: "chilexpress_unavailable",
      message: "Chilexpress no respondió correctamente al solicitar la etiqueta. Puedes intentar nuevamente.",
    };
  }

  if (!shipment.labelData) {
    return {
      success: false as const,
      code: "label_unavailable",
      message: "Chilexpress no devolvió una etiqueta para esta OT.",
    };
  }

  try {
    // Path deterministico por orderNumber/OT + upsert:true en storeChilexpressLabel:
    // reintentar esta operacion siempre sobreescribe el mismo archivo — idempotente.
    const stored = await storeChilexpressLabel({
      orderNumber: order.orderNumber,
      transportOrderNumber: order.chilexpressTransportOrderNumber,
      labelData: shipment.labelData,
    });

    if (!stored) {
      return {
        success: false as const,
        code: "label_unavailable",
        message: "Chilexpress no devolvió una etiqueta válida para esta OT.",
      };
    }

    // Unico campo que se actualiza: la OT existente sigue siendo la fuente
    // de verdad de todo lo demas (servicio, coberturas, paquete, estado).
    const [updated] = await db
      .update(orders)
      .set({ chilexpressLabelUrl: stored.path, updatedAt: new Date() })
      .where(eq(orders.id, order.id))
      .returning({ id: orders.id, chilexpressLabelUrl: orders.chilexpressLabelUrl });

    return { success: true as const, data: updated };
  } catch (error) {
    console.error("reprintChilexpressLabelAdmin: fallo el guardado en Storage", error);
    return {
      success: false as const,
      code: "storage_failed",
      message: "Se obtuvo la etiqueta pero no se pudo guardar. Puedes intentar nuevamente.",
    };
  }
}

/**
 * Registra una OT generada FUERA de la integracion (Portal Empresa o sucursal), p. ej. cuando la etiqueta
 * automatica fallo y el pedido se despacho a mano. Guarda el numero de OT, pasa el pedido a "enviado" (el
 * paquete ya fue entregado a Chilexpress) y manda al cliente el correo con su numero de seguimiento.
 * Sirve para pedidos "paid", "preparing" o ya "shipped" que aun no tienen OT (p. ej. se marcaron enviados a
 * mano antes de conocer el numero). NO llama a Chilexpress. Usa el mismo candado que generar OT y limpia
 * cualquier intento sin resolver. El correo no se duplica: ver notifyOrderShipped (reserva atomica).
 */
export async function registerManualTransportOrderAdmin(orderId: string, rawTransportOrderNumber: string) {
  const transportOrderNumber = parseManualTransportOrderNumber(rawTransportOrderNumber);
  if (!transportOrderNumber) {
    return {
      success: false as const,
      code: "invalid_transport_order",
      message: "El numero de OT debe tener solo digitos (por ejemplo 712678942102) y no puede ser 0.",
    };
  }

  try {
    const result = await db.transaction(async (tx) => {
      const rows = (await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`chilexpress-ot:${orderId}`}, 0)) as locked`,
      )) as unknown as Array<{ locked: boolean }>;
      if (rows[0]?.locked !== true) {
        return { success: false as const, code: "generation_in_progress", message: "Hay una operacion de etiqueta en curso para este pedido. Espera unos segundos." };
      }

      const [order] = await tx
        .select({
          id: orders.id,
          status: orders.status,
          deliveryMethod: orders.deliveryMethod,
          ot: orders.chilexpressTransportOrderNumber,
          notes: orders.adminNotes,
        })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

      if (!order) return { success: false as const, code: "order_not_found", message: "Pedido no encontrado." };
      if (order.deliveryMethod !== "shipping") return { success: false as const, code: "invalid_delivery", message: "Solo pedidos con despacho pueden registrar una OT." };
      if (!["paid", "preparing", "shipped"].includes(order.status)) return { success: false as const, code: "invalid_status", message: "Solo pedidos pagados, en preparacion o enviados (sin OT) pueden registrar una OT manual." };
      if (order.ot) return { success: false as const, code: "already_exists", message: "Este pedido ya tiene OT Chilexpress." };

      const stamp = new Date().toLocaleDateString("es-CL", { timeZone: "America/Santiago" });
      const note = `Despacho manual en Chilexpress (sin integracion). OT ${transportOrderNumber}, registrada el ${stamp}.`;

      const [updated] = await tx
        .update(orders)
        .set({
          chilexpressTransportOrderNumber: transportOrderNumber,
          adminNotes: order.notes ? `${order.notes}\n${note}` : note,
          chilexpressOtAttemptStatus: null,
          chilexpressOtAttemptedAt: null,
          status: "shipped",
          updatedAt: new Date(),
        })
        .where(eq(orders.id, order.id))
        .returning({
          id: orders.id,
          status: orders.status,
          chilexpressTransportOrderNumber: orders.chilexpressTransportOrderNumber,
          chilexpressLabelUrl: orders.chilexpressLabelUrl,
          shippingCost: orders.shippingCost,
        });

      return { success: true as const, data: updated };
    });

    // Fuera de la transaccion (ya confirmada): aviso al cliente, sin duplicados y sin revertir nada si falla.
    if (result.success) {
      await notifyOrderShipped(orderId);
    }

    return result;
  } catch (error) {
    console.error("[chilexpress:manual-ot] unexpected", describeChilexpressError(error));
    return { success: false as const, code: "internal_error", message: "No se pudo registrar la OT. Revisa los logs del servidor." };
  }
}

/**
 * "Permitir reintentar": la administradora confirma (tras revisar el Portal Empresa) que NO existe una OT
 * para el intento sin resolver. Solo borra la marca; no llama a Chilexpress. Si la OT si existe, debe usarse
 * "Registrar OT" en su lugar.
 */
export async function discardOtAttemptAdmin(orderId: string) {
  try {
    return await db.transaction(async (tx) => {
      const rows = (await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtextextended(${`chilexpress-ot:${orderId}`}, 0)) as locked`,
      )) as unknown as Array<{ locked: boolean }>;
      if (rows[0]?.locked !== true) {
        return { success: false as const, code: "generation_in_progress", message: "Hay una operacion de etiqueta en curso para este pedido. Espera unos segundos." };
      }

      const [order] = await tx
        .select({ ot: orders.chilexpressTransportOrderNumber, attempt: orders.chilexpressOtAttemptStatus })
        .from(orders)
        .where(eq(orders.id, orderId))
        .limit(1);

      if (!order) return { success: false as const, code: "order_not_found", message: "Pedido no encontrado." };
      if (order.ot) return { success: false as const, code: "already_exists", message: "Este pedido ya tiene OT Chilexpress." };
      if (!order.attempt) return { success: false as const, code: "no_attempt", message: "Este pedido no tiene un intento pendiente." };

      await tx
        .update(orders)
        .set({ chilexpressOtAttemptStatus: null, chilexpressOtAttemptedAt: null, updatedAt: new Date() })
        .where(eq(orders.id, orderId));

      return { success: true as const, data: { id: orderId } };
    });
  } catch (error) {
    console.error("[chilexpress:discard-attempt] unexpected", describeChilexpressError(error));
    return { success: false as const, code: "internal_error", message: "No se pudo limpiar el intento. Revisa los logs del servidor." };
  }
}

/**
 * Consulta individual del estado de un envio (POST /tracking de Chilexpress) para una OT YA guardada en el
 * pedido. Solo lectura y sin depender de webhooks: se consulta cuando la administradora lo pide. El numero
 * de OT sale siempre de nuestra base, nunca del navegador. No modifica el pedido.
 */
export async function getShipmentTrackingAdmin(orderId: string) {
  const [order] = await db
    .select({ orderNumber: orders.orderNumber, ot: orders.chilexpressTransportOrderNumber })
    .from(orders)
    .where(eq(orders.id, orderId))
    .limit(1);

  if (!order) return { success: false as const, code: "order_not_found", message: "Pedido no encontrado." };
  if (!order.ot) return { success: false as const, code: "no_transport_order", message: "Este pedido todavia no tiene una OT Chilexpress." };

  try {
    const tracking = await getTransportOrderTracking(order.ot, { includeEvents: true });

    if (!tracking.found) {
      // -41 = "no disponible para consultar": normal poco despues de crear la OT o si Chilexpress aun no la procesa.
      return {
        success: false as const,
        code: "tracking_unavailable",
        message: "Chilexpress aun no tiene informacion de seguimiento para esta OT. Si acabas de crearla, intenta de nuevo en un rato.",
      };
    }

    return { success: true as const, data: tracking };
  } catch (error) {
    console.error("[chilexpress:tracking] fallo", { orderNumber: order.orderNumber, ...describeChilexpressError(error) });
    return {
      success: false as const,
      code: "chilexpress_unavailable",
      message: "No se pudo consultar a Chilexpress en este momento. Puedes intentar nuevamente.",
    };
  }
}
