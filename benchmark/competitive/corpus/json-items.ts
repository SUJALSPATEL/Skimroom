/* eslint-disable @typescript-eslint/restrict-template-expressions -- text generator */
/** JSON-shaped tool outputs. Text is built explicitly where spelling matters. */
import { timestamp, type Random } from "./random.js";
import {
  CITIES,
  FIRST_NAMES,
  LAST_NAMES,
  MODULES,
  SENTENCES,
  STATUSES,
  capitalize,
  ENTITIES,
} from "./vocabulary.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function person(random: Random): { name: string; email: string } {
  const first = random.pick(FIRST_NAMES);
  const last = random.pick(LAST_NAMES);
  return {
    name: `${first} ${last}`,
    email: `${first}.${last}@freight.example`.toLowerCase(),
  };
}

function shipment(random: Random, index: number): { [key: string]: Json } {
  const contact = person(random);
  const status = random.pick(STATUSES);
  return {
    id: `shp_${random.hex(10)}`,
    reference: `HB-2026-${10400 + index * random.int(1, 3)}`,
    status,
    origin: random.pick(CITIES),
    destination: random.pick(CITIES),
    customer: { id: random.int(1200, 1290), name: contact.name, email: contact.email },
    weight_kg: Number(random.decimal(3, 940, 2)),
    pieces: random.int(1, 24),
    hazardous: random.chance(0.08),
    delivered_at: status === "delivered" ? timestamp(random.int(0, 9e8)) : null,
    created_at: timestamp(-random.int(1e6, 9e8)),
    note: random.chance(0.35) ? random.pick(SENTENCES) : "",
  };
}

export function shipments(random: Random, count: number, indent?: number): string {
  const rows = Array.from({ length: count }, (_, index) => shipment(random, index));
  return JSON.stringify(rows, null, indent);
}

/** Low-cardinality records: the same few values come back again and again. */
export function permissionMatrix(random: Random, count: number, indent?: number): string {
  const rows = Array.from({ length: count }, (_, index) => ({
    resource: `${random.pick(MODULES)}.${random.pick(ENTITIES)}`,
    action: random.pick(["read", "write", "delete", "approve"]),
    role: random.pick(["dispatcher", "accountant", "admin", "viewer"]),
    effect: random.chance(0.8) ? "allow" : "deny",
    conditions: random.chance(0.2) ? { region: random.pick(["emea", "apac"]) } : {},
    policyId: `pol-${400 + Math.floor(index / 6)}`,
    inherited: random.chance(0.5),
  }));
  return JSON.stringify(rows, null, indent);
}

/** Paginated API envelope around records with nested objects. */
export function apiPage(random: Random, count: number, indent?: number): string {
  const items = Array.from({ length: count }, (_, index) => {
    const author = person(random);
    const labels = random.sample(
      ["bug", "regression", "docs", "p1", "p2", "infra"],
      random.int(0, 3),
    );
    return {
      number: 2210 - index * random.int(1, 2),
      title: `${capitalize(random.pick(MODULES))}: ${random.pick(SENTENCES).slice(0, 58)}`,
      state: random.chance(0.6) ? "open" : "closed",
      user: {
        login: author.email.split("@")[0] ?? "",
        id: random.int(10000, 99999),
        type: "User",
      },
      labels: labels.map((name) => ({ name, color: random.hex(6) })),
      comments: random.int(0, 31),
      assignee: random.chance(0.4)
        ? { login: person(random).email.split("@")[0] ?? "" }
        : null,
      updated_at: timestamp(random.int(0, 4e8)),
      html_url: `https://git.freight.example/harbor/api/issues/${2210 - index}`,
      body: random.sample(SENTENCES, random.int(1, 3)).join(" "),
    };
  });
  return JSON.stringify(
    {
      items,
      total_count: count * 7 + 3,
      next: `/issues?cursor=${random.token(18)}`,
      incomplete_results: false,
    },
    null,
    indent,
  );
}

/** Rows whose keys differ: an audit feed with several event schemas. */
export function mixedEvents(random: Random, count: number, indent?: number): string {
  const rows = Array.from({ length: count }, (_, index): Json => {
    const base = { seq: 88000 + index, at: timestamp(index * 1713 + random.int(0, 900)) };
    switch (random.int(0, 4)) {
      case 0:
        return {
          ...base,
          type: "login",
          user: person(random).email,
          ip: `10.${random.int(0, 9)}.${random.int(0, 255)}.${random.int(1, 254)}`,
          mfa: random.chance(0.7),
        };
      case 1:
        return {
          ...base,
          type: "status_changed",
          shipment: `shp_${random.hex(10)}`,
          from: random.pick(STATUSES),
          to: random.pick(STATUSES),
        };
      case 2:
        return {
          ...base,
          type: "error",
          code: random.pick(["E_TIMEOUT", "E_CONFLICT", "E_QUOTA"]),
          message: random.pick(SENTENCES),
          retryable: random.chance(0.5),
          attempts: random.int(1, 5),
        };
      case 3:
        return {
          ...base,
          type: "price",
          lane: [random.pick(CITIES), random.pick(CITIES)],
          amount: Number(random.decimal(80, 4100, 2)),
          currency: "EUR",
          breakdown: {
            fuel: Number(random.decimal(5, 90, 2)),
            toll: random.int(0, 40),
            handling: null,
          },
        };
      default:
        return random.chance(0.15) ? null : { ...base, type: "heartbeat" };
    }
  });
  return JSON.stringify(rows, null, indent);
}

