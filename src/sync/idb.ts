/** Runs one request in its own transaction of an object store. */
export type Transact = <T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
) => Promise<T>

/** Runs one request in its own transaction of one of the object stores of a database. */
export type TransactIn = <T>(
  storeName: string,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
) => Promise<T>

/**
 * Opens an IndexedDB database on first use, at `version`. `upgrade` creates its stores. The result
 * of a request resolves once its transaction is committed: a full disk only fails at that point.
 *
 * The connection closes when another tab wants a newer version (`versionchange`), so that tab is
 * not kept waiting; the next request opens it again. `onBlocked` hears when this tab waits for
 * older tabs to let go of the database.
 */
export function idbDatabase(
  databaseName: string,
  version: number,
  upgrade: (database: IDBDatabase, oldVersion: number) => void,
  onBlocked: () => void = () =>
    console.warn(`mkdocseditor: ${databaseName} waits for other tabs to close it`),
): TransactIn {
  let database: Promise<IDBDatabase> | null = null
  const open = () =>
    (database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, version)
      request.onupgradeneeded = (event) => upgrade(request.result, event.oldVersion)
      request.onblocked = onBlocked
      request.onsuccess = () => {
        const opened = request.result
        opened.onversionchange = () => {
          opened.close()
          database = null
        }
        opened.onclose = () => {
          database = null
        }
        resolve(opened)
      }
      request.onerror = () => {
        database = null
        reject(request.error)
      }
    }))

  return async (storeName, mode, work) => {
    const transaction = (await open()).transaction(storeName, mode)
    return new Promise((resolve, reject) => {
      const request = work(transaction.objectStore(storeName))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error)
      transaction.onerror = () => reject(transaction.error)
    })
  }
}

/**
 * Opens an object store of an IndexedDB database on first use. `upgrade` creates the store. The
 * result resolves once the transaction is committed: a full disk only fails at that point.
 */
export function idbStore(
  databaseName: string,
  storeName: string,
  upgrade: (database: IDBDatabase) => void,
): Transact {
  const transact = idbDatabase(databaseName, 1, (database) => upgrade(database))
  return (mode, work) => transact(storeName, mode, work)
}
