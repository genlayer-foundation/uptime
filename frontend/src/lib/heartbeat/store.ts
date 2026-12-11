// Where the Heartbeat keeps its records, per network (lib/heartbeat/networks.ts). One data
// store: the app's Postgres (DATABASE_URL, store-pg.ts). Upstash KV (store-kv.ts) is only a
// fallback for BRADBURY, used when
//   - DATABASE_URL is unset, or
//   - DATABASE_URL is set but migrations 011/013 are not applied yet (so a
//     deploy that lands before `npm run db:migrate` keeps recording into KV).
// Clarke records in Postgres only. Nothing is ever copied between the two.
import { hasDatabase } from "@/lib/jobs/db";
import type { HeartbeatNet } from "./networks";
import * as kv from "./store-kv";
import * as pg from "./store-pg";
import type { ProbeRecord } from "./types";

export type { ProbeKind, ProbeRecord, VoteCounts } from "./types";

/** One network's store: what the runner and the API use. */
export interface NetStore {
  nextTick(): Promise<number>;
  addPending(rec: ProbeRecord): Promise<void>;
  claim(rec: ProbeRecord): Promise<boolean>;
  getPending(): Promise<ProbeRecord[]>;
  resolve(rec: ProbeRecord): Promise<void>;
  getResults(sinceSec: number): Promise<ProbeRecord[]>;
}

// Something to read or write: Postgres, KV (Bradbury only), or neither (the API answers 503).
export function storeConfigured(net: HeartbeatNet = "bradbury"): boolean {
  return hasDatabase() || (net === "bradbury" && kv.kvConfigured());
}

const pgFor = (net: HeartbeatNet): NetStore => ({
  nextTick: () => pg.nextTick(net),
  addPending: (r) => pg.addPending(r, net),
  claim: (r) => pg.claim(r, net),
  getPending: () => pg.getPending(net),
  resolve: (r) => pg.resolve(r, net),
  getResults: (s) => pg.getResults(s, net),
});

async function backend(net: HeartbeatNet): Promise<NetStore> {
  const kvOk = net === "bradbury" && kv.kvConfigured();
  if (hasDatabase()) {
    if (await pg.pgReady()) return pgFor(net);
    if (kvOk) return kv;
    throw new Error("Heartbeat tables missing: run `npm run db:migrate` (migrations/011_heartbeat.sql, 013_heartbeat_write.sql)");
  }
  if (kvOk) return kv;
  throw new Error(
    net === "bradbury"
      ? "No Heartbeat store configured (DATABASE_URL, or KV_REST_API_URL + KV_REST_API_TOKEN)"
      : `The ${net} Heartbeat records in Postgres only: DATABASE_URL is not configured`
  );
}

/** The store of one network; every call picks its backend afresh (see pgReady). */
export function storeFor(net: HeartbeatNet): NetStore {
  return {
    nextTick: async () => (await backend(net)).nextTick(),
    addPending: async (r) => (await backend(net)).addPending(r),
    claim: async (r) => (await backend(net)).claim(r),
    getPending: async () => (await backend(net)).getPending(),
    resolve: async (r) => (await backend(net)).resolve(r),
    getResults: async (s) => (await backend(net)).getResults(s),
  };
}

// Bradbury's, as before.
const bradbury = storeFor("bradbury");
export const nextTick = () => bradbury.nextTick();
export const addPending = (rec: ProbeRecord) => bradbury.addPending(rec);
export const claim = (rec: ProbeRecord) => bradbury.claim(rec);
export const getPending = () => bradbury.getPending();
export const resolve = (rec: ProbeRecord) => bradbury.resolve(rec);
export const getResults = (sinceSec: number) => bradbury.getResults(sinceSec);