/** Deeply nested configuration, no table to find. */
export function nestedConfig(random: Random): string {
  const service = (name: string): Json => ({
    image: `registry.freight.example/${name}:${random.int(1, 4)}.${random.int(0, 30)}.${random.int(0, 9)}`,
    replicas: random.int(1, 6),
    resources: {
      requests: {
        cpu: `${random.int(1, 9) * 50}m`,
        memory: `${random.int(2, 16) * 64}Mi`,
      },
      limits: { cpu: `${random.int(1, 4)}`, memory: `${random.int(1, 4)}Gi` },
    },
    env: Object.fromEntries(
      random
        .sample(
          [
            "LOG_LEVEL",
            "DB_POOL_SIZE",
            "CACHE_TTL",
            "REGION",
            "QUEUE_URL",
            "TRACE_RATIO",
          ],
          random.int(2, 5),
        )
        .map((key) => [
          key,
          random.pick([
            "info",
            "debug",
            "20",
            "300",
            "eu-north",
            "0.25",
            "amqp://queue.internal",
          ]),
        ]),
    ),
    probes: {
      liveness: { path: "/healthz", periodSeconds: random.int(5, 30) },
      readiness: { path: "/readyz", periodSeconds: random.int(5, 30) },
    },
    dependsOn: random.sample(MODULES, random.int(0, 3)),
  });
  return JSON.stringify(
    {
      version: 3,
      environment: "staging",
      services: Object.fromEntries(
        random.sample(MODULES, 9).map((name) => [name, service(name)]),
      ),
      ingress: {
        tls: true,
        hosts: ["api.staging.freight.example", "track.staging.freight.example"],
      },
    },
    null,
    2,
  );
}

/** Numbers whose exact spelling matters, written as text rather than parsed. */
export function preciseNumbers(random: Random, count: number, pretty: boolean): string {
  const gap = pretty ? " " : "";
  const rows = Array.from({ length: count }, (_, index) => {
    const fields = [
      `"sensor":${gap}"${random.pick(["reefer", "axle", "gps", "door"])}-${pad3(random.int(1, 40))}"`,
      `"lat":${gap}${random.decimal(-60, 60, 15)}`,
      `"lon":${gap}${random.decimal(-170, 170, 15)}`,
      `"drift":${gap}${random.decimal(1, 9, random.int(1, 6))}e-${random.int(5, 14)}`,
      `"reading":${gap}${random.decimal(0, 40, random.int(1, 3))}0`,
      `"counter":${gap}90071992547${random.int(10000, 99999)}${index}`,
      `"ok":${gap}${random.chance(0.9) ? "true" : "false"}`,
    ];
    return pretty ? `  {\n    ${fields.join(",\n    ")}\n  }` : `{${fields.join(",")}}`;
  });
  return pretty ? `[\n${rows.join(",\n")}\n]` : `[${rows.join(",")}]`;
}

function pad3(value: number): string {
  return String(value).padStart(3, "0");
}

/** Valid JSON in which some objects name the same key twice. */
export function duplicateKeys(random: Random, count: number): string {
  const rows = Array.from({ length: count }, () => {
    const header = random.pick(["x-trace", "set-cookie", "via"]);
    return `  {"method": "${random.pick(["GET", "POST", "PATCH"])}", "path": "/v2/${random.pick(ENTITIES)}s/${random.int(100, 999)}", "headers": {"${header}": "${random.hex(12)}", "accept": "application/json", "${header}": "${random.hex(12)}"}, "status": ${random.pick([200, 201, 204, 404, 409, 500])}, "ms": ${random.decimal(1, 900, 1)}}`;
  });
  return `[\n${rows.join(",\n")}\n]`;
}

/** Newline-delimited JSON, one structured log record per line. */
export function ndjson(random: Random, count: number): string {
  let at = 0;
  return Array.from({ length: count }, () => {
    at += random.int(3, 2400);
    const level = random.pick(["info", "info", "info", "debug", "warn", "error"]);
    const module = random.pick(MODULES);
    return JSON.stringify({
      level,
      time: timestamp(at),
      svc: module,
      reqId: random.hex(8),
      msg:
        level === "error"
          ? `failed to ${random.pick(["load", "persist", "sign"])} ${random.pick(ENTITIES)} ${random.int(100, 9999)}`
          : `${random.pick(["handled", "queued", "cached", "fetched"])} ${random.pick(ENTITIES)}`,
      ms: random.int(1, 840),
      ...(level === "error"
        ? {
            err: {
              code: random.pick(["ECONNRESET", "EPIPE", "23505"]),
              attempt: random.int(1, 4),
            },
          }
        : {}),
    });
  }).join("\n");
}

/** Column metadata as a database tool returns it. */
export function databaseRows(random: Random, count: number): string {
  const rows = Array.from({ length: count }, (_, index) => ({
    invoice_id: 700100 + index,
    customer_id: random.int(1200, 1290),
    issued_on: timestamp(index * 5400000).slice(0, 10),
    due_on: timestamp(index * 5400000 + 2592000000).slice(0, 10),
    currency: random.pick(["EUR", "EUR", "USD", "GBP"]),
    net: random.decimal(40, 9800, 2),
    tax: random.decimal(1, 900, 2),
    paid: random.chance(0.7),
    region: random.pick(["north", "south", "baltic"]),
  }));
  return JSON.stringify({ rowCount: count, command: "SELECT", rows }, null, 2);
}
