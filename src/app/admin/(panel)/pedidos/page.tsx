"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";

import { AdminStatusPill, AdminTable } from "@/features/admin/components";
import { ORDER_STATUS_LABELS } from "@/features/admin/constants";
import { useToast } from "@/shared/hooks";
import { formatCLP, formatDate } from "@/shared/utils";

type OrderStatusValue = "pending" | "paid" | "preparing" | "shipped" | "delivered" | "cancelled";

type RowAction =
  | { kind: "status"; status: OrderStatusValue; label: string }
  | { kind: "generar-ticket"; label: string };

function getRowQuickActions(status: OrderStatusValue, deliveryMethod: "pickup" | "shipping"): RowAction[] {
  if (status === "pending") {
    return [
      { kind: "status", status: "paid", label: "Marcar pagado" },
      { kind: "status", status: "cancelled", label: "Cancelar" },
    ];
  }

  if (status === "paid") {
    if (deliveryMethod === "pickup") {
      return [
        { kind: "status", status: "delivered", label: "Marcar entregado" },
        { kind: "status", status: "cancelled", label: "Cancelar" },
      ];
    }

    return [
      { kind: "generar-ticket", label: "Generar ticket" },
      { kind: "status", status: "cancelled", label: "Cancelar" },
    ];
  }

  return [];
}

type OrderRow = {
  id: string;
  orderNumber: string;
  status: OrderStatusValue;
  total: number;
  createdAt: string;
  deliveryMethod: "pickup" | "shipping";
  customerName: string;
  customerEmail: string;
};

