/* ============================================================
 * sync.js · Cola outbox y sincronización
 * - Supabase opcional (RPC por entidad)
 * - Modo LAN: la PC hace de servidor y el móvil se empareja por QR
 * Sin servidor, la app sigue trabajando solo con IndexedDB.
 * ============================================================ */
(function (global) {
  'use strict';

  const RPC_BY_ENTITY = {
    sale: 'sync_sale',
    customer: 'sync_customer',
    receivable: 'sync_receivable',
    abono: 'sync_abono',
    movement: 'sync_movement',
    product: 'sync_product'
  };

  // El esquema de Supabase todavía no incluye facturas ni metadatos fiscales.
  // Se sincronizan por LAN; en la nube se omiten para no bloquear la cola.
  const CLOUD_SKIP = new Set(['meta', 'invoice', 'fiscal_note']);

  const BUSINESS_STORES = [
    'products', 'movements', 'sales', 'sale_items', 'payments',
    'customers', 'receivables', 'abonos', 'cash_sessions',
    'invoices', 'fiscal_notes'
  ];
  const SYNC_STORES = BUSINESS_STORES.concat(['meta']);
  const MUTABLE_STORES = new Set(['products', 'customers', 'receivables', 'meta']);

  const META_URL = 'lan_url';
  const META_TOKEN = 'lan_token';
  const META_SEQ = 'lan_seq';
  const META_CLIENT = 'lan_client';

  const DEMO_SKUS = new Set([
    'ARROZ-1K', 'HARINA-PA', 'ACEITE-1L', 'AZUCAR-1K', 'CAFE-250',
    'LECHE-1L', 'PAN-001', 'QUESO-KG', 'JAMON-KG', 'MORTADELA-KG', 'REFRESCO'
  ]);

  const LOCAL_META_PREFIXES = [
    'lan_', 'fiscal_counter_', 'fiscal_serie', 'fiscal_hash_',
    'fiscal_note_counter_', 'fiscal_note_hash_'
  ];

  function isLocalMeta(key) {
    if (global.Fiscal && Fiscal.isLocalMeta) return Fiscal.isLocalMeta(key);
    return LOCAL_META_PREFIXES.some((prefix) => String(key || '').startsWith(prefix));
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isLocalHost(host) {
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  }

  /** Convierte una operación del outbox en filas concretas para el servidor. */
  function flattenOutbox(item) {
    const payload = item.payload || {};
    const rows = [];
    const add = (store, row) => {
      if (row && row.id) rows.push({ store, id: row.id, data: row });
    };

    switch (item.entity) {
      case 'sale':
        add('sales', payload.sale);
        (payload.items || []).forEach((row) => add('sale_items', row));
        (payload.payments || []).forEach((row) => add('payments', row));
        (payload.movements || []).forEach((row) => add('movements', row));
        break;
      case 'receivable':
        add('receivables', payload.receivable);
        break;
      case 'abono':
        add('abonos', payload.abono);
        add('receivables', payload.receivable);
        break;
      case 'movement':
        // El stock se deriva del movimiento; no reenviamos una copia vieja del producto.
        add('movements', payload.movement);
        break;
      case 'product':
        add('products', payload.product);
        break;
      case 'customer':
        add('customers', payload.customer);
        break;
      case 'invoice':
        add('invoices', payload.invoice);
        break;
      case 'fiscal_note':
        add('fiscal_notes', payload.note);
        break;
      case 'meta':
        if (payload.meta && payload.meta.key) {
          rows.push({ store: 'meta', id: payload.meta.key, data: payload.meta });
        }
        break;
      default:
        break;
    }
    return rows;
  }

  const Sync = {
    url: null,
    key: null,
    lanUrl: null,
    lanToken: null,
    lanSeq: 0,
    clientId: null,
    connected: false,
    connecting: false,
    flushing: false,
    polling: false,
    timer: null,
    onApplied: null,
    onReset: null,
    onStatus: null,

    init(options) {
      const opts = options || {};
      this.url = opts.url || null;
      this.key = opts.key || null;

      global.addEventListener('online', () => {
        this.update();
        if (!this.lanUrl) this.flush();
      });
      global.addEventListener('offline', () => this.update());
      this.timer = global.setInterval(() => this.flush(), 15000);

      this.update();
    },

    async ensureClientId() {
      if (this.clientId) return this.clientId;
      this.clientId = (await DB.getMeta(META_CLIENT)) || DB.uid();
      await DB.setMeta(META_CLIENT, this.clientId);
      return this.clientId;
    },

    async pendingCount() {
      const outbox = await DB.getAll('outbox');
      return outbox.filter((item) => !item.synced).length;
    },

    async update() {
      const el = document.getElementById('sync-status');
      if (!el) return;
      const pending = await this.pendingCount();

      if (this.lanUrl) {
        if (this.connected) {
          el.textContent = pending
            ? `LAN · ${pending} por enviar`
            : 'LAN · conectado';
        } else {
          el.textContent = pending
            ? `LAN · reconectando · ${pending} pendiente(s)`
            : 'LAN · reconectando';
        }
      } else if (this.url) {
        if (!navigator.onLine) {
          el.textContent = pending
            ? `Sin conexión · ${pending} pendiente(s)`
            : 'Sin conexión · trabajando local';
        } else if (pending) {
          el.textContent = `En línea · ${pending} por sincronizar`;
        } else {
          el.textContent = 'En línea · todo sincronizado';
        }
      } else {
        el.textContent = pending
          ? `Local · ${pending} por sincronizar`
          : 'Local · solo este equipo';
      }

      if (this.onStatus) {
        this.onStatus({
          connected: this.connected,
          pending,
          lan: Boolean(this.lanUrl),
          url: this.lanUrl
        });
      }
    },

    // ---------- Emparejamiento LAN ----------
    async autoConnect() {
      const params = new URLSearchParams(global.location.search || '');
      const token = params.get('lan');
      const baseParam = params.get('lan_url');
      const fresh = params.get('fresh') === '1';

      if (token) {
        const base = baseParam || global.location.origin;
        try {
          await this.connectLan(base, token, { fresh, silent: true });
          this.cleanUrl();
        } catch (error) {
          this.connected = false;
          this.startPolling();
          await this.update();
          if (global.console) console.warn('LAN:', error);
        }
        return;
      }

      const savedUrl = await DB.getMeta(META_URL);
      const savedToken = await DB.getMeta(META_TOKEN);
      if (savedUrl && savedToken) {
        try {
          await this.connectLan(savedUrl, savedToken, { silent: true });
        } catch (error) {
          this.connected = false;
          this.startPolling();
          await this.update();
          if (global.console) console.warn('LAN:', error);
        }
        return;
      }

      // Si la app la sirve el servidor LAN, la PC se conecta sola.
      if (isLocalHost(global.location.hostname)) {
        try {
          const health = await fetch('/api/health', {
            headers: { Accept: 'application/json' }
          });
          if (!health.ok) return;
          const info = await health.json();
          if (!info || !info.ok) return;
          const session = await fetch('/api/session', {
            headers: { Accept: 'application/json' }
          });
          if (!session.ok) return;
          const data = await session.json();
          if (data && data.token) {
            await this.connectLan(global.location.origin, data.token, { host: true, silent: true });
          }
        } catch (error) {
          // Es normal si se abre con serve.py o sin el servidor LAN.
        }
      }
    },

    cleanUrl() {
      try {
        const url = new URL(global.location.href);
        ['lan', 'lan_url', 'fresh'].forEach((key) => url.searchParams.delete(key));
        const clean = url.pathname + (url.search || '') + url.hash;
        global.history.replaceState(null, '', clean);
      } catch (error) {
        // file:// o navegadores sin history: no es crítico.
      }
    },

    async connectLan(baseUrl, token, options) {
      const opts = options || {};
      if (this.connecting) return;
      this.connecting = true;
      try {
        const base = String(baseUrl || '').replace(/\/+$/, '');
        if (!base || !token) throw new Error('Faltan datos de conexión');

        this.lanUrl = base;
        this.lanToken = token;
        this.lanSeq = Number(await DB.getMeta(META_SEQ)) || 0;
        await DB.setMeta(META_URL, base);
        await DB.setMeta(META_TOKEN, token);
        await this.ensureClientId();

        // En el móvil, la serie por defecto es B para no repetir la A de la PC.
        if (!opts.host && global.Fiscal) {
          const savedSerie = await DB.getMeta('fiscal_serie');
          if (!savedSerie) await Fiscal.setSerie('B');
        }

        const health = await this.api('/api/health', { token: false });
        if (!health || !health.ok) throw new Error('Servidor no disponible');

        if (health.empty) {
          if (!opts.host && !isLocalHost(global.location.hostname)) {
            throw new Error('La PC todavía no ha subido sus datos');
          }
          await this.seed();
        } else {
          // Si este equipo solo tiene los datos demo, se reemplazan por la
          // copia de la PC. Si tiene datos reales, primero sube lo pendiente.
          const demo = await this.isDemoOnly();
          if (demo) {
            await this.clearBusiness();
            if (this.onReset) await this.onReset();
          }
          await this.pushPending();
          const snap = await this.api('/api/snapshot');
          await this.applyEntities(snap.entities || []);
          await this.rebuildFiscalHeads();
          this.lanSeq = Number(snap.version) || 0;
          await DB.setMeta(META_SEQ, this.lanSeq);
          if (this.onApplied) await this.onApplied();
        }

        this.connected = true;
        this.connecting = false;
        await this.update();
        this.startPolling();
      } catch (error) {
        this.connected = false;
        this.connecting = false;
        await this.update();
        throw error;
      }
    },

    async disconnectLan() {
      this.polling = false;
      this.connected = false;
      this.lanUrl = null;
      this.lanToken = null;
      await DB.del('meta', META_URL);
      await DB.del('meta', META_TOKEN);
      await DB.del('meta', META_SEQ);
      await this.update();
    },

    retry() {
      this.connected = false;
      this.startPolling();
      this.update();
    },

    startPolling() {
      if (this.polling) return;
      this.polling = true;
      this.pollLoop();
    },

    async pollLoop() {
      while (this.polling && this.lanUrl) {
        try {
          if (!this.connected) {
            // Verifica el token y que la PC ya tenga datos antes de marcar conectado.
            const health = await this.api('/api/health', { token: false });
            if (!health || !health.ok) throw new Error('Servidor no disponible');
            if (health.empty) {
              if (isLocalHost(global.location.hostname)) {
                // La PC es la fuente de verdad: vuelve a cargar sus datos.
                await this.seed();
              } else {
                // El móvil espera a que la PC abra la app y suba sus datos.
                await sleep(2200);
                continue;
              }
            }
            const probe = await this.api('/api/changes?since=' + encodeURIComponent(this.lanSeq));
            this.connected = true;
            await this.update();
            await this.handleChanges(probe);
            continue;
          }

          await this.flush();
          const pending = await this.pendingCount();
          if (pending > 0) {
            await sleep(1200);
            continue;
          }

          const data = await this.api('/api/changes?since=' + encodeURIComponent(this.lanSeq));
          await this.handleChanges(data);
        } catch (error) {
          this.connected = false;
          await this.update();
          await sleep(2200);
        }
      }
      this.polling = false;
    },

    async handleChanges(data) {
      if (!data) return;
      if (data.reset) {
        const snap = await this.api('/api/snapshot');
        await this.applyEntities(snap.entities || []);
        this.lanSeq = Number(snap.version) || 0;
        await DB.setMeta(META_SEQ, this.lanSeq);
        if (this.onApplied) await this.onApplied();
        return;
      }

      if (Array.isArray(data.changes) && data.changes.length) {
        await this.applyEntities(data.changes);
        this.lanSeq = Number(data.version) || this.lanSeq;
        await DB.setMeta(META_SEQ, this.lanSeq);
        if (this.onApplied) await this.onApplied();
      } else if (Number(data.version) >= this.lanSeq) {
        this.lanSeq = Number(data.version) || this.lanSeq;
        await DB.setMeta(META_SEQ, this.lanSeq);
      }
    },

    async api(path, options) {
      const opts = options || {};
      const headers = { Accept: 'application/json', ...(opts.headers || {}) };
      if (opts.token !== false) headers['X-Sync-Token'] = this.lanToken || '';
      if (opts.body) headers['Content-Type'] = 'application/json';

      const response = await fetch(this.lanUrl + path, {
        method: opts.method || 'GET',
        headers,
        body: opts.body
      });
      if (!response.ok) {
        let detail = '';
        try {
          const data = await response.json();
          detail = data && data.error ? data.error : '';
        } catch (error) {
          // sin JSON de error
        }
        throw new Error(detail || `HTTP ${response.status}`);
      }
      return response.json();
    },

    async seed() {
      const before = await DB.getAll('outbox');
      const pendingIds = new Set(before.filter((item) => !item.synced).map((item) => item.id));
      const entities = [];

      for (const store of BUSINESS_STORES) {
        const rows = await DB.getAll(store);
        rows.forEach((row) => {
          if (row && row.id) entities.push({ store, id: row.id, data: row });
        });
      }

      const metas = await DB.getAll('meta');
      metas.forEach((row) => {
        if (!row || !row.key || isLocalMeta(row.key)) return;
        entities.push({ store: 'meta', id: row.key, data: row });
      });

      const result = await this.api('/api/seed', {
        method: 'POST',
        body: JSON.stringify({ entities })
      });
      this.lanSeq = Number(result.version) || 0;
      await DB.setMeta(META_SEQ, this.lanSeq);

      // Solo marcamos lo que ya estaba pendiente al iniciar la carga.
      for (const item of before) {
        if (item.synced || !pendingIds.has(item.id)) continue;
        item.synced = true;
        item.attempts = (item.attempts || 0) + 1;
        item.synced_at = Date.now();
        await DB.put('outbox', item);
      }
      await this.update();
    },

    async pushPending() {
      const outbox = await DB.getAll('outbox');
      const pending = outbox
        .filter((item) => !item.synced)
        .sort((a, b) => a.created_at - b.created_at);
      if (!pending.length) return 0;

      const entities = [];
      pending.forEach((item) => entities.push(...flattenOutbox(item)));
      if (!entities.length) {
        // Una operación sin filas reconocibles no debe bloquear la cola.
        for (const item of pending) {
          item.synced = true;
          item.last_error = 'Entidad sin datos para sincronizar';
          item.synced_at = Date.now();
          await DB.put('outbox', item);
        }
        return pending.length;
      }

      await this.api('/api/push', {
        method: 'POST',
        body: JSON.stringify({
          client_id: await this.ensureClientId(),
          entities
        })
      });

      for (const item of pending) {
        item.synced = true;
        item.attempts = (item.attempts || 0) + 1;
        item.synced_at = Date.now();
        await DB.put('outbox', item);
      }
      return pending.length;
    },

    async applyEntities(entities) {
      if (!Array.isArray(entities) || !entities.length) return 0;
      const valid = entities.filter((item) => (
        item &&
        SYNC_STORES.includes(item.store) &&
        typeof item.id === 'string' &&
        item.data &&
        typeof item.data === 'object'
      ));
      if (!valid.length) return 0;

      const byStore = new Map();
      valid.forEach((item) => {
        if (item.store === 'meta' && isLocalMeta(item.id)) return;
        const rows = byStore.get(item.store) || [];
        rows.push(item.data);
        byStore.set(item.store, rows);
      });
      const stores = Array.from(byStore.keys());
      if (!stores.length) return 0;

      // No pisar un cambio local más nuevo con una copia vieja del servidor.
      const current = new Map();
      for (const store of stores) {
        if (!MUTABLE_STORES.has(store)) continue;
        const rows = await DB.getAll(store);
        current.set(store, new Map(
          rows
            .filter((row) => row && (row.id || row.key))
            .map((row) => [row.id || row.key, row])
        ));
      }

      await DB.transaction(stores, 'readwrite', (tx) => {
        byStore.forEach((rows, store) => {
          const objectStore = tx.objectStore(store);
          const previous = current.get(store);
          rows.forEach((row) => {
            if (!row) return;
            const key = row.id || row.key;
            if (previous && key) {
              const oldRow = previous.get(key);
              const oldTs = oldRow ? Number(oldRow.updated_at) : NaN;
              const newTs = Number(row.updated_at);
              if (Number.isFinite(oldTs) && Number.isFinite(newTs) && newTs < oldTs) return;
            }
            if (store === 'meta') {
              if (row.key) objectStore.put(row);
            } else if (row.id) {
              objectStore.put(row);
            }
          });
        });
      });
      return valid.length;
    },

    async isDemoOnly() {
      const [products, sales, movements, customers, receivables, abonos, invoices, notes] = await Promise.all([
        DB.getAll('products'),
        DB.getAll('sales'),
        DB.getAll('movements'),
        DB.getAll('customers'),
        DB.getAll('receivables'),
        DB.getAll('abonos'),
        DB.getAll('invoices'),
        DB.getAll('fiscal_notes')
      ]);
      if (sales.length || receivables.length || abonos.length || invoices.length || notes.length) return false;
      if (!products.length) return true;

      // Catálogo demo sin editar: mismos SKU y sin cambios posteriores a la carga.
      const untouched = products.every((product) => {
        if (!DEMO_SKUS.has(String(product.sku || ''))) return false;
        const created = Number(product.created_at) || 0;
        const updated = Number(product.updated_at) || created;
        return updated - created < 1000;
      });
      if (!untouched) return false;

      if (movements.some((movement) => movement.ref_type !== 'seed')) return false;

      const editedCustomer = customers.some((customer) => {
        const created = Number(customer.created_at) || 0;
        const updated = Number(customer.updated_at) || created;
        return updated - created >= 1000;
      });
      return !editedCustomer;
    },

    async clearBusiness() {
      await DB.clearStores(BUSINESS_STORES.concat(['outbox']));
      // Al borrar las facturas también se reinicia la numeración local: si no,
      // la cadena quedaría apuntando a facturas que ya no existen.
      const metas = await DB.getAll('meta');
      for (const row of metas) {
        if (!row || !row.key) continue;
        if (row.key.startsWith('fiscal_counter_') || row.key.startsWith('fiscal_hash_') ||
            row.key.startsWith('fiscal_note_counter_') || row.key.startsWith('fiscal_note_hash_')) {
          await DB.del('meta', row.key);
        }
      }
    },

    /** Reconstruye contador y cabeza de hash de la serie propia tras un reset. */
    async rebuildFiscalHeads() {
      if (!global.Fiscal) return;
      const serie = await Fiscal.getSerie();
      const [invoices, notes] = await Promise.all([
        DB.getAll('invoices'),
        DB.getAll('fiscal_notes')
      ]);
      const own = invoices
        .filter((row) => row && row.serie === serie)
        .sort((a, b) => Number(a.numero) - Number(b.numero));
      if (own.length) {
        const last = own[own.length - 1];
        await DB.setMeta('fiscal_counter_' + serie, Number(last.numero) || 0);
        await DB.setMeta('fiscal_hash_' + serie, last.hash || '');
      }
      for (const kind of ['credito', 'debito']) {
        const rows = notes
          .filter((row) => row && row.serie === serie && row.tipo === kind)
          .sort((a, b) => Number(a.numero) - Number(b.numero));
        if (!rows.length) continue;
        const last = rows[rows.length - 1];
        await DB.setMeta('fiscal_note_counter_' + kind + '_' + serie, Number(last.numero) || 0);
        await DB.setMeta('fiscal_note_hash_' + kind + '_' + serie, last.hash || '');
      }
    },

    async resetLocalFromServer() {
      if (!this.lanUrl || !this.lanToken) throw new Error('Sin conexión LAN');
      await this.clearBusiness();
      if (this.onReset) await this.onReset();
      const snap = await this.api('/api/snapshot');
      await this.applyEntities(snap.entities || []);
      await this.rebuildFiscalHeads();
      this.lanSeq = Number(snap.version) || 0;
      await DB.setMeta(META_SEQ, this.lanSeq);
      this.connected = true;
      if (this.onApplied) await this.onApplied();
      await this.update();
    },

    /** URL del RPC según la entidad. `url` puede ser la base del proyecto o un endpoint RPC fijo. */
    endpointFor(entity) {
      if (!this.url) return null;
      if (/\/rest\/v1\/rpc\/[^/]+$/.test(this.url)) return this.url;
      const rpc = RPC_BY_ENTITY[entity] || entity;
      return this.url.replace(/\/+$/, '') + '/rest/v1/rpc/' + rpc;
    },

    /** Envía las operaciones pendientes en orden. Idempotente por diseño. */
    async flush() {
      if (this.flushing) return;
      if (this.lanUrl) {
        if (!this.connected) return this.update();
        const outbox = await DB.getAll('outbox');
        if (!outbox.some((item) => !item.synced)) return this.update();
        this.flushing = true;
        try {
          await this.pushPending();
        } catch (error) {
          const pending = (await DB.getAll('outbox')).filter((item) => !item.synced);
          for (const item of pending) {
            item.attempts = (item.attempts || 0) + 1;
            item.last_error = String(error && error.message ? error.message : error);
            await DB.put('outbox', item);
          }
        } finally {
          this.flushing = false;
          await this.update();
        }
        return;
      }

      if (this.url && !navigator.onLine) return this.update();

      const outbox = await DB.getAll('outbox');
      const pending = outbox
        .filter((item) => !item.synced)
        .sort((a, b) => a.created_at - b.created_at);
      if (!pending.length) return this.update();

      this.flushing = true;
      try {
        for (const item of pending) {
          try {
            if (this.url && !CLOUD_SKIP.has(item.entity)) {
              const endpoint = this.endpointFor(item.entity);
              const response = await fetch(endpoint, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  ...(this.key ? { apikey: this.key, Authorization: `Bearer ${this.key}` } : {})
                },
                // RPC(payload jsonb): PostgREST acepta el jsonb directo
                // cuando la función tiene un único parámetro jsonb.
                body: JSON.stringify(item.payload)
              });
              if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
              }
            } else {
              // Modo local: se marca como sincronizado tras una pequeña espera.
              await new Promise((resolve) => setTimeout(resolve, 60));
            }

            item.synced = true;
            item.attempts = (item.attempts || 0) + 1;
            item.synced_at = Date.now();
            await DB.put('outbox', item);
          } catch (error) {
            item.attempts = (item.attempts || 0) + 1;
            item.last_error = String(error && error.message ? error.message : error);
            await DB.put('outbox', item);
            break; // reintenta el resto en el próximo ciclo
          }
        }
      } finally {
        this.flushing = false;
        await this.update();
      }
    }
  };

  global.Sync = Sync;
})(window);
