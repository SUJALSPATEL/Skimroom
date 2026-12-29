/** Made-up vocabulary for a fictional freight company. Nothing here is real. */
export const ENTITIES = [
  "shipment",
  "invoice",
  "warehouse",
  "carrier",
  "manifest",
  "parcel",
  "customer",
  "booking",
  "tariff",
  "container",
  "pallet",
  "driver",
  "depot",
  "consignment",
  "surcharge",
  "quote",
  "claim",
  "lane",
  "voucher",
  "schedule",
] as const;

export const VERBS = [
  "create",
  "update",
  "archive",
  "reconcile",
  "assign",
  "validate",
  "publish",
  "calculate",
  "resolve",
  "merge",
  "import",
  "export",
  "cancel",
  "split",
  "audit",
] as const;

export const ADJECTIVES = [
  "stale",
  "pending",
  "duplicate",
  "partial",
  "expired",
  "overdue",
  "oversized",
  "unassigned",
  "locked",
  "missing",
  "inactive",
  "nested",
  "empty",
  "refunded",
] as const;

export const FIRST_NAMES = [
  "Ilse",
  "Tomasz",
  "Noor",
  "Akira",
  "Beatriz",
  "Olu",
  "Freya",
  "Mateus",
  "Priya",
  "Henrik",
  "Zainab",
  "Luca",
  "Marisol",
  "Dmitri",
  "Aoife",
  "Kwame",
  "Sanne",
  "Rohan",
] as const;

export const LAST_NAMES = [
  "Vandermeer",
  "Okonjo",
  "Lindqvist",
  "Castellanos",
  "Brzezinski",
  "Haraldsen",
  "Mukherjee",
  "Fairweather",
  "Abernathy",
  "Novakova",
  "Quintero",
  "Oduya",
  "Tanaka",
  "Rosenthal",
  "Delacroix",
  "Whitlock",
] as const;

export const CITIES = [
  "Rotterdam",
  "Gdansk",
  "Valencia",
  "Busan",
  "Halifax",
  "Santos",
  "Mombasa",
  "Antwerp",
  "Oakland",
  "Fremantle",
  "Izmir",
  "Tallinn",
  "Cork",
  "Trieste",
] as const;

export const STATUSES = [
  "in_transit",
  "delivered",
  "customs_hold",
  "awaiting_pickup",
  "exception",
  "returned",
] as const;

export const MODULES = [
  "billing",
  "routing",
  "tracking",
  "inventory",
  "auth",
  "notifications",
  "pricing",
  "customs",
  "reporting",
  "scheduler",
  "webhooks",
  "search",
] as const;

export const SENTENCES = [
  "Left at the side entrance because the loading bay was closed for resurfacing.",
  "Customer asked for the pallet jack to be included with the next run.",
  "Seal number did not match the bill of lading; photographed and re-sealed on site.",
  "Two cartons show water damage on the lower corner, contents appear dry.",
  "Rescheduled twice, the consignee only accepts deliveries before noon.",
  "Temperature logger reported a short excursion during the ferry crossing.",
  "Driver waited forty minutes at the gate, detention may apply.",
  "Address line two was missing the unit number, confirmed over the phone.",
  "Paperwork is with the broker and should clear by tomorrow morning.",
  "Split across two vehicles because of the axle weight limit on the old bridge.",
  "Recipient refused one item that was not on the original purchase order.",
  "Weight differs from the declared figure by more than the agreed tolerance.",
] as const;

export function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
