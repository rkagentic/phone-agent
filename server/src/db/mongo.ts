import { MongoClient, type Collection, type Db } from 'mongodb';
import type { AppointmentDoc, CallDoc } from './types.js';

export interface SlotClaimDoc {
  /** `${date}|${bay}|${blockStartMinutes}` — the unique _id makes a claim atomic. */
  _id: string;
  reference: string;
}

export interface Collections {
  calls: Collection<CallDoc>;
  appointments: Collection<AppointmentDoc>;
  slotClaims: Collection<SlotClaimDoc>;
}

export interface Database {
  client: MongoClient;
  db: Db;
  collections: Collections;
  close(): Promise<void>;
}

export async function connectDatabase(uri: string, dbName?: string): Promise<Database> {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);
  const collections: Collections = {
    calls: db.collection<CallDoc>('calls'),
    appointments: db.collection<AppointmentDoc>('appointments'),
    slotClaims: db.collection<SlotClaimDoc>('slot_claims'),
  };
  await Promise.all([
    collections.calls.createIndex({ startedAt: -1 }),
    collections.calls.createIndex({ callSid: 1 }, { unique: true }, undefined),
    collections.appointments.createIndex({ reference: 1 }, { unique: true }, undefined),
    collections.appointments.createIndex({ date: 1, startMinutes: 1 }),
    collections.slotClaims.createIndex({ reference: 1 }),
  ]);
  return { client, db, collections, close: () => client.close() };
}
