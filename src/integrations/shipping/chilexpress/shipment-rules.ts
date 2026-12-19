import { ChilexpressPreflightError } from "./errors";
import type { ChilexpressShipmentRequest } from "./types";

/**
 * Reglas de rest-transport-orders-api (POST /transport-orders), tabla de campos:
 *   customerCardNumber numeric(12) | countyCoverageCode string(4) | streetName string(100)
 *   streetNumber string(10) | contacts.name string(100) | phoneNumber string(15) | mail obligatorio
 *   package: weight numeric(10,2), height/width/length enteros, serviceDeliveryCode entero,
 *   deliveryReference string(150), groupReference vacio en OT individual.
 * Aqui se normaliza lo que se puede normalizar sin cambiar el significado (telefono, espacios,
 * redondeos) y se RECHAZA lo que no (direccion demasiado larga): mejor un error claro antes de
 * llamar a Chilexpress que una OT con la direccion cortada.
 */

const MAX = {
  coverageCode: 4,
  streetName: 100,
  streetNumber: 10,
  contactName: 100,
  phone: 15,
  deliveryReference: 150,
  customerCardNumber: 12,
} as const;

export function collapseSpaces(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** Deja solo digitos ("+56 9 8133-6797" -> "56981336797"). */
export function normalizePhone(value: string | null | undefined): string {
  return (value ?? "").replace(/\D+/g, "");
}

function fail(message: string): never {
  throw new ChilexpressPreflightError("invalid_shipment_data", message);
}

function requireLength(label: string, value: string, max: number): string {
  if (!value) {
    fail(`Falta el dato "${label}" para generar la etiqueta.`);
  }
  if (value.length > max) {
    fail(`"${label}" supera el maximo de ${max} caracteres que acepta Chilexpress (${value.length}). Corrigelo en el pedido o en /admin/envios.`);
  }
  return value;
}

/**
 * Numero de OT escrito a mano (el que entrega la sucursal o el Portal Empresa al despachar sin la
 * integracion). Una OT real son varios digitos y nunca 0. Devuelve null si no es valido.
 */
export function parseManualTransportOrderNumber(value: string | null | undefined): string | null {
  const digits = (value ?? "").replace(/\s+/g, "");
  return /^[1-9]\d{5,14}$/.test(digits) ? digits : null;
}

export type NormalizedShipment = {
  customerCardNumber: string;
  originCoverageCode: string;
  destinationCoverageCode: string;
  destination: { streetName: string; streetNumber: string; supplement: string; observation: string };
  sender: { streetName: string; streetNumber: string; supplement: string };
  recipient: { name: string; phone: string; mail: string };
  senderContact: { name: string; phone: string; mail: string };
  package: {
    weight: number;
    height: number;
    width: number;
    length: number;
    serviceDeliveryCode: number;
    deliveryReference: string;
    declaredValue: number;
  };
};

export function normalizeShipmentRequest(request: ChilexpressShipmentRequest, customerCardNumber: string): NormalizedShipment {
  const tcc = collapseSpaces(customerCardNumber);
  if (!/^\d{1,12}$/.test(tcc)) {
    fail(`CHILEXPRESS_TCC invalida: debe ser numerica de hasta ${MAX.customerCardNumber} digitos.`);
  }

  const serviceDeliveryCode = Number(request.serviceTypeCode);
  if (!Number.isInteger(serviceDeliveryCode) || serviceDeliveryCode <= 0) {
    fail(`Codigo de servicio Chilexpress invalido: "${request.serviceTypeCode}".`);
  }

  const weight = Math.round(request.package.weightKg * 100) / 100;
  if (!Number.isFinite(weight) || weight <= 0) {
    fail("El peso del paquete debe ser mayor que 0.");
  }

  const dimension = (label: string, value: number) => {
    const rounded = Math.round(value);
    if (!Number.isFinite(rounded) || rounded < 1) {
      fail(`La dimension "${label}" del paquete debe ser un entero mayor o igual a 1 cm.`);
    }
    return rounded;
  };

  const recipientPhone = normalizePhone(request.recipient.phone);
  const senderPhone = normalizePhone(request.sender.phone);
  if (recipientPhone.length < 8 || recipientPhone.length > MAX.phone) {
    fail(`El telefono del destinatario debe tener entre 8 y ${MAX.phone} digitos (tiene ${recipientPhone.length}). Corrigelo en el pedido.`);
  }
  if (senderPhone.length < 8 || senderPhone.length > MAX.phone) {
    fail(`El telefono del remitente (/admin/envios) debe tener entre 8 y ${MAX.phone} digitos.`);
  }

  const recipientMail = collapseSpaces(request.recipient.email);
  const senderMail = collapseSpaces(request.sender.email);
  if (!recipientMail || !senderMail) {
    fail("Faltan correos de contacto (destinatario o remitente) para generar la etiqueta.");
  }

  const deliveryReference = requireLength("referencia del envio", collapseSpaces(request.orderNumber), MAX.deliveryReference);

  return {
    customerCardNumber: tcc,
    originCoverageCode: requireLength("cobertura de origen", collapseSpaces(request.originCoverageCode), MAX.coverageCode),
    destinationCoverageCode: requireLength("cobertura de destino", collapseSpaces(request.destinationCoverageCode), MAX.coverageCode),
    destination: {
      streetName: requireLength("calle de destino", collapseSpaces(request.address.street), MAX.streetName),
      streetNumber: requireLength("numero de calle de destino", collapseSpaces(request.address.number), MAX.streetNumber),
      supplement: collapseSpaces(request.address.apartment),
      observation: collapseSpaces(request.address.observation),
    },
    sender: {
      streetName: requireLength("calle de origen", collapseSpaces(request.sender.street), MAX.streetName),
      streetNumber: requireLength("numero de calle de origen", collapseSpaces(request.sender.number), MAX.streetNumber),
      supplement: collapseSpaces(request.sender.apartment),
    },
    // Los nombres si se pueden recortar sin riesgo de entrega.
    recipient: {
      name: requireLength("nombre del destinatario", collapseSpaces(request.recipient.name).slice(0, MAX.contactName), MAX.contactName),
      phone: recipientPhone,
      mail: recipientMail,
    },
    senderContact: {
      name: requireLength("nombre del remitente", collapseSpaces(request.sender.name).slice(0, MAX.contactName), MAX.contactName),
      phone: senderPhone,
      mail: senderMail,
    },
    package: {
      weight,
      height: dimension("alto", request.package.heightCm),
      width: dimension("ancho", request.package.widthCm),
      length: dimension("largo", request.package.lengthCm),
      serviceDeliveryCode,
      deliveryReference,
      declaredValue: Math.max(1, Math.round(request.declaredWorth)),
    },
  };
}
