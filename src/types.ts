// ── Holded API types (based on real API responses) ──

/** Address object used in billAddress */
export interface HoldedAddress {
  address: string | null;
  city: string | null;
  postalCode: string;
  province: string | null;
  country: string;
  countryCode: string;
  info: string;
}

/** Shipping address as returned by the API */
export interface HoldedShippingAddress {
  shippingId: string;
  name: string;
  address: string;
  city: string;
  postalCode: string;
  province: string;
  country: string;
  countryCode: string;
  notes: string;
  privateNotes: string;
}

/** Record reference (client or supplier) */
export interface HoldedRecord {
  num: number;
  name: string;
}

/** Contact defaults for invoicing */
export interface HoldedContactDefaults {
  salesChannel: string | number;
  expensesAccount: number;
  dueDays: number;
  paymentDay: number;
  paymentMethod: string | number;
  discount: number;
  language: string;
  currency: string;
  salesTax: string[];
  purchasesTax: string[];
  accumulateInForm347: string;
}

/** Full contact as returned by GET /api/invoicing/v1/contacts */
export interface HoldedContact {
  id: string;
  customId: string | null;
  name: string;
  code: string | null;
  vatnumber: string;
  tradeName: string | null;
  email: string | null;
  mobile: string | null;
  phone: string | null;
  type: string;
  iban: string;
  swift: string;
  groupId: string;
  clientRecord: HoldedRecord | number;
  supplierRecord: HoldedRecord | number;
  billAddress: HoldedAddress;
  customFields: unknown[];
  defaults: HoldedContactDefaults;
  socialNetworks: { website: string } | unknown[];
  tags: string[];
  notes: unknown[];
  contactPersons: unknown[];
  shippingAddresses: HoldedShippingAddress[];
  /** 1 = persona, 0 = empresa */
  isperson: number;
  createdAt: number;
  updatedAt: number;
  updatedHash?: string;
}

/** Payload for POST /api/v2/contacts */
export interface CreateContactPayload {
  name: string;
  /** DNI / CIF — maps to the `code` field in the contact */
  code: string;
  /** 1 = persona, 0 = empresa */
  isperson: number;
  tradeName?: string;
  email?: string;
  mobile?: string;
  phone?: string;
  vatnumber?: string;
  type?: string;
  billAddress?: {
    address?: string;
    city?: string;
    postalCode?: string;
    province?: string;
    country?: string;
    countryCode?: string;
  };
  defaults?: {
    salesTax?: string[];
    purchasesTax?: string[];
  };
  /** Legacy-only: V2 contact creation does not accept notes in the contact payload. */
  note?: string;
}

/** Response from POST /api/v2/contacts */
export interface CreateContactResponse {
  status?: number;
  info?: string;
  id: string;
}

// ── Holded Projects ──

export interface HoldedProject {
  id: string;
  name: string;
  /** Linked client (the project's contact in Holded), used as the search subtitle. */
  contactName?: string | null;
  /** Short project code, e.g. "AUT3". */
  key?: string | null;
}

/** Body of POST /v2/projects: the internal API's createProject takes only these. */
export interface CreateProjectPayload {
  name: string;
  contactId: string;
}

// ── Holded Sales Orders ──

export interface HoldedSalesOrderLine {
  projectId?: string | null;
  name?: string;
  units?: string;
  [key: string]: unknown;
}

export interface HoldedSalesOrder {
  id: string;
  documentNumber: string | null;
  contactId: string | null;
  contactName: string | null;
  description: string | null;
  date: string | null;
  dueDate: string | null;
  subtotal: string | null;
  discount: string | null;
  total: string | null;
  tax: string | null;
  currency: string | null;
  status: string | null;
  tags: string[];
  lines: HoldedSalesOrderLine[];
  projectId: string | null;
  url: string;
}

// ── Power-Up internal data ──

export interface CardHoldedData {
  contactId?: string;
  contactName?: string;
  email?: string;
  phone?: string;
  /** Short label for the selected address (shipping name or "street, city") */
  addressLabel?: string;
  /** Complete selected address used for the Google Maps destination. */
  addressMapQuery?: string;
  projectId?: string;
  projectName?: string;
}

/** Temporary data stored while the address selection popup is open */
export type PendingBillAddress =
  Pick<HoldedAddress, 'address' | 'city' | 'postalCode' | 'province' | 'country'>;
export type PendingShippingAddress = Pick<HoldedShippingAddress, 'name' | 'address' | 'city' | 'postalCode' | 'province' | 'country'>;

export interface PendingContactSelection {
  contactId: string;
  contactName: string;
  email?: string;
  phone?: string;
  billAddress: PendingBillAddress;
  shippingAddresses: PendingShippingAddress[];
}

// ── Trello Power-Up SDK types ──

export interface TrelloPowerUp {
  initialize(capabilities: Record<string, unknown>, options?: { appKey?: string; appName?: string }): void;
  iframe(options?: { appKey?: string; appName?: string }): TrelloContext;
}

export interface TrelloContext {
  set(scope: string, visibility: string, key: string, value: unknown): Promise<void>;
  get(scope: string, visibility: string, key: string): Promise<unknown>;
  remove(scope: string, visibility: string, key: string): Promise<void>;
  popup(options: {
    title: string;
    url: string;
    height?: number;
    mouseEvent?: MouseEvent;
  }): void;
  closePopup(): void;
  sizeTo(selector: string | HTMLElement): Promise<void>;
  arg(name: string, defaultValue?: string): string;
  signUrl(url: string): string;
  card(...fields: string[]): Promise<{ id: string; desc: string; [key: string]: unknown }>;
  board(...fields: string[]): Promise<{ id: string; name: string; [key: string]: unknown }>;
  member(...fields: string[]): Promise<{ id: string; fullName: string; username: string; [key: string]: unknown }>;
  getRestApi(): TrelloRestApi;
  /** Signed Trello JWT for the current member; the Holded proxy requires it. */
  jwt(options?: { state?: string }): Promise<string>;
}

export interface TrelloRestApi {
  authorize(opts: { expiration: string; scope: string }): Promise<string>;
  clearToken(): Promise<void>;
  isAuthorized(): Promise<boolean>;
  getToken(): Promise<string | null>;
}

declare global {
  interface Window {
    TrelloPowerUp: TrelloPowerUp;
  }
}