function OrderMobileCard({ order }: { order: OrderRow }) {
  return (
    <Link
      className="admin-card"
      href={`/admin/pedidos/${order.id}`}
      style={{ display: "flex", flexDirection: "column", gap: 10, padding: 16, textDecoration: "none" }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <p style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>{order.orderNumber}</p>
          <p style={{ fontSize: 11.5, color: "var(--text-light)", marginTop: 2 }}>{formatDate(order.createdAt)}</p>
        </div>
        <AdminStatusPill status={order.status} />
      </div>

      <div style={{ fontSize: 13, color: "var(--text-mid)" }}>
        <p style={{ fontWeight: 500, color: "var(--text)" }}>{order.customerName}</p>
        <p style={{ fontSize: 11.5, color: "var(--text-light)", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {order.customerEmail}
        </p>
      </div>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, paddingTop: 8, borderTop: "1px solid rgba(41,70,95,0.07)" }}>
        <span style={{ fontSize: 12, color: "var(--text-light)" }}>
          {order.deliveryMethod === "pickup" ? "Retiro en tienda" : "Despacho"}
        </span>
        <span style={{ fontSize: 15, fontWeight: 600, color: "var(--gold)" }}>{formatCLP(order.total)}</span>
      </div>
    </Link>
  );
}

export default function AdminPedidosPage() {
  const { toast } = useToast();
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [status, setStatus] = useState("");
  const [deliveryMethod, setDeliveryMethod] = useState("");
  const [search, setSearch] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [sortBy, setSortBy] = useState("newest");
  const [includePending, setIncludePending] = useState(false);
  const [updatingOrderId, setUpdatingOrderId] = useState<string | null>(null);

  async function handleQuickStatusChange(orderId: string, nextStatus: OrderStatusValue, label: string) {
    const confirmed = window.confirm(`¿${label}?`);
    if (!confirmed) return;

    setUpdatingOrderId(orderId);
    const response = await fetch(`/api/admin/pedidos/${orderId}/estado`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: nextStatus }),
    });

    const payload = (await response.json().catch(() => null)) as { message?: string } | null;

    if (!response.ok) {
      toast({ message: payload?.message ?? "No se pudo actualizar el estado.", variant: "error" });
      setUpdatingOrderId(null);
      return;
    }

    setOrders((current) =>
      current.map((order) => (order.id === orderId ? { ...order, status: nextStatus } : order)),
    );
    setUpdatingOrderId(null);
    toast({ message: "Estado del pedido actualizado." });
  }

  async function handleGenerateTicket(orderId: string) {
    const confirmed = window.confirm("¿Generar la etiqueta Chilexpress de este pedido? Quedará en Preparando hasta que lo marques como enviado.");
    if (!confirmed) return;

    setUpdatingOrderId(orderId);
    try {
      const response = await fetch(`/api/admin/pedidos/${orderId}/generar-ot`, { method: "POST" });
      const payload = (await response.json().catch(() => null)) as { message?: string } | null;

      if (!response.ok) {
        toast({ message: payload?.message ?? "No se pudo generar la etiqueta Chilexpress.", variant: "error" });
        return;
      }

      setOrders((current) =>
        current.map((order) => (order.id === orderId ? { ...order, status: "preparing" } : order)),
      );
      toast({ message: "Etiqueta generada. El pedido queda en Preparando hasta que lo marques como enviado." });
    } catch {
      // Sin respuesta (red/timeout del navegador): la OT pudo haberse creado. No reintentar a ciegas.
      toast({
        message: "No se recibió respuesta. Recarga el pedido y revisa si la etiqueta se generó antes de reintentar.",
        variant: "error",
      });
    } finally {
      setUpdatingOrderId(null);
    }
  }

  const queryString = useMemo(() => {
    const query = new URLSearchParams({
      page: String(page),
      limit: "20",
      sortBy,
    });

    if (status) query.set("status", status);
    if (deliveryMethod) query.set("deliveryMethod", deliveryMethod);
    if (search.trim()) query.set("search", search.trim());
    if (dateFrom) query.set("dateFrom", dateFrom);
    if (dateTo) query.set("dateTo", dateTo);
    if (includePending) query.set("includePending", "true");

    return query.toString();
  }, [page, sortBy, status, deliveryMethod, search, dateFrom, dateTo, includePending]);

  useEffect(() => {
    const fetchOrders = async () => {
      setLoading(true);
      setError(null);

      const response = await fetch(`/api/admin/pedidos?${queryString}`, { cache: "no-store" });
      const payload = (await response.json().catch(() => null)) as
        | {
            data?: OrderRow[];
            pagination?: { totalPages?: number };
            message?: string;
          }
        | null;

      if (!response.ok) {
        setError(payload?.message ?? "No se pudieron cargar los pedidos.");
        setLoading(false);
        return;
      }

      setOrders(payload?.data ?? []);
      setTotalPages(payload?.pagination?.totalPages ?? 1);
      setLoading(false);
    };

    void fetchOrders();
  }, [queryString]);

  return (
    <section className="space-y-5">
      <div>
        <h1 className="font-serif text-[2rem] leading-none text-text">Pedidos</h1>
        <p className="mt-2 text-sm font-light text-text-light">
          Revisa el flujo operativo, filtra por estado y entra al detalle de cada compra.
        </p>
      </div>

      <div className="grid gap-3 rounded-[2px] border border-border bg-white p-4 md:grid-cols-6">
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Buscar Nº orden o email"
          className="rounded-[8px] border border-border bg-white px-3 py-2 text-sm text-text placeholder:text-text-light focus:border-gold focus:outline-none"
        />
        <select
          value={status}
          onChange={(event) => setStatus(event.target.value)}
          className="rounded-[8px] border border-border bg-white px-3 py-2 text-sm text-text-mid focus:border-gold focus:outline-none"
        >
          <option value="">Estado: todos</option>
          <option value="pending">{ORDER_STATUS_LABELS.pending}</option>
          <option value="paid">{ORDER_STATUS_LABELS.paid}</option>
          <option value="shipped">{ORDER_STATUS_LABELS.shipped}</option>
          <option value="delivered">{ORDER_STATUS_LABELS.delivered}</option>
          <option value="cancelled">{ORDER_STATUS_LABELS.cancelled}</option>
        </select>
        <select
          value={deliveryMethod}
          onChange={(event) => setDeliveryMethod(event.target.value)}
          className="rounded-[8px] border border-border bg-white px-3 py-2 text-sm text-text-mid focus:border-gold focus:outline-none"
        >
          <option value="">Entrega: todos</option>
          <option value="pickup">Retiro</option>
          <option value="shipping">Despacho</option>
        </select>
        <input
          type="date"
          value={dateFrom}
          onChange={(event) => setDateFrom(event.target.value)}
          className="rounded-[8px] border border-border bg-white px-3 py-2 text-sm text-text-mid focus:border-gold focus:outline-none"
        />
        <input
          type="date"
          value={dateTo}
          onChange={(event) => setDateTo(event.target.value)}
          className="rounded-[8px] border border-border bg-white px-3 py-2 text-sm text-text-mid focus:border-gold focus:outline-none"
        />
        <select
          value={sortBy}
          onChange={(event) => setSortBy(event.target.value)}
          className="rounded-[8px] border border-border bg-white px-3 py-2 text-sm text-text-mid focus:border-gold focus:outline-none"
        >
          <option value="newest">Mas recientes</option>
          <option value="oldest">Mas antiguos</option>
          <option value="total_desc">Total mayor</option>
          <option value="total_asc">Total menor</option>
        </select>
      </div>

      <label
        style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}
        className="text-sm text-text-mid"
      >
        <input
          type="checkbox"
          checked={includePending}
          onChange={(e) => { setIncludePending(e.target.checked); setPage(1); }}
          className="accent-gold"
          style={{ width: "14px", height: "14px" }}
        />
        Mostrar pedidos pendientes
      </label>

      {loading ? <p className="text-sm text-text-light">Cargando pedidos...</p> : null}
      {error ? <p className="text-sm text-error">{error}</p> : null}

      {!loading ? (
        <>
        <div className="admin-desktop-table-wrap">
        <AdminTable
          columns={[
            {
              key: "pedido",
              header: "Pedido",
              render: (order) => (
                <div>
                  <p className="font-medium text-text">{order.orderNumber}</p>
                  <p className="text-[11px] text-text-light">{formatDate(order.createdAt)}</p>
                </div>
              ),
            },
            {
              key: "cliente",
              header: "Cliente",
              render: (order) => (
                <div>
                  <p className="font-medium text-text">{order.customerName}</p>
                  <p className="text-[11px] text-text-light">{order.customerEmail}</p>
                </div>
              ),
            },
            {
              key: "entrega",
              header: "Entrega",
              render: (order) => <span>{order.deliveryMethod === "pickup" ? "Retiro" : "Despacho"}</span>,
            },
            {
              key: "total",
              header: "Total",
              render: (order) => <span className="font-medium text-gold">{formatCLP(order.total)}</span>,
            },
            {
              key: "estado",
              header: "Estado",
              render: (order) => <AdminStatusPill status={order.status} />,
            },
            {
              key: "acciones",
              header: "Acciones",
              render: (order) => (
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  <Link
                    className="rounded-[8px] border border-border px-3 py-[6px] text-[12px] text-text-mid transition-colors hover:border-gold hover:text-moss"
                    href={`/admin/pedidos/${order.id}`}
                  >
                    Ver detalle
                  </Link>
                  {getRowQuickActions(order.status, order.deliveryMethod).map((action) =>
                    action.kind === "generar-ticket" ? (
                      <button
                        key="generar-ticket"
                        type="button"
                        disabled={updatingOrderId === order.id}
                        onClick={() => handleGenerateTicket(order.id)}
                        className="rounded-[8px] border border-border-gold bg-[rgba(197,160,77,0.08)] px-3 py-[6px] text-[12px] text-moss transition-colors hover:bg-[rgba(197,160,77,0.16)] disabled:opacity-50"
                      >
                        {updatingOrderId === order.id ? "Generando..." : action.label}
                      </button>
                    ) : (
                      <button
                        key={action.status}
                        type="button"
                        disabled={updatingOrderId === order.id}
                        onClick={() => handleQuickStatusChange(order.id, action.status, action.label)}
                        className="rounded-[8px] border border-border-gold bg-[rgba(197,160,77,0.08)] px-3 py-[6px] text-[12px] text-moss transition-colors hover:bg-[rgba(197,160,77,0.16)] disabled:opacity-50"
                      >
                        {action.label}
                      </button>
                    ),
                  )}
                </div>
              ),
            },
          ]}
          data={orders}
          description="Listado operativo con filtros por estado, fecha y metodo de entrega."
          rowKey={(order) => order.id}
          title="Pedidos recientes"
        />
        </div>

        <div className="admin-mobile-cards">
          {orders.length === 0 ? (
            <div className="admin-card" style={{ padding: "32px 20px", textAlign: "center", fontSize: 14, fontWeight: 300, color: "var(--text-light)" }}>
              No se encontraron pedidos con los filtros seleccionados.
            </div>
          ) : (
            orders.map((order) => <OrderMobileCard key={order.id} order={order} />)
          )}
        </div>
        </>
      ) : null}

      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => setPage((prev) => Math.max(1, prev - 1))}
          className="rounded-[8px] border border-border bg-white px-3 py-1.5 text-sm text-text-mid disabled:opacity-50"
        >
          Anterior
        </button>
        <span className="text-sm text-text-mid">
          Pagina {page} de {totalPages}
        </span>
        <button
          type="button"
          disabled={page >= totalPages}
          onClick={() => setPage((prev) => Math.min(totalPages, prev + 1))}
          className="rounded-[8px] border border-border bg-white px-3 py-1.5 text-sm text-text-mid disabled:opacity-50"
        >
          Siguiente
        </button>
      </div>
    </section>
  );
}

