/* ============================================================
 * db.js · Capa de persistencia local (IndexedDB)
 * El stock se calcula sumando movements, nunca sobrescribiendo.
 * ============================================================ */
(function (global) {
  'use strict';

  const DB_NAME = 'bodegas-pos';
  const DB_VERSION = 2;
  let dbPromise = null;

  const STORES = {
    products: { keyPath: 'id', indexes: [['sku', 'sku'], ['nombre', 'nombre']] },
    movements: { keyPath: 'id', indexes: [['product_id', 'product_id'], ['synced', 'synced']] },
    sales: { keyPath: 'id', indexes: [['fecha', 'fecha']] },
    sale_items: { keyPath: 'id', indexes: [['sale_id', 'sale_id']] },
    payments: { keyPath: 'id', indexes: [['sale_id', 'sale_id']] },
    customers: { keyPath: 'id', indexes: [] },
    receivables: { keyPath: 'id', indexes: [['cliente_id', 'cliente_id']] },
    abonos: { keyPath: 'id', indexes: [['receivable_id', 'receivable_id']] },
    cash_sessions: { keyPath: 'id', indexes: [] },
    invoices: { keyPath: 'id', indexes: [['sale_id', 'sale_id'], ['serie', 'serie'], ['emitida_at', 'emitida_at']] },
    fiscal_notes: { keyPath: 'id', indexes: [['invoice_id', 'invoice_id'], ['tipo', 'tipo']] },
    outbox: { keyPath: 'id', indexes: [['synced', 'synced']] },
    meta: { keyPath: 'key', indexes: [] }
  };

  function uid() {
    if (global.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;
        Object.entries(STORES).forEach(([name, def]) => {
          if (db.objectStoreNames.contains(name)) return;
          const store = db.createObjectStore(name, { keyPath: def.keyPath });
          def.indexes.forEach(([indexName, keyPath]) => {
            store.createIndex(indexName, keyPath, { unique: false });
          });
        });
      };

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }

  function req(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /** Ejecuta varias operaciones en una sola transacción atómica. */
  function transaction(storeNames, mode, fn) {
    return open().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transacción abortada'));

      Promise.resolve(fn(tx))
        .then((value) => { result = value; })
        .catch((error) => {
          try { tx.abort(); } catch (_) { /* ya abortada */ }
          reject(error);
        });
    }));
  }

  async function put(store, value) {
    const db = await open();
    return req(db.transaction(store, 'readwrite').objectStore(store).put(value));
  }

  async function get(store, key) {
    const db = await open();
    return req(db.transaction(store, 'readonly').objectStore(store).get(key));
  }

  async function getAll(store) {
    const db = await open();
    return req(db.transaction(store, 'readonly').objectStore(store).getAll());
  }

  async function getAllByIndex(store, index, value) {
    const db = await open();
    return req(db.transaction(store, 'readonly').objectStore(store).index(index).getAll(value));
  }

  async function count(store) {
    const db = await open();
    return req(db.transaction(store, 'readonly').objectStore(store).count());
  }

  async function del(store, key) {
    const db = await open();
    return req(db.transaction(store, 'readwrite').objectStore(store).delete(key));
  }

  /** Vacía varias tiendas en una sola transacción (para reemplazar datos). */
  async function clearStores(storeNames) {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, 'readwrite');
      storeNames.forEach((name) => tx.objectStore(name).clear());
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transacción abortada'));
    });
  }

  async function getMeta(key) {
    const row = await get('meta', key);
    return row ? row.value : undefined;
  }

  async function setMeta(key, value) {
    return put('meta', { key, value });
  }

  /** Devuelve un Map product_id -> stock (suma de movimientos). */
  async function stockByProduct() {
    const movements = await getAll('movements');
    const stock = new Map();
    movements.forEach((m) => {
      stock.set(m.product_id, (stock.get(m.product_id) || 0) + Number(m.cantidad || 0));
    });
    return stock;
  }

  // Costos en Bs; precios anotados en USD (se cobran a la tasa del día).
  const DEMO_PRODUCTS = [
    { sku: 'ARROZ-1K', barcode: '7591001000011', nombre: 'Arroz blanco 1 kg', categoria: 'Granos', unidad: 'unidad', costo: 780, precio: 1.30, stock_minimo: 10, stock: 40 },
    { sku: 'HARINA-PA', barcode: '7591001000028', nombre: 'Harina de maíz 1 kg', categoria: 'Granos', unidad: 'unidad', costo: 640, precio: 1.10, stock_minimo: 12, stock: 50 },
    { sku: 'ACEITE-1L', barcode: '7591001000035', nombre: 'Aceite vegetal 1 L', categoria: 'Aceites', unidad: 'unidad', costo: 1780, precio: 2.60, stock_minimo: 6, stock: 24 },
    { sku: 'AZUCAR-1K', barcode: '7591001000042', nombre: 'Azúcar refinada 1 kg', categoria: 'Granos', unidad: 'unidad', costo: 690, precio: 1.15, stock_minimo: 8, stock: 30 },
    { sku: 'CAFE-250', barcode: '7591001000059', nombre: 'Café molido 250 g', categoria: 'Bebidas', unidad: 'unidad', costo: 1290, precio: 2.10, stock_minimo: 5, stock: 18 },
    { sku: 'LECHE-1L', barcode: '7591001000066', nombre: 'Leche en polvo 1 L', categoria: 'Lácteos', unidad: 'unidad', costo: 1880, precio: 2.95, stock_minimo: 4, stock: 16 },
    { sku: 'PAN-001', barcode: '7591001000073', nombre: 'Pan canilla', categoria: 'Panadería', unidad: 'unidad', costo: 230, precio: 0.50, stock_minimo: 15, stock: 60 },
    { sku: 'QUESO-KG', barcode: '7591001000080', nombre: 'Queso blanco al detal', categoria: 'Lácteos', unidad: 'kg', por_peso: true, costo: 2880, precio: 4.50, stock_minimo: 2, stock: 8 },
    { sku: 'JAMON-KG', barcode: '7591001000097', nombre: 'Jamón de pierna', categoria: 'Charcutería', unidad: 'kg', por_peso: true, costo: 3480, precio: 5.20, stock_minimo: 1, stock: 5 },
    { sku: 'MORTADELA-KG', barcode: '7591001000110', nombre: 'Mortadela al detal', categoria: 'Charcutería', unidad: 'kg', por_peso: true, costo: 2100, precio: 3.20, stock_minimo: 1, stock: 4 },
    { sku: 'REFRESCO', barcode: '7591001000103', nombre: 'Refresco 2 L', categoria: 'Bebidas', unidad: 'unidad', costo: 1000, precio: 1.75, stock_minimo: 6, stock: 20, iva: 'general' }
  ];

  const DEMO_CUSTOMERS = [
    { nombre: 'María', apellido: 'Pérez', cedula: 'V-12345678', telefono: '0414-0000001', direccion: 'Av. Principal, casa 12', limite_credito: 3000 },
    { nombre: 'José', apellido: 'Rodríguez', cedula: 'V-23456789', telefono: '0424-0000002', direccion: 'Calle 4, casa 8', limite_credito: 1500 }
  ];

  /** Carga catálogo y clientes demo si la base está vacía. */
  async function seedIfEmpty() {
    let seeded = false;

    if (await count('products') === 0) {
      await transaction(['products', 'movements'], 'readwrite', (tx) => {
        const products = tx.objectStore('products');
        const movements = tx.objectStore('movements');
        DEMO_PRODUCTS.forEach((p) => {
          const id = uid();
          products.put({
            id,
            sku: p.sku,
            barcode: p.barcode,
            nombre: p.nombre,
            categoria: p.categoria,
            unidad: p.unidad,
            por_peso: p.por_peso === true,
            costo: p.costo,
            inversion_inicial: p.costo * p.stock,
            stock_inicial: p.stock,
            precio: p.precio,
            precio_moneda: 'USD',
            iva: p.iva === 'general' ? 'general' : 'exento',
            stock_minimo: p.stock_minimo,
            activo: true,
            created_at: Date.now(),
            updated_at: Date.now()
          });
          movements.put({
            id: uid(),
            product_id: id,
            tipo: 'entrada',
            cantidad: p.stock,
            motivo: 'Carga inicial (demo)',
            ref_type: 'seed',
            ref_id: null,
            usuario_id: 'seed',
            ts: Date.now(),
            synced: true
          });
        });
      });
      seeded = true;
    }

    if (await count('customers') === 0) {
      await transaction(['customers'], 'readwrite', (tx) => {
        const customers = tx.objectStore('customers');
        DEMO_CUSTOMERS.forEach((c) => {
          customers.put({
            id: uid(),
            nombre: c.nombre,
            apellido: c.apellido,
            cedula: c.cedula,
            telefono: c.telefono,
            direccion: c.direccion,
            limite_credito: c.limite_credito,
            activo: true,
            created_at: Date.now(),
            updated_at: Date.now()
          });
        });
      });
      seeded = true;
    }

    if (await getMeta('rate_usd') === undefined) {
      await setMeta('rate_usd', 36.5);
      seeded = true;
    }
    return seeded;
  }

  global.DB = {
    uid,
    open,
    transaction,
    put,
    get,
    getAll,
    getAllByIndex,
    count,
    del,
    clearStores,
    getMeta,
    setMeta,
    stockByProduct,
    seedIfEmpty
  };
})(window);
