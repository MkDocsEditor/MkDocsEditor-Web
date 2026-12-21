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
 * Runs several requests over the object stores `storeNames` in one transaction: all of them
 * happen, or none (a full disk, a failed request). `work` issues the requests and calls
 * `finish` with the result, which resolves once the transaction is committed.
 */
export type TransactAll = <T>(
  storeNames: string[],
  mode: IDBTransactionMode,
  work: (transaction: IDBTransaction, finish: (value: T) => void) => void,
) => Promise<T>

export interface IdbDatabase {
  transact: TransactIn
  transactAll: TransactAll
}

/**
 * Opens an IndexedDB database on first use, at `version`. `upgrade` creates its stores, or
 * changes those of `oldVersion` in the upgrade's `transaction`. The result
 * of a request resolves once its transaction is committed: a full disk only fails at that point.
 *
 * The connection closes when another tab wants a newer version (`versionchange`), so that tab is
 * not kept waiting; the next request opens it again. `onBlocked` hears when this tab waits for
 * older tabs to let go of the database, `onOutdated` when a newer version of the app upgraded it
 * (this tab must be reloaded).
 */
export function idbDatabase(
  databaseName: string,
  version: number,
  upgrade: (database: IDBDatabase, oldVersion: number, transaction: IDBTransaction) => void,
  onBlocked: () => void = () =>
    console.warn(`mkdocseditor: ${databaseName} waits for other tabs to close it`),
  onOutdated: () => void = () => undefined,
): IdbDatabase {
  let database: Promise<IDBDatabase> | null = null
  const open = () =>
    (database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, version)
      request.onupgradeneeded = (event) =>
        upgrade(request.result, event.oldVersion, request.transaction!)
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
        // a newer version of the app upgraded the database in another tab
        if (request.error?.name === 'VersionError') onOutdated()
        reject(request.error)
      }
    }))

  const transactAll: TransactAll = async (storeNames, mode, work) => {
    const transaction = (await open()).transaction(storeNames, mode)
    return new Promise((resolve, reject) => {
      let result: unknown
      transaction.oncomplete = () => resolve(result as never)
      transaction.onabort = () => reject(transaction.error ?? new Error('Transaction aborted'))
      transaction.onerror = () => reject(transaction.error)
      try {
        work(transaction, (value) => (result = value))
      } catch (error) {
        transaction.abort()
        reject(error)
      }
    })
  }

  return {
    transactAll,
    transact: (storeName, mode, work) =>
      transactAll([storeName], mode, (transaction, finish) => {
        const request = work(transaction.objectStore(storeName))
        request.onsuccess = () => finish(request.result)
      }),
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
  const { transact } = idbDatabase(databaseName, 1, (database) => upgrade(database))
  return (mode, work) => transact(storeName, mode, work)
}
