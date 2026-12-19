"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { AdminStatusPill, AdminTable } from "@/features/admin/components";
import { ORDER_STATUS_LABELS } from "@/features/admin/constants";
import { useToast } from "@/shared/hooks";
import { formatCLP, formatDate } from "@/shared/utils";

type TrackingInfo = {
  status: string | null;
  locationStatus: string | null;
  service: string | null;
  events: Array<{ dateTime: string | null; description: string; location: string | null; clientDescription: string | null }>;
  delivery: { receptorName: string | null; deliveredAt: string | null } | null;
};

type OrderDetail = {
  id: string;
  orderNumber: string;
  status: "pending" | "paid" | "preparing" | "shipped" | "delivered" | "cancelled";
  subtotal: number;
  shippingCost: number;
  discountAmount: number;
  total: number;
  deliveryMethod: "pickup" | "shipping";
  paymentMethod: string | null;
  paymentReference: string | null;
  chilexpressServiceTypeCode: string | null;
  chilexpressServiceDescription: string | null;
  chilexpressOriginCoverageCode: string | null;
  chilexpressDestinationCoverageCode: string | null;
  chilexpressTransportOrderNumber: string | null;
  chilexpressLabelUrl: string | null;
  chilexpressCertificateNumber: string | null;
  chilexpressOtAttemptStatus: "creating" | "uncertain" | null;
  chilexpressQuoteServiceValue: number | null;
  chilexpressQuoteServiceValueDiscount: number | null;
  chilexpressQuoteEffectiveValue: number | null;
  chilexpressQuoteDeclaredWorth: number | null;
  chilexpressQuotedAt: string | null;
  chilexpressPackageWeightGrams: number | null;
  chilexpressPackageHeightCm: number | null;
  chilexpressPackageWidthCm: number | null;
  chilexpressPackageLengthCm: number | null;
  shippedEmailSentAt: string | null;
  adminNotes: string | null;
  createdAt: string;
  customer: {
    fullName: string;
    email: string;
    phone: string;
  } | null;
  address: {
    street: string;
    number: string;
    apartment: string | null;
    commune: string;
    city: string;
    region: string;
    zipCode: string | null;
    deliveryInstructions: string | null;
  } | null;
  items: Array<{
    id: string;
    productTitle: string;
    sku: string | null;
    unitPrice: number;
    quantity: number;
    subtotal: number;
  }>;
  coupon: {
    code: string;
  } | null;
  allowedTransitions: Array<"pending" | "paid" | "preparing" | "shipped" | "delivered" | "cancelled">;
};

