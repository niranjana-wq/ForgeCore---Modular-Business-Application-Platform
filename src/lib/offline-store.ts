import type { SyncMutation, TenantModule, TenantRecord } from '../packages/forgecore-api-client/index.ts';

export interface OfflineSnapshot {
  organizationId: number;
  records: TenantRecord[];
  modules: TenantModule[];
  lastSyncedAt: string;
}

export interface QueuedOfflineMutation extends SyncMutation {
  organizationId: number;
  createdAt: string;
  localTempId?: number;
}

const DB_NAME = 'forgecore-offline-v1';
const DB_VERSION = 1;
const SNAPSHOTS_STORE = 'snapshots';
const MUTATIONS_STORE = 'mutations';

// In-memory fallback for Node/test environments without IndexedDB
const memorySnapshots = new Map<number, OfflineSnapshot>();
const memoryMutations = new Map<string, QueuedOfflineMutation>();
let memoryDeviceId: string | null = null;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined' && typeof indexedDB.open === 'function';
}

function openOfflineDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(SNAPSHOTS_STORE)) {
        db.createObjectStore(SNAPSHOTS_STORE, { keyPath: 'organizationId' });
      }
      if (!db.objectStoreNames.contains(MUTATIONS_STORE)) {
        const mutStore = db.createObjectStore(MUTATIONS_STORE, { keyPath: 'clientMutationId' });
        mutStore.createIndex('organizationId', 'organizationId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB offline store.'));
  });
}

export function getOrCreateLocalDeviceId(): string {
  if (typeof window !== 'undefined' && window.localStorage) {
    const existing = window.localStorage.getItem('fc_device_id');
    if (existing && existing.trim()) return existing.trim();
    const created =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `dev-${crypto.randomUUID()}`
        : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    window.localStorage.setItem('fc_device_id', created);
    return created;
  }
  if (!memoryDeviceId) {
    memoryDeviceId = `dev-node-${Date.now().toString(36)}`;
  }
  return memoryDeviceId;
}

export async function saveTenantSnapshot(snapshot: OfflineSnapshot): Promise<void> {
  memorySnapshots.set(snapshot.organizationId, snapshot);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOTS_STORE, 'readwrite');
      tx.objectStore(SNAPSHOTS_STORE).put(snapshot);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Snapshot write failed.'));
    });
    db.close();
  } catch {
    // Keep in-memory copy as fallback
  }
}

export async function loadTenantSnapshot(organizationId: number): Promise<OfflineSnapshot | null> {
  if (!hasIndexedDb()) {
    return memorySnapshots.get(organizationId) ?? null;
  }
  try {
    const db = await openOfflineDb();
    const res = await new Promise<OfflineSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(SNAPSHOTS_STORE, 'readonly');
      const req = tx.objectStore(SNAPSHOTS_STORE).get(organizationId);
      req.onsuccess = () => resolve((req.result as OfflineSnapshot | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('Snapshot read failed.'));
    });
    db.close();
    return res ?? memorySnapshots.get(organizationId) ?? null;
  } catch {
    return memorySnapshots.get(organizationId) ?? null;
  }
}

export async function queueOfflineMutation(mutation: QueuedOfflineMutation): Promise<void> {
  memoryMutations.set(mutation.clientMutationId, mutation);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MUTATIONS_STORE, 'readwrite');
      tx.objectStore(MUTATIONS_STORE).put(mutation);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Mutation queue write failed.'));
    });
    db.close();
  } catch {
    // In-memory fallback already updated
  }
}

export async function listOfflineMutations(organizationId: number): Promise<QueuedOfflineMutation[]> {
  if (!hasIndexedDb()) {
    return Array.from(memoryMutations.values())
      .filter((m) => m.organizationId === organizationId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  try {
    const db = await openOfflineDb();
    const items = await new Promise<QueuedOfflineMutation[]>((resolve, reject) => {
      const tx = db.transaction(MUTATIONS_STORE, 'readonly');
      const index = tx.objectStore(MUTATIONS_STORE).index('organizationId');
      const req = index.getAll(organizationId);
      req.onsuccess = () => resolve((req.result as QueuedOfflineMutation[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error('Mutation queue read failed.'));
    });
    db.close();
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  } catch {
    return Array.from(memoryMutations.values())
      .filter((m) => m.organizationId === organizationId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}

export async function removeOfflineMutation(clientMutationId: string): Promise<void> {
  memoryMutations.delete(clientMutationId);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOfflineDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(MUTATIONS_STORE, 'readwrite');
      tx.objectStore(MUTATIONS_STORE).delete(clientMutationId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Mutation delete failed.'));
    });
    db.close();
  } catch {
    // Ignored
  }
}

export async function clearOfflineMutations(organizationId: number): Promise<void> {
  for (const [id, mut] of memoryMutations.entries()) {
    if (mut.organizationId === organizationId) {
      memoryMutations.delete(id);
    }
  }
  if (!hasIndexedDb()) return;
  const existing = await listOfflineMutations(organizationId);
  for (const item of existing) {
    await removeOfflineMutation(item.clientMutationId);
  }
}

export function _resetOfflineStoreForTest(): void {
  memorySnapshots.clear();
  memoryMutations.clear();
  memoryDeviceId = null;
}
