import { relations } from "drizzle-orm";
import { integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { coupons } from "./coupons";
import { products } from "./products";
import { shippingPackages } from "./shipping";

/** Una opcion de servicio tal como la devolvio el cotizador al momento de pagar (solo servicios de ida). */
export type ChilexpressQuoteRateSnapshot = {
  serviceTypeCode: string;
  serviceDescription: string;
  serviceValue: number;
  serviceValueDiscount: number | null;
  effectiveValue: number;
};

export const orders = pgTable("orders", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderNumber: text("order_number").notNull().unique(),
  status: text("status").notNull().default("pending"),
  subtotal: integer("subtotal").notNull(),
  shippingCost: integer("shipping_cost").default(0).notNull(),
  total: integer("total").notNull(),
  deliveryMethod: text("delivery_method").notNull(),
  paymentMethod: text("payment_method"),
  paymentReference: text("payment_reference"),
  chilexpressServiceTypeCode: text("chilexpress_service_type_code"),
  chilexpressServiceDescription: text("chilexpress_service_description"),
  chilexpressOriginCoverageCode: text("chilexpress_origin_coverage_code"),
  chilexpressDestinationCoverageCode: text("chilexpress_destination_coverage_code"),
  chilexpressTransportOrderNumber: text("chilexpress_transport_order_number"),
  chilexpressLabelUrl: text("chilexpress_label_url"),
  // Snapshot del paquete que justifico la cotizacion pagada. La generacion de
  // OT debe usar estos valores, no volver a resolver shipping_packages (que
  // puede haber cambiado desde que se pago el pedido).
  chilexpressPackageWeightGrams: integer("chilexpress_package_weight_grams"),
  chilexpressPackageHeightCm: integer("chilexpress_package_height_cm"),
  chilexpressPackageWidthCm: integer("chilexpress_package_width_cm"),
  chilexpressPackageLengthCm: integer("chilexpress_package_length_cm"),
  chilexpressPackageId: uuid("chilexpress_package_id").references(() => shippingPackages.id, { onDelete: "set null" }),
  // Trazabilidad de la cotizacion que el cliente pago (se congela al crear el pedido; nunca se recalcula).
  // `shippingCost` sigue siendo lo efectivamente cobrado al cliente; aqui queda lo que dijo Chilexpress.
  chilexpressQuoteServiceValue: integer("chilexpress_quote_service_value"),
  chilexpressQuoteServiceValueDiscount: integer("chilexpress_quote_service_value_discount"),
  chilexpressQuoteEffectiveValue: integer("chilexpress_quote_effective_value"),
  chilexpressQuoteDeclaredWorth: integer("chilexpress_quote_declared_worth"),
  chilexpressQuotedAt: timestamp("chilexpress_quoted_at", { withTimezone: true }),
  chilexpressQuoteRates: jsonb("chilexpress_quote_rates").$type<ChilexpressQuoteRateSnapshot[]>(),
  // Certificado (OT padre) que Chilexpress asigna al generar la OT.
  chilexpressCertificateNumber: text("chilexpress_certificate_number"),
  // Intento de crear OT: 'creating' se escribe ANTES de llamar a Chilexpress; 'uncertain' si no se pudo
  // confirmar el resultado. Mientras exista, no se crea otra OT (ver ot-guard.ts).
  chilexpressOtAttemptStatus: text("chilexpress_ot_attempt_status"),
  chilexpressOtAttemptedAt: timestamp("chilexpress_ot_attempted_at", { withTimezone: true }),
  // Correo "pedido enviado": claim atomico + marca de envio para no mandarlo dos veces.
  shippedEmailClaimedAt: timestamp("shipped_email_claimed_at", { withTimezone: true }),
  shippedEmailSentAt: timestamp("shipped_email_sent_at", { withTimezone: true }),
  couponId: uuid("coupon_id").references(() => coupons.id, { onDelete: "set null" }),
  discountAmount: integer("discount_amount").default(0).notNull(),
  adminNotes: text("admin_notes"),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

export const orderItems = pgTable("order_items", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => orders.id, { onDelete: "cascade" }),
  productId: uuid("product_id").references(() => products.id, { onDelete: "set null" }),
  sku: text("sku"),
  productTitle: text("product_title").notNull(),
  unitPrice: integer("unit_price").notNull(),
  quantity: integer("quantity").notNull(),
  subtotal: integer("subtotal").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const orderCustomers = pgTable("order_customers", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .unique()
    .references(() => orders.id, { onDelete: "cascade" }),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  email: text("email").notNull(),
  phone: text("phone").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const orderAddresses = pgTable("order_addresses", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .unique()
    .references(() => orders.id, { onDelete: "cascade" }),
  street: text("street").notNull(),
  number: text("number").notNull(),
  apartment: text("apartment"),
  commune: text("commune").notNull(),
  city: text("city").notNull(),
  region: text("region").notNull(),
  zipCode: text("zip_code"),
  deliveryInstructions: text("delivery_instructions"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const ordersRelations = relations(orders, ({ many, one }) => ({
  items: many(orderItems),
  customer: one(orderCustomers),
  address: one(orderAddresses),
  coupon: one(coupons, {
    fields: [orders.couponId],
    references: [coupons.id],
  }),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, {
    fields: [orderItems.orderId],
    references: [orders.id],
  }),
  product: one(products, {
    fields: [orderItems.productId],
    references: [products.id],
  }),
}));

export const orderCustomersRelations = relations(orderCustomers, ({ one }) => ({
  order: one(orders, {
    fields: [orderCustomers.orderId],
    references: [orders.id],
  }),
}));

export const orderAddressesRelations = relations(orderAddresses, ({ one }) => ({
  order: one(orders, {
    fields: [orderAddresses.orderId],
    references: [orders.id],
  }),
}));
