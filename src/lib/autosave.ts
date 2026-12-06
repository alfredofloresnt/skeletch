import { parseWireframe } from './wireframeFormat'
import type { WireframeDocument } from './types'

/**
 * Keeps the open document in IndexedDB so a reload doesn't lose it. IndexedDB rather than
 * localStorage because image fills are inlined as data URLs and quickly outgrow its quota.
 * Every call swallows storage failures: autosave must never break editing.
 */

const DB_NAME = 'skeletch'
const STORE = 'autosave'
const KEY = 'document'

export type RestoredDocument = ReturnType<typeof parseWireframe>

/** `?nosave` turns off both restore and write, so automated runs start clean and leave no trace. */
export function autosaveEnabled(search = typeof location === 'undefined' ? '' : location.search): boolean {
  return !new URLSearchParams(search).has('nosave')
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') throw new Error('IndexedDB unavailable')
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => {
      const db = request.result
      // Let a newer schema in another tab upgrade instead of blocking on us.
      db.onversionchange = () => {
        db.close()
        dbPromise = null
      }
      resolve(db)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('IndexedDB blocked'))
  })
  // A failed open (private mode, disabled storage) is retried on the next call.
  dbPromise.catch(() => {
    dbPromise = null
  })
  return dbPromise
}

async function run<T>(
  mode: IDBTransactionMode,
  op: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb()
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode)
    const request = op(tx.objectStore(STORE))
    tx.oncomplete = () => resolve(request.result)
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error)
  })
}

/** The last autosaved document, sanitized like an opened file, or null if none or unreadable. */
export async function loadAutosave(): Promise<RestoredDocument | null> {
  try {
    const raw = await run('readonly', (store) => store.get(KEY))
    return raw ? parseWireframe(raw) : null
  } catch {
    return null
  }
}

/** Store `doc` (as produced by serializeWireframe). Resolves false when storage refused it. */
export async function saveAutosave(doc: WireframeDocument): Promise<boolean> {
  try {
    await run('readwrite', (store) => store.put(doc, KEY))
    return true
  } catch {
    return false
  }
}