export default function AdminPedidoDetallePage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const { toast } = useToast();
  const [order, setOrder] = useState<OrderDetail | null>(null);
  const [notes, setNotes] = useState("");
  const [targetStatus, setTargetStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [savingStatus, setSavingStatus] = useState(false);
  const [generatingOt, setGeneratingOt] = useState(false);
  const [loadingLabel, setLoadingLabel] = useState(false);
  const [reprintingLabel, setReprintingLabel] = useState(false);
  const [shippingError, setShippingError] = useState<string | null>(null);
  const [markingShipped, setMarkingShipped] = useState(false);
  const [discardingAttempt, setDiscardingAttempt] = useState(false);
  const [loadingTracking, setLoadingTracking] = useState(false);
  const [tracking, setTracking] = useState<TrackingInfo | null>(null);
  const [manualOt, setManualOt] = useState("");
  const [registeringManualOt, setRegisteringManualOt] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchOrder = async () => {
      setLoading(true);
      setError(null);

      const response = await fetch(`/api/admin/pedidos/${params.id}`, { cache: "no-store" });
      const payload = (await response.json().catch(() => null)) as
        | { data?: OrderDetail; message?: string }
        | null;

      if (!response.ok) {
        setError(payload?.message ?? "No se pudo cargar el pedido.");
        setLoading(false);
        return;
      }

      setOrder(payload?.data ?? null);
      setNotes(payload?.data?.adminNotes ?? "");
      setLoading(false);
    };

    void fetchOrder();
  }, [params.id]);

  async function handleStatusUpdate() {
    if (!targetStatus || !order) return;

    const targetLabel = ORDER_STATUS_LABELS[targetStatus as keyof typeof ORDER_STATUS_LABELS] ?? targetStatus;
    const confirmed = window.confirm(`¿Cambiar estado de ${ORDER_STATUS_LABELS[order.status]} a ${targetLabel}?`);
    if (!confirmed) return;

    setSavingStatus(true);
    const response = await fetch(`/api/admin/pedidos/${order.id}/estado`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: targetStatus,
        adminNotes: notes,
      }),
    });

    const payload = (await response.json().catch(() => null)) as
      | { data?: OrderDetail; message?: string }
      | null;

    if (!response.ok) {
      toast({ message: payload?.message ?? "No se pudo actualizar el estado.", variant: "error" });
      setSavingStatus(false);
      return;
    }

    setOrder(payload?.data ?? null);
    setTargetStatus("");
    setSavingStatus(false);
    toast({ message: "Estado del pedido actualizado." });
    router.refresh();
  }

  async function handleMarkDelivered() {
    if (!order) return;

    const confirmed = window.confirm("¿Marcar este pedido como entregado?");
    if (!confirmed) return;

    setSavingStatus(true);
    const response = await fetch(`/api/admin/pedidos/${order.id}/estado`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "delivered",
        adminNotes: notes,
      }),
    });

    const payload = (await response.json().catch(() => null)) as
      | { data?: OrderDetail; message?: string }
      | null;

    if (!response.ok) {
      toast({ message: payload?.message ?? "No se pudo marcar como entregado.", variant: "error" });
      setSavingStatus(false);
      return;
    }

    setOrder(payload?.data ?? null);
    setSavingStatus(false);
    toast({ message: "Pedido marcado como entregado." });
    router.refresh();
  }

  async function handleGenerateOt() {
    if (!order) return;

    setGeneratingOt(true);
    setShippingError(null);

    try {
      const response = await fetch(`/api/admin/pedidos/${order.id}/generar-ot`, {
        method: "POST",
      });
      const payload = (await response.json().catch(() => null)) as
        | {
            data?: {
              status?: OrderDetail["status"];
              chilexpressTransportOrderNumber: string | null;
              chilexpressLabelUrl: string | null;
              shippingCost: number;
            };
            message?: string;
          }
        | null;

      if (!response.ok || !payload?.data) {
        const message = payload?.message ?? "No se pudo generar la etiqueta Chilexpress.";
        setShippingError(message);
        toast({ message, variant: "error" });
        return;
      }

      setOrder((current) =>
        current
          ? {
              ...current,
              status: payload.data?.status ?? current.status,
              chilexpressTransportOrderNumber: payload.data?.chilexpressTransportOrderNumber ?? null,
              chilexpressLabelUrl: payload.data?.chilexpressLabelUrl ?? null,
              shippingCost: payload.data?.shippingCost ?? current.shippingCost,
            }
          : current,
      );
      toast({ message: "Etiqueta generada. El pedido queda en Preparando hasta que lo marques como enviado." });
      router.refresh();
    } catch {
      const message = "Chilexpress no respondió correctamente.";
      setShippingError(message);
      toast({ message, variant: "error" });
    } finally {
      setGeneratingOt(false);
    }
  }

  // La administradora entrego fisicamente el paquete a Chilexpress: pasa a "enviado" y el cliente recibe su
  // numero de seguimiento (una sola vez, ver notifyOrderShipped).
  async function handleMarkShipped() {
    if (!order) return;

    const confirmed = window.confirm(
      "¿Ya entregaste el paquete a Chilexpress? Se marcará como enviado y se avisará al cliente por correo con su número de seguimiento.",
    );
    if (!confirmed) return;

    setMarkingShipped(true);
    setShippingError(null);

    try {
      const response = await fetch(`/api/admin/pedidos/${order.id}/estado`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "shipped", adminNotes: notes }),
      });
      const payload = (await response.json().catch(() => null)) as { data?: OrderDetail; message?: string } | null;

      if (!response.ok || !payload?.data) {
        const message = payload?.message ?? "No se pudo marcar como enviado.";
        setShippingError(message);
        toast({ message, variant: "error" });
        return;
      }

      setOrder(payload.data);
      toast({ message: "Pedido marcado como enviado. Se avisó al cliente." });
      router.refresh();
    } catch {
      const message = "Error de red. Recarga el pedido y revisa su estado.";
      setShippingError(message);
      toast({ message, variant: "error" });
    } finally {
      setMarkingShipped(false);
    }
  }

  // "Permitir reintentar": confirma que NO existe OT para un intento sin resolver. No llama a Chilexpress.
  async function handleDiscardAttempt() {
    if (!order) return;

    const confirmed = window.confirm(
      "¿Confirmas que revisaste el Portal Empresa de Chilexpress y que NO existe una OT para este pedido? Si existe, usa \"Registrar OT\". Si te equivocas se podría crear un envío duplicado y cobrado dos veces.",
    );
    if (!confirmed) return;

    setDiscardingAttempt(true);
    setShippingError(null);

    try {
      const response = await fetch(`/api/admin/pedidos/${order.id}/descartar-intento`, { method: "POST" });
      const payload = (await response.json().catch(() => null)) as { message?: string } | null;

      if (!response.ok) {
        const message = payload?.message ?? "No se pudo limpiar el intento.";
        setShippingError(message);
        toast({ message, variant: "error" });
        return;
      }

      setOrder((current) => (current ? { ...current, chilexpressOtAttemptStatus: null } : current));
      toast({ message: "Listo: ya puedes generar la etiqueta de nuevo." });
      router.refresh();
    } catch {
      const message = "Error de red. Recarga el pedido y revisa su estado.";
      setShippingError(message);
      toast({ message, variant: "error" });
    } finally {
      setDiscardingAttempt(false);
    }
  }

  // Consulta individual del estado del envio (solo lectura; sin webhooks).
  async function handleFetchTracking() {
    if (!order) return;

    setLoadingTracking(true);
    setShippingError(null);

    try {
      const response = await fetch(`/api/admin/pedidos/${order.id}/seguimiento`, { cache: "no-store" });
      const payload = (await response.json().catch(() => null)) as { data?: TrackingInfo; message?: string } | null;

      if (!response.ok || !payload?.data) {
        const message = payload?.message ?? "No se pudo consultar el seguimiento.";
        setShippingError(message);
        toast({ message, variant: "error" });
        return;
      }

      setTracking(payload.data);
    } catch {
      const message = "Error de red al consultar a Chilexpress.";
      setShippingError(message);
      toast({ message, variant: "error" });
    } finally {
      setLoadingTracking(false);
    }
  }

  // Despacho hecho a mano (sucursal / Portal Empresa): guarda la OT y marca enviado. No llama a Chilexpress.

  async function handleRegisterManualOt() {
    if (!order) return;

    const confirmed = window.confirm(
      `¿Registrar la OT ${manualOt.trim()} para este pedido y marcarlo como enviado? Esto no genera ningún envío en Chilexpress.`,
    );
    if (!confirmed) return;

    setRegisteringManualOt(true);
    setShippingError(null);

    try {
      const response = await fetch(`/api/admin/pedidos/${order.id}/despacho-manual`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transportOrderNumber: manualOt }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { data?: { status?: OrderDetail["status"]; chilexpressTransportOrderNumber: string | null }; message?: string }
        | null;

      if (!response.ok || !payload?.data) {
        const message = payload?.message ?? "No se pudo registrar la OT.";
        setShippingError(message);
        toast({ message, variant: "error" });
        return;
      }

      setOrder((current) =>
        current
          ? {
              ...current,
              status: payload.data?.status ?? current.status,
              chilexpressTransportOrderNumber: payload.data?.chilexpressTransportOrderNumber ?? null,
            }
          : current,
      );
      setManualOt("");
      toast({ message: "OT registrada: pedido marcado como enviado y cliente avisado." });
      router.refresh();
    } catch {
      const message = "Error de red. Recarga el pedido y revisa si la OT quedó registrada.";
      setShippingError(message);
      toast({ message, variant: "error" });
    } finally {
      setRegisteringManualOt(false);
    }
  }

  async function openChilexpressLabel() {
    if (!order?.chilexpressLabelUrl) return;

    setLoadingLabel(true);
    try {
      // El backend guarda solo un path de Storage privado — se pide aca una
      // signed URL temporal (pedidos historicos devuelven el data URI/URL
      // completo tal cual, sin firmar, para no romper el admin).
      const response = await fetch(`/api/admin/pedidos/${params.id}/etiqueta`, { cache: "no-store" });
      const payload = (await response.json().catch(() => null)) as
        | { data?: { legacy: boolean; url: string }; message?: string }
        | null;

      if (!response.ok || !payload?.data) {
        toast({ message: payload?.message ?? "No se pudo obtener la etiqueta.", variant: "error" });
        return;
      }

      const { legacy, url } = payload.data;

      // Legado: data URI base64 completo (pedidos generados antes de mover
      // el guardado a Storage). No asumimos un unico formato: se detecta el
      // mime type real del data URI.
      const dataUriMatch = legacy ? url.match(/^data:([^;]+);base64,(.+)$/) : null;
      if (dataUriMatch) {
        const [, mimeType, base64] = dataUriMatch;
        const binary = window.atob(base64);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        const blob = new Blob([bytes], { type: mimeType });
        window.open(URL.createObjectURL(blob), "_blank", "noopener,noreferrer");
        return;
      }

      // Caso normal: signed URL temporal del bucket privado, o URL legado directa.
      window.open(url, "_blank", "noopener,noreferrer");
    } catch {
      toast({ message: "Error de red al obtener la etiqueta.", variant: "error" });
    } finally {
      setLoadingLabel(false);
    }
  }

  async function reprintChilexpressLabel() {
    setReprintingLabel(true);
    try {
      // Reobtiene la etiqueta de la OT YA EXISTENTE (no crea una OT nueva).
      // Util cuando la subida a Storage fallo al generar la OT, o cuando el
      // admin quiere reimprimir explicitamente.
      const response = await fetch(`/api/admin/pedidos/${params.id}/etiqueta/recuperar`, { method: "POST" });
      const payload = (await response.json().catch(() => null)) as
        | { data?: { path: string | null; url: string | null }; message?: string }
        | null;

      if (!response.ok || !payload?.data) {
        toast({ message: payload?.message ?? "No se pudo recuperar la etiqueta.", variant: "error" });
        return;
      }

      setOrder((current) =>
        current ? { ...current, chilexpressLabelUrl: payload.data?.path ?? current.chilexpressLabelUrl } : current,
      );
      toast({ message: "Etiqueta recuperada correctamente." });

      if (payload.data.url) {
        window.open(payload.data.url, "_blank", "noopener,noreferrer");
      }
    } catch {
      toast({ message: "Error de red al recuperar la etiqueta.", variant: "error" });
    } finally {
      setReprintingLabel(false);
    }
  }

  if (loading) {
    return <p className="text-sm text-text-light">Cargando pedido...</p>;
  }

  if (error || !order) {
    return (
      <section className="space-y-4">
        <p className="text-error">{error ?? "Pedido no encontrado."}</p>
        <Link href="/admin/pedidos" className="rounded-[8px] border border-border px-3 py-2 text-sm text-text-mid">
          Volver a pedidos
        </Link>
      </section>
    );
  }

  return (
    <section className="space-y-6">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="font-serif text-[2rem] leading-none text-text">{order.orderNumber}</h1>
          <p className="mt-2 text-sm font-light text-text-light">Creado: {formatDate(order.createdAt)}</p>
        </div>
        <AdminStatusPill status={order.status} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.1fr_0.9fr]">
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-[2px] border border-border bg-white p-5">
            <h2 className="text-[0.82rem] font-semibold text-text">Cliente</h2>
            <div className="mt-3 space-y-1 text-sm text-text-mid">
              <p className="font-medium text-text">{order.customer?.fullName ?? "-"}</p>
              <p>{order.customer?.email ?? "-"}</p>
              <p>{order.customer?.phone ?? "-"}</p>
            </div>
          </div>

          <div className="rounded-[2px] border border-border bg-white p-5">
            <h2 className="text-[0.82rem] font-semibold text-text">Pago</h2>
            <div className="mt-3 space-y-1 text-sm text-text-mid">
              <p>Metodo: {order.paymentMethod ?? "-"}</p>
              <p>Referencia: {order.paymentReference ?? "-"}</p>
              <p>Entrega: {order.deliveryMethod === "pickup" ? "Retiro en tienda" : "Despacho"}</p>
            </div>
          </div>
        </div>

        <div className="rounded-[2px] border border-border bg-white p-5">
          <h2 className="text-[0.82rem] font-semibold text-text">Resumen financiero</h2>
          <div className="mt-4 space-y-3 text-sm text-text-mid">
            <div className="flex items-center justify-between">
              <span>Subtotal</span>
              <span>{formatCLP(order.subtotal)}</span>
            </div>
            <div className="flex items-center justify-between">
              <span>Descuento</span>
              <span>
                {formatCLP(order.discountAmount)}
                {order.coupon?.code ? ` · ${order.coupon.code}` : ""}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span>Envio</span>
              <span>{formatCLP(order.shippingCost)}</span>
            </div>
            <div className="flex items-center justify-between border-t border-border pt-3 font-medium text-text">
              <span>Total</span>
              <span className="text-gold">{formatCLP(order.total)}</span>
            </div>
          </div>
        </div>
      </div>

      <AdminTable
        columns={[
          {
            key: "titulo",
            header: "Titulo",
            render: (item) => <span className="font-medium text-text">{item.productTitle}</span>,
          },
          {
            key: "sku",
            header: "SKU",
            render: (item) => <span>{item.sku ?? "-"}</span>,
          },
          {
            key: "precio",
            header: "Precio",
            render: (item) => <span>{formatCLP(item.unitPrice)}</span>,
          },
          {
            key: "cantidad",
            header: "Cantidad",
            render: (item) => <span>{item.quantity}</span>,
          },
          {
            key: "subtotal",
            header: "Subtotal",
            render: (item) => <span className="font-medium text-gold">{formatCLP(item.subtotal)}</span>,
          },
        ]}
        data={order.items}
        rowKey={(item) => item.id}
        title="Items del pedido"
      />

      <div className="grid gap-4 xl:grid-cols-[1fr_0.9fr]">
        <div className="rounded-[2px] border border-border bg-white p-5">
          <h2 className="text-[0.82rem] font-semibold text-text">Entrega</h2>
          <div className="mt-3 text-sm leading-[1.7] text-text-mid">
            {order.address ? (
              <p>
                {order.address.street} {order.address.number}
                {order.address.apartment ? `, ${order.address.apartment}` : ""}
                <br />
                {order.address.commune}, {order.address.city}, {order.address.region}
                {order.address.zipCode ? ` · ${order.address.zipCode}` : ""}
                {order.address.deliveryInstructions ? (
                  <>
                    <br />
                    Indicaciones: {order.address.deliveryInstructions}
                  </>
                ) : null}
              </p>
            ) : (
              <p>Sin direccion registrada. Pedido configurado para retiro en tienda.</p>
            )}
          </div>
        </div>

        {order.deliveryMethod === "shipping" ? (
          <div className="rounded-[2px] border border-border bg-white p-5 space-y-3">
            <h2 className="text-[0.82rem] font-semibold text-text">Despacho Chilexpress</h2>

            {order.chilexpressOtAttemptStatus && !order.chilexpressTransportOrderNumber ? (
              <div className="space-y-2 rounded-[8px] border border-border-gold bg-[rgba(197,160,77,0.08)] p-3 text-sm text-text-mid">
                <p className="font-medium text-text">Intento de etiqueta sin resolver</p>
                <p>
                  Un intento anterior no pudo confirmar si Chilexpress creó la OT. Para evitar un cobro doble no se
                  generará otra. Revisa este pedido en el Portal Empresa de Chilexpress (referencia: {order.orderNumber}).
                </p>
                <ul className="list-disc pl-5 text-[13px]">
                  <li>Si la OT existe: regístrala abajo con &quot;Registrar OT y marcar enviado&quot;.</li>
                  <li>Si confirmas que NO existe: usa &quot;Permitir reintentar&quot;.</li>
                </ul>
                <button
                  className="rounded-[8px] border border-border px-4 py-2 text-sm text-text-mid disabled:opacity-60"
                  disabled={discardingAttempt}
                  onClick={handleDiscardAttempt}
                  type="button"
                >
                  {discardingAttempt ? "Procesando..." : "Permitir reintentar"}
                </button>
              </div>
            ) : null}

            {order.chilexpressTransportOrderNumber ? (
              <div className="space-y-2 text-sm text-text-mid">
                <p>
                  OT / Tracking:{" "}
                  <span className="font-medium text-text">{order.chilexpressTransportOrderNumber}</span>
                </p>
                <p>Servicio: {order.chilexpressServiceDescription ?? order.chilexpressServiceTypeCode ?? "-"}</p>
                <p>Origen: {order.chilexpressOriginCoverageCode ?? "-"}</p>
                <p>Destino: {order.chilexpressDestinationCoverageCode ?? "-"}</p>
                {order.chilexpressCertificateNumber ? <p>Certificado: {order.chilexpressCertificateNumber}</p> : null}

                {order.status === "preparing" ? (
                  <div className="space-y-2 rounded-[8px] border border-border-gold bg-[rgba(197,160,77,0.08)] p-3">
                    <p>
                      La etiqueta está lista. Imprímela, pégala al paquete y entrégalo a Chilexpress. Cuando lo hayas
                      entregado, márcalo como enviado: se le avisará al cliente con su número de seguimiento.
                    </p>
                    <button
                      className="rounded-[8px] bg-moss px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
                      disabled={markingShipped}
                      onClick={handleMarkShipped}
                      type="button"
                    >
                      {markingShipped ? "Marcando..." : "Marcar como enviado (ya entregué el paquete)"}
                    </button>
                  </div>
                ) : null}

                {order.status === "shipped" ? (
                  <p className="text-[12px] text-text-light">
                    {order.shippedEmailSentAt
                      ? `Correo de despacho enviado al cliente el ${formatDate(order.shippedEmailSentAt)}.`
                      : "El correo de despacho al cliente aún no se ha enviado (se envía una sola vez al marcar como enviado)."}
                  </p>
                ) : null}

                <div className="flex flex-wrap gap-2">
                  <button
                    className="rounded-[8px] bg-moss px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
                    disabled={!order.chilexpressLabelUrl || loadingLabel}
                    onClick={openChilexpressLabel}
                    type="button"
                  >
                    {loadingLabel ? "Cargando..." : "Ver / imprimir etiqueta (10x5cm)"}
                  </button>
                  <button
                    className="rounded-[8px] border border-border px-4 py-2 text-sm text-text-mid disabled:opacity-60"
                    disabled={reprintingLabel}
                    onClick={reprintChilexpressLabel}
                    type="button"
                  >
                    {reprintingLabel ? "Recuperando..." : "Recuperar / reimprimir etiqueta"}
                  </button>
                  <button
                    className="rounded-[8px] border border-border px-4 py-2 text-sm text-text-mid disabled:opacity-60"
                    disabled={loadingTracking}
                    onClick={handleFetchTracking}
                    type="button"
                  >
                    {loadingTracking ? "Consultando..." : "Consultar estado en Chilexpress"}
                  </button>
                </div>
                {!order.chilexpressLabelUrl ? (
                  <p className="text-[12px] text-text-light">
                    No hay etiqueta guardada para esta OT — usa &quot;Recuperar / reimprimir etiqueta&quot;.
                  </p>
                ) : null}

                {tracking ? (
                  <div className="space-y-1 rounded-[8px] border border-border p-3 text-[13px]">
                    <p>
                      Estado: <span className="font-medium text-text">{tracking.status ?? "-"}</span>
                      {tracking.locationStatus ? ` · ${tracking.locationStatus}` : ""}
                    </p>
                    {tracking.service ? <p>Servicio: {tracking.service}</p> : null}
                    {tracking.delivery?.receptorName ? <p>Recibió: {tracking.delivery.receptorName}</p> : null}
                    {tracking.events.length > 0 ? (
                      <ul className="mt-1 space-y-1">
                        {tracking.events.slice(0, 8).map((event, index) => (
                          <li key={`${event.dateTime ?? "s/f"}-${index}`}>
                            {event.dateTime ? `${formatDate(event.dateTime)} — ` : ""}
                            {event.clientDescription ?? event.description}
                            {event.location ? ` (${event.location})` : ""}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-text-light">Chilexpress aún no registra movimientos de este envío.</p>
                    )}
                    <p className="text-[11px] text-text-light">Consultado ahora. Los cambios no se actualizan solos: vuelve a consultar.</p>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-3 text-sm text-text-mid">
                <p>Este pedido todavia no tiene etiqueta Chilexpress.</p>
                <button
                  className="rounded-[8px] bg-moss px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
                  disabled={generatingOt || order.status !== "paid" || Boolean(order.chilexpressOtAttemptStatus)}
                  onClick={handleGenerateOt}
                  type="button"
                >
                  {generatingOt ? "Generando..." : "Generar etiqueta"}
                </button>
                <p className="text-[12px] text-text-light">
                  Generar la etiqueta no marca el pedido como enviado: queda en &quot;Preparando&quot; hasta que entregues el paquete a Chilexpress.
                </p>
                {order.status !== "paid" && order.status !== "preparing" && order.status !== "shipped" ? (
                  <p className="text-[12px] text-text-light">Disponible solo para pedidos pagados.</p>
                ) : null}

                {order.status === "paid" || order.status === "preparing" || order.status === "shipped" ? (
                  <div className="space-y-2 border-t border-border pt-3">
                    <p className="text-[12px] text-text-light">
                      ¿Ya despachaste este pedido a mano en una sucursal o en el Portal Empresa? Registra aquí el número
                      de OT: queda guardado en el pedido, se marca como enviado y se avisa al cliente con su número de
                      seguimiento (así no se genera una segunda etiqueta).
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <input
                        className="min-w-[14rem] rounded-[8px] border border-border px-3 py-2 text-sm"
                        inputMode="numeric"
                        onChange={(event) => setManualOt(event.target.value)}
                        placeholder="Número de OT (solo dígitos)"
                        value={manualOt}
                      />
                      <button
                        className="rounded-[8px] border border-border px-4 py-2 text-sm text-text-mid disabled:opacity-60"
                        disabled={registeringManualOt || manualOt.trim() === ""}
                        onClick={handleRegisterManualOt}
                        type="button"
                      >
                        {registeringManualOt ? "Registrando..." : "Registrar OT y marcar enviado"}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            )}
            {shippingError ? <p className="text-sm text-error">{shippingError}</p> : null}
          </div>
        ) : null}

        {order.deliveryMethod === "shipping" && order.chilexpressQuoteEffectiveValue !== null ? (
          <div className="rounded-[2px] border border-border bg-white p-5 space-y-2 text-sm text-text-mid">
            <h2 className="text-[0.82rem] font-semibold text-text">Cotización original del despacho</h2>
            <p>
              Servicio: {order.chilexpressServiceDescription ?? "-"} (código {order.chilexpressServiceTypeCode ?? "-"})
            </p>
            <p>Tarifa original: {order.chilexpressQuoteServiceValue !== null ? formatCLP(order.chilexpressQuoteServiceValue) : "-"}</p>
            <p>
              Tarifa con descuento:{" "}
              {order.chilexpressQuoteServiceValueDiscount !== null ? formatCLP(order.chilexpressQuoteServiceValueDiscount) : "no informada por Chilexpress"}
            </p>
            <p>Tarifa considerada: {formatCLP(order.chilexpressQuoteEffectiveValue)} · Cobrado al cliente: {formatCLP(order.shippingCost)}</p>
            <p>
              Paquete: {order.chilexpressPackageWeightGrams ?? "-"} g,{" "}
              {order.chilexpressPackageHeightCm ?? "-"}×{order.chilexpressPackageWidthCm ?? "-"}×{order.chilexpressPackageLengthCm ?? "-"} cm
            </p>
            <p>Valor declarado: {order.chilexpressQuoteDeclaredWorth !== null ? formatCLP(order.chilexpressQuoteDeclaredWorth) : "-"}</p>
            {order.chilexpressQuotedAt ? <p>Cotizado el {formatDate(order.chilexpressQuotedAt)}</p> : null}
          </div>
        ) : null}

        <div className="rounded-[2px] border border-border bg-white p-5 space-y-3">
          <h2 className="text-[0.82rem] font-semibold text-text">Gestion del pedido</h2>

          {order.deliveryMethod === "pickup" && order.status === "paid" ? (
            <div className="rounded-[8px] border border-border-gold bg-[rgba(197,160,77,0.08)] p-3 space-y-2">
              <p className="text-sm text-text-mid">
                Este pedido es retiro en tienda. Marca como entregado cuando el cliente se lleve el libro.
              </p>
              <button
                type="button"
                disabled={savingStatus}
                onClick={handleMarkDelivered}
                className="rounded-[8px] bg-moss px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
              >
                Marcar como entregado
              </button>
            </div>
          ) : null}

        <label className="block text-sm">
          <span className="mb-1 block text-[11px] uppercase tracking-[0.12em] text-text-light">
            Notas del admin
          </span>
          <textarea
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            className="min-h-24 w-full rounded-[8px] border border-border px-3 py-2 text-text focus:border-gold focus:outline-none"
          />
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={targetStatus}
            onChange={(event) => setTargetStatus(event.target.value)}
            className="rounded-[8px] border border-border px-3 py-2 text-sm text-text-mid focus:border-gold focus:outline-none"
          >
            <option value="">Seleccionar nuevo estado</option>
            {order.allowedTransitions.map((status) => (
              <option key={status} value={status}>
                {ORDER_STATUS_LABELS[status]}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={!targetStatus || savingStatus}
            onClick={handleStatusUpdate}
            className="rounded-[8px] bg-moss px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
          >
            {savingStatus ? "Actualizando..." : "Actualizar estado"}
          </button>

          <Link
            href="/admin/pedidos"
            className="rounded-[8px] border border-border px-4 py-2 text-sm text-text-mid"
          >
            Volver al listado
          </Link>
        </div>
        </div>
      </div>
    </section>
  );
}
