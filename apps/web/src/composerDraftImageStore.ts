// Draft images live in IndexedDB: as data URLs in the draft's localStorage entry, a handful of
// screenshots filled the origin's ~5MB quota and every later draft write failed.
const DATABASE_NAME = "t3code:composer-draft-images";
const DATABASE_VERSION = 1;
const STORE_NAME = "images";
const REF_PREFIX = "t3-draft-image:";

interface StoredDraftImage {
  readonly blob: Blob;
  readonly savedAt: number;
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
    request.addEventListener("blocked", () => {
      database = undefined;
      reject(new Error("Draft image storage is blocked."));
    });
  }));
}

function completed(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await completed(transaction);
  return request?.result;
}

export function draftImageStorageAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

/** The value a persisted attachment keeps in `dataUrl` when its bytes are in IndexedDB. */
export function draftImageRef(id: string): string {
  return `${REF_PREFIX}${id}`;
}

export function isDraftImageRef(dataUrl: string): boolean {
  return dataUrl.startsWith(REF_PREFIX);
}

/** Resolves false when IndexedDB is unavailable or the write fails. */
export async function saveDraftImage(id: string, blob: Blob): Promise<boolean> {
  if (!draftImageStorageAvailable()) return false;
  try {
    const value: StoredDraftImage = { blob, savedAt: Date.now() };
    await withStore("readwrite", (store) => store.put(value, id));
    return true;
  } catch {
    return false;
  }
}

export async function loadDraftImage(id: string): Promise<Blob | null> {
  if (!draftImageStorageAvailable()) return null;
  try {
    const value = (await withStore("readonly", (store) => store.get(id))) as
      | StoredDraftImage
      | undefined;
    return value?.blob instanceof Blob ? value.blob : null;
  } catch {
    return null;
  }
}

/**
 * Deletes images no saved draft references. Recent ones stay: another window may hold a draft
 * that references them before its next localStorage write lands.
 */
export async function pruneDraftImages(referenced: ReadonlySet<string>, keepNewerThanMs: number) {
  if (!draftImageStorageAvailable()) return;
  const cutoff = Date.now() - keepNewerThanMs;
  try {
    await withStore("readwrite", (store) => {
      const cursorRequest = store.openCursor();
      cursorRequest.addEventListener("success", () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        const value = cursor.value as StoredDraftImage | undefined;
        if (!referenced.has(String(cursor.key)) && (value?.savedAt ?? 0) < cutoff) {
          cursor.delete();
        }
        cursor.continue();
      });
    });
  } catch {
    // Pruning is housekeeping; the next start tries again.
  }
}
