export type ChilexpressCoverageRequest = {
  regionCode?: string;
  commune: string;
};

export type ChilexpressCoverageArea = {
  countyCode?: string;
  countyName?: string;
  regionCode?: string;
  coverageName?: string;
};

export type ChilexpressPackage = {
  weightKg: number;
  heightCm: number;
  widthCm: number;
  lengthCm: number;
};

export type ChilexpressRateRequest = {
  originCoverageCode: string;
  destinationCoverageCode: string;
  package: ChilexpressPackage;
  productType?: number;
  contentType?: number;
  declaredWorth?: number;
  deliveryTime?: number;
  /** TCC — obtenido de CHILEXPRESS_TCC, nunca del frontend. */
  customerCardNumber?: string;
};

/**
 * `serviceValueDiscount` es el valor final del servicio según el contrato oficial
 * (rest-rating-api.json). `effectiveValue` ya resuelve cuál usar: serviceValueDiscount
 * si es un número válido, si no cae a serviceValue.
 */
export type ChilexpressRateOption = {
  serviceTypeCode: string;
  serviceDescription: string;
  serviceValue: number;
  serviceValueDiscount: number | null;
  effectiveValue: number;
  deliveryType?: number;
  conditions?: string;
};

export type ChilexpressShipmentRequest = {
  orderNumber: string;
  serviceTypeCode: string;
  originCoverageCode: string;
  destinationCoverageCode: string;
  package: ChilexpressPackage;
  declaredWorth: number;
  /** 0 = Solo Datos, 1 = EPL Zebra, 2 = Imagen Binaria. Crecer usa 2. */
  labelType: 0 | 1 | 2;
  recipient: {
    name: string;
    email: string;
    phone: string;
  };
  address: {
    street: string;
    number: string;
    apartment?: string | null;
    commune: string;
    observation?: string | null;
  };
  sender: {
    name: string;
    email: string;
    phone: string;
    street: string;
    number: string;
    apartment?: string | null;
    commune: string;
  };
};

export type ChilexpressShipmentResponse = {
  transportOrderNumber: string | null;
  /** data.header.certificateNumber: certificado (agrupacion de OT) que Chilexpress crea al generar el envio. */
  certificateNumber: string | null;
  reference: string | null;
  serviceDescription: string | null;
  /** statusCode general de la respuesta (0 = exito segun el contrato). null si no vino. */
  apiStatusCode: number | null;
  /** statusCode del detalle (por bulto). null si no vino. */
  detailStatusCode: number | null;
  /** data.header.countOfGeneratedOrders. null si no vino. */
  generatedOrders: number | null;
  /** Cantidad de elementos en data.detail. */
  detailCount: number;
  /** Base64 crudo de label.labelData (labelType=2 => imagen binaria). null si Chilexpress no devolvió etiqueta. */
  labelData: string | null;
  /** Mime type detectado por el contenido: image/jpeg, image/png, application/pdf u octet-stream. */
  labelMimeType: string | null;
  raw: unknown;
};

export type ChilexpressTrackingEvent = {
  dateTime: string | null;
  description: string;
  location: string | null;
  motive: string | null;
  clientDescription: string | null;
};

/** Resultado de POST /tracking (consulta individual). `found: false` NO prueba que la OT no exista (ver client.ts). */
export type ChilexpressTrackingResult =
  | {
      found: true;
      transportOrderNumber: string;
      certificateNumber: string | null;
      reference: string | null;
      status: string | null;
      service: string | null;
      locationStatus: string | null;
      /** Mas reciente primero. Vacio si Chilexpress aun no registra eventos (p. ej. "EN PRE-RECEPCION"). */
      events: ChilexpressTrackingEvent[];
      delivery: { receptorName: string | null; deliveredAt: string | null } | null;
    }
  | { found: false; apiStatusCode: number | null; description: string | null };
