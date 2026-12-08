/* ============================================================
 * fiscal.js · Facturación y notas de crédito/débito
 * - Numeración consecutiva por serie y por equipo
 * - IVA discriminado (general / exento) con precio IVA incluido
 * - Registros inmutables con cadena de hash para verificar integridad
 * - Factura imprimible con los datos exigidos por el SENIAT
 * ============================================================ */
(function (global) {
  'use strict';

  const META_ISSUER = 'fiscal_issuer';
  const META_SERIE = 'fiscal_serie';
  const COUNTER = 'fiscal_counter_';
  const NOTE_COUNTER = 'fiscal_note_counter_';
  const HASH = 'fiscal_hash_';
  const NOTE_HASH = 'fiscal_note_hash_';
  const DEFAULT_IVA = 16;

  const LOCAL_META_PREFIXES = [
    'lan_', 'fiscal_counter_', 'fiscal_serie', 'fiscal_hash_',
    'fiscal_note_counter_', 'fiscal_note_hash_'
  ];

  const METHOD_LABELS = {
    pago_movil: 'Pago Móvil',
    divisa: 'Divisa',
    usdt: 'USDT',
    tarjeta: 'Tarjeta',
    bolivares_eft: 'Bolívares EFT'
  };

  function round2(value) {
    return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
  }

  function money(value) {
    return Number(value || 0).toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  function rateText(value) {
    return Number(value || 0).toLocaleString('es-VE', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4
    });
  }

  function dateTime(ts) {
    try {
      return new Date(ts).toLocaleString('es-VE', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
    } catch (error) {
      return new Date(ts).toISOString();
    }
  }

  function sanitizeSerie(value) {
    const serie = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
    return serie || 'A';
  }

  function formatNumber(serie, numero, prefix) {
    const digits = String(Math.max(0, Math.trunc(Number(numero) || 0))).padStart(8, '0');
    return `${prefix ? prefix + '-' : ''}${sanitizeSerie(serie)}-${digits}`;
  }

  // ---------- Integridad ----------
  // FNV-1a de 64 bits. No sustituye una firma digital, pero hace evidente
  // cualquier cambio manual en una factura ya emitida.
  function hashString(text) {
    let hash = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= BigInt(text.charCodeAt(i));
      hash = (hash * prime) & mask;
    }
    return hash.toString(16).padStart(16, '0');
  }

  function canonical(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }

  function chainHash(previous, payload) {
    return hashString(String(previous || '') + '|' + canonical(payload));
  }

  function invoicePayload(invoice) {
    return {
      id: invoice.id,
      serie: invoice.serie,
      numero: invoice.numero,
      numero_completo: invoice.numero_completo,
      sale_id: invoice.sale_id,
      fecha: invoice.fecha,
      emitida_at: invoice.emitida_at,
      emisor: invoice.emisor,
      cliente: invoice.cliente,
      items: invoice.items,
      base: invoice.base,
      iva: invoice.iva,
      exento: invoice.exento,
      total: invoice.total,
      iva_rate: invoice.iva_rate,
      tasa_usd: invoice.tasa_usd,
      total_usd: invoice.total_usd,
      pagos: invoice.pagos,
      condicion: invoice.condicion,
      origen: invoice.origen,
      talonario: invoice.talonario,
      prev_hash: invoice.prev_hash
    };
  }

  function notePayload(note) {
    return {
      id: note.id,
      tipo: note.tipo,
      serie: note.serie,
      numero: note.numero,
      numero_completo: note.numero_completo,
      invoice_id: note.invoice_id,
      invoice_numero: note.invoice_numero,
      cliente: note.cliente,
      motivo: note.motivo,
      monto: note.monto,
      base: note.base,
      iva: note.iva,
      exento: note.exento,
      tasa_usd: note.tasa_usd,
      monto_usd: note.monto_usd,
      fecha: note.fecha,
      prev_hash: note.prev_hash
    };
  }

  // ---------- Impuestos ----------
  /** El precio de venta incluye IVA: separa base e impuesto sin cambiar el total. */
  function lineTax(product, subtotal, rate) {
    const total = round2(subtotal);
    const ivaRate = Number(rate);
    const effective = Number.isFinite(ivaRate) && ivaRate >= 0 ? ivaRate : DEFAULT_IVA;
    if (product && product.iva === 'exento') {
      return { tipo: 'exento', base: 0, iva: 0, exento: total, iva_rate: 0 };
    }
    const base = round2(total / (1 + effective / 100));
    const iva = round2(total - base);
    return { tipo: 'general', base, iva, exento: 0, iva_rate: effective };
  }

  // ---------- Configuración ----------
  async function getIssuer() {
    const issuer = await DB.getMeta(META_ISSUER);
    return issuer && typeof issuer === 'object' ? issuer : null;
  }

  async function saveIssuer(data) {
    const now = Date.now();
    const rate = Number(data.iva_rate);
    const logo = typeof data.logo === 'string' && /^data:image\//.test(data.logo) ? data.logo : '';
    const issuer = {
      razon_social: String(data.razon_social || '').trim(),
      rif: String(data.rif || '').trim().toUpperCase(),
      direccion: String(data.direccion || '').trim(),
      telefono: String(data.telefono || '').trim(),
      iva_rate: Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : DEFAULT_IVA,
      plan_contingencia: String(data.plan_contingencia || '').trim(),
      logo,
      updated_at: now
    };
    if (!issuer.razon_social) throw new Error('Falta la razón social');
    if (!issuer.rif) throw new Error('Falta el RIF');
    if (!issuer.direccion) throw new Error('Falta la dirección fiscal');

    const row = { key: META_ISSUER, value: issuer, updated_at: now };
    await DB.transaction(['meta', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('meta').put(row);
      tx.objectStore('outbox').put(outbox('meta', { meta: row }));
    });
    if (global.Sync && Sync.flush) Sync.flush();
    return issuer;
  }

  async function getSerie() {
    return sanitizeSerie(await DB.getMeta(META_SERIE));
  }

  async function setSerie(value) {
    const serie = sanitizeSerie(value);
    await DB.setMeta(META_SERIE, serie);
    return serie;
  }

  function isLocalMeta(key) {
    return LOCAL_META_PREFIXES.some((prefix) => String(key || '').startsWith(prefix));
  }

  // ---------- Numeración ----------
  /**
   * Reserva el número y guarda el documento en una sola transacción.
   * Así el consecutivo y la cadena de hash no dejan huecos si algo falla,
   * y dos pestañas del mismo equipo no pueden repetir el número.
   */
  async function commitDocument({ store, entity, counter, hashMeta, payload, build }) {
    return DB.transaction([store, 'outbox', 'meta'], 'readwrite', (tx) => new Promise((resolve, reject) => {
      const meta = tx.objectStore('meta');
      const counterReq = meta.get(counter);
      const hashReq = meta.get(hashMeta);
      let counterRow;
      let hashRow;
      let counterReady = false;
      let hashReady = false;
      let settled = false;

      const fail = (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      const done = () => {
        if (settled || !counterReady || !hashReady) return;
        try {
          const current = counterRow ? Number(counterRow.value) : 0;
          const numero = (Number.isFinite(current) ? current : 0) + 1;
          const prevHash = String((hashRow && hashRow.value) || '');
          const doc = build(numero, prevHash);
          doc.hash = chainHash(prevHash, payload(doc));
          tx.objectStore(store).put(doc);
          tx.objectStore('outbox').put(outbox(entity, store === 'invoices' ? { invoice: doc } : { note: doc }));
          meta.put({ key: counter, value: numero, updated_at: Date.now() });
          meta.put({ key: hashMeta, value: doc.hash, updated_at: Date.now() });
          settled = true;
          resolve(doc);
        } catch (error) {
          fail(error);
        }
      };

      counterReq.onsuccess = () => { counterRow = counterReq.result; counterReady = true; done(); };
      hashReq.onsuccess = () => { hashRow = hashReq.result; hashReady = true; done(); };
      counterReq.onerror = () => fail(counterReq.error);
      hashReq.onerror = () => fail(hashReq.error);
    }));
  }

  function counterKey(serie) {
    return COUNTER + sanitizeSerie(serie);
  }

  function noteCounterKey(tipo, serie) {
    return NOTE_COUNTER + (tipo === 'debito' ? 'debito_' : 'credito_') + sanitizeSerie(serie);
  }

  async function nextNumberPreview(serie) {
    const current = Number(await DB.getMeta(counterKey(serie))) || 0;
    return formatNumber(serie, current + 1);
  }

  async function noteNumberPreview(tipo, serie) {
    const current = Number(await DB.getMeta(noteCounterKey(tipo, serie))) || 0;
    return formatNumber(serie, current + 1, tipo === 'debito' ? 'ND' : 'NC');
  }

  function outbox(entity, payload) {
    return {
      id: DB.uid(),
      entity,
      op: 'upsert',
      payload,
      created_at: Date.now(),
      attempts: 0,
      synced: false
    };
  }

  // ---------- Emisión ----------
  async function issueSale({ sale, items, customer, payments, issuer, serie, issuedAt }) {
    const existing = (await DB.getAll('invoices')).find((row) => row.sale_id === sale.id);
    if (existing) return existing;

    const config = issuer || await getIssuer();
    if (!config || !config.razon_social || !config.rif) {
      throw new Error('Completa los datos fiscales del negocio');
    }

    const encabezado = sanitizeSerie(serie || await getSerie());
    const ivaRate = Number(config.iva_rate);
    const lines = (items || []).map((item) => {
      const subtotal = round2(item.subtotal);
      let base = Number(item.base);
      let iva = Number(item.iva);
      let exento = Number(item.exento);
      let tipo = item.iva_tipo === 'exento' ? 'exento' : 'general';
      if (!Number.isFinite(base) || !Number.isFinite(iva) || !Number.isFinite(exento)) {
        const tax = lineTax({ iva: tipo }, subtotal, Number(item.iva_rate) || ivaRate);
        base = tax.base;
        iva = tax.iva;
        exento = tax.exento;
        tipo = tax.tipo;
      }
      return {
        descripcion: item.descripcion || 'Producto',
        cantidad: Number(item.cantidad) || 0,
        unidad: item.unidad || 'unidad',
        precio_unitario: round2(item.precio_unitario),
        subtotal,
        iva_tipo: tipo,
        base: round2(base),
        iva: round2(iva),
        exento: round2(exento)
      };
    });

    const total = round2(lines.reduce((sum, line) => sum + line.subtotal, 0));
    const exento = round2(lines.reduce((sum, line) => sum + line.exento, 0));
    const base = round2(lines.reduce((sum, line) => sum + line.base, 0));
    const iva = round2(total - base - exento);
    const rate = Number(sale.tasa_usd) || 0;

    const invoice = await commitDocument({
      store: 'invoices',
      entity: 'invoice',
      counter: counterKey(encabezado),
      hashMeta: HASH + encabezado,
      payload: invoicePayload,
      build: (numero, prevHash) => ({
        id: DB.uid(),
        serie: encabezado,
        numero,
        numero_completo: formatNumber(encabezado, numero),
        sale_id: sale.id,
        fecha: Number(sale.fecha) || Date.now(),
        emitida_at: Number(issuedAt) || Date.now(),
        emisor: {
          razon_social: config.razon_social,
          rif: config.rif,
          direccion: config.direccion,
          telefono: config.telefono || ''
        },
        cliente: {
          cliente_id: customer ? customer.id : null,
          nombre: customer ? [customer.nombre, customer.apellido].filter(Boolean).join(' ').trim() : 'Consumidor final',
          documento: customer ? String(customer.rif || customer.cedula || '').trim() : '',
          direccion: customer ? String(customer.direccion || '').trim() : ''
        },
        items: lines,
        base,
        iva,
        exento,
        total,
        iva_rate: ivaRate,
        tasa_usd: rate,
        total_usd: rate > 0 ? round2(total / rate) : 0,
        pagos: (payments || []).map((payment) => ({
          metodo: payment.metodo,
          label: METHOD_LABELS[payment.metodo] || payment.metodo,
          monto: round2(payment.monto),
          moneda: payment.moneda || 'VES',
          referencia: payment.referencia || ''
        })),
        condicion: (payments || []).reduce((sum, payment) => (
          sum + (payment.moneda === 'USD' ? Number(payment.monto) * rate : Number(payment.monto))
        ), 0) + 0.01 >= total ? 'Contado' : 'Crédito',
        origen: 'sistema',
        talonario: '',
        prev_hash: prevHash,
        estado: 'emitida',
        synced: false
      })
    });
    if (global.Sync && Sync.flush) Sync.flush();
    return invoice;
  }

  async function issueNote({ tipo, invoice, monto, motivo, usuario, serie, fecha }) {
    if (!invoice) throw new Error('Factura no encontrada');
    const kind = tipo === 'debito' ? 'debito' : 'credito';
    const amount = round2(monto);
    if (!(amount > 0)) throw new Error('Monto inválido');
    const reason = String(motivo || '').trim();
    if (!reason) throw new Error('Indica el motivo de la nota');

    const notes = await DB.getAll('fiscal_notes');
    const related = notes.filter((note) => note.invoice_id === invoice.id);
    const credit = related.filter((note) => note.tipo === 'credito').reduce((sum, note) => sum + Number(note.monto || 0), 0);
    const debit = related.filter((note) => note.tipo === 'debito').reduce((sum, note) => sum + Number(note.monto || 0), 0);
    const available = round2(Number(invoice.total) + debit - credit);
    if (kind === 'credito' && amount > available + 0.005) {
      throw new Error(`El crédito supera el saldo disponible (Bs ${money(available)})`);
    }

    const encabezado = sanitizeSerie(serie || invoice.serie || await getSerie());
    const ratio = Number(invoice.total) > 0 ? amount / Number(invoice.total) : 0;
    const base = round2(Number(invoice.base) * ratio);
    const iva = round2(Number(invoice.iva) * ratio);
    const exento = round2(amount - base - iva);
    const rate = Number(invoice.tasa_usd) || 0;
    const note = await commitDocument({
      store: 'fiscal_notes',
      entity: 'fiscal_note',
      counter: noteCounterKey(kind, encabezado),
      hashMeta: NOTE_HASH + kind + '_' + encabezado,
      payload: notePayload,
      build: (numero, prevHash) => ({
        id: DB.uid(),
        tipo: kind,
        serie: encabezado,
        numero,
        numero_completo: formatNumber(encabezado, numero, kind === 'debito' ? 'ND' : 'NC'),
        invoice_id: invoice.id,
        invoice_numero: invoice.numero_completo,
        cliente: invoice.cliente,
        motivo: reason,
        monto: amount,
        base,
        iva,
        exento,
        tasa_usd: rate,
        monto_usd: rate > 0 ? round2(amount / rate) : 0,
        fecha: Number(fecha) || Date.now(),
        usuario_id: usuario || 'cajero',
        prev_hash: prevHash,
        synced: false
      })
    });
    if (global.Sync && Sync.flush) Sync.flush();
    return note;
  }

  /**
   * Registra la factura que se emitió a mano con el talonario durante una
   * falla. Usa una serie propia (la serie normal + "C") para no chocar con
   * las facturas del sistema, y conserva el número físico del talonario.
   */
  async function issueManualInvoice({ cliente, descripcion, monto, ivaTipo, talonario, tasa, serie, fecha }) {
    const config = await getIssuer();
    if (!config || !config.razon_social || !config.rif) {
      throw new Error('Completa los datos fiscales del negocio');
    }
    const total = round2(monto);
    if (!(total > 0)) throw new Error('Monto inválido');
    const desc = String(descripcion || '').trim();
    if (!desc) throw new Error('Indica qué se facturó');

    const baseSerie = sanitizeSerie(serie || await getSerie());
    const contSerie = sanitizeSerie(baseSerie + 'C');
    const ivaRate = Number(config.iva_rate);
    const tax = lineTax({ iva: ivaTipo === 'general' ? 'general' : 'exento' }, total, ivaRate);
    const rate = Number(tasa) || 0;
    const name = String((cliente && cliente.nombre) || '').trim() || 'Consumidor final';

    const invoice = await commitDocument({
      store: 'invoices',
      entity: 'invoice',
      counter: counterKey(contSerie),
      hashMeta: HASH + contSerie,
      payload: invoicePayload,
      build: (numero, prevHash) => ({
        id: DB.uid(),
        serie: contSerie,
        numero,
        numero_completo: formatNumber(contSerie, numero),
        sale_id: null,
        fecha: Number(fecha) || Date.now(),
        emitida_at: Date.now(),
        emisor: {
          razon_social: config.razon_social,
          rif: config.rif,
          direccion: config.direccion,
          telefono: config.telefono || ''
        },
        cliente: {
          cliente_id: null,
          nombre: name,
          documento: String((cliente && cliente.documento) || '').trim(),
          direccion: String((cliente && cliente.direccion) || '').trim()
        },
        items: [{
          descripcion: desc,
          cantidad: 1,
          unidad: 'servicio',
          precio_unitario: total,
          subtotal: total,
          iva_tipo: tax.tipo,
          base: tax.base,
          iva: tax.iva,
          exento: tax.exento
        }],
        base: tax.base,
        iva: tax.iva,
        exento: tax.exento,
        total,
        iva_rate: tax.iva_rate,
        tasa_usd: rate,
        total_usd: rate > 0 ? round2(total / rate) : 0,
        pagos: [],
        condicion: 'Contado',
        origen: 'contingencia',
        talonario: String(talonario || '').trim(),
        prev_hash: prevHash,
        estado: 'emitida',
        synced: false
      })
    });
    if (global.Sync && Sync.flush) Sync.flush();
    return invoice;
  }

  // ---------- Consultas ----------
  function summarizeNotes(notes) {
    const credit = notes.filter((note) => note.tipo === 'credito').reduce((sum, note) => sum + Number(note.monto || 0), 0);
    const debit = notes.filter((note) => note.tipo === 'debito').reduce((sum, note) => sum + Number(note.monto || 0), 0);
    return { credit: round2(credit), debit: round2(debit) };
  }

  function invoiceStatus(invoice, notes) {
    const totals = summarizeNotes(notes || []);
    const net = totals.credit - totals.debit;
    if (net >= Number(invoice.total) - 0.005) return { key: 'anulada', label: 'Anulada con NC' };
    if (Math.abs(net) > 0.005) return { key: 'con_nota', label: 'Con nota' };
    return { key: 'emitida', label: 'Emitida' };
  }

  function verify(invoices, notes) {
    const problems = [];
    const groups = new Map();
    (invoices || []).forEach((invoice) => {
      const key = 'F|' + invoice.serie;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(invoice);
    });
    groups.forEach((rows) => {
      rows.sort((a, b) => Number(a.numero) - Number(b.numero));
      let previous = '';
      rows.forEach((invoice, index) => {
        if (Number(invoice.numero) !== index + 1) {
          problems.push(`Factura ${invoice.numero_completo}: numeración no consecutiva`);
        }
        if (String(invoice.prev_hash || '') !== previous) {
          problems.push(`Factura ${invoice.numero_completo}: cadena rota`);
        }
        const hash = chainHash(invoice.prev_hash, invoicePayload(invoice));
        if (hash !== invoice.hash) {
          problems.push(`Factura ${invoice.numero_completo}: contenido modificado`);
        }
        previous = invoice.hash;
      });
    });

    const noteGroups = new Map();
    (notes || []).forEach((note) => {
      const key = 'N|' + note.tipo + '|' + note.serie;
      if (!noteGroups.has(key)) noteGroups.set(key, []);
      noteGroups.get(key).push(note);
    });
    noteGroups.forEach((rows) => {
      rows.sort((a, b) => Number(a.numero) - Number(b.numero));
      let previous = '';
      rows.forEach((note, index) => {
        if (Number(note.numero) !== index + 1) {
          problems.push(`${note.numero_completo}: numeración no consecutiva`);
        }
        if (String(note.prev_hash || '') !== previous) {
          problems.push(`${note.numero_completo}: cadena rota`);
        }
        const hash = chainHash(note.prev_hash, notePayload(note));
        if (hash !== note.hash) {
          problems.push(`${note.numero_completo}: contenido modificado`);
        }
        previous = note.hash;
      });
    });

    return { ok: problems.length === 0, problems };
  }

  // ---------- Documento ----------
  function quantity(value) {
    return Number(value || 0).toLocaleString('es-VE', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 3
    });
  }

  function documentHtml(invoice, notes, logoOverride) {
    // El logo no se guarda en cada factura: se toma del negocio al mostrarla.
    const logo = logoOverride && /^data:image\//.test(logoOverride)
      ? logoOverride
      : (invoice.emisor && /^data:image\//.test(invoice.emisor.logo || '') ? invoice.emisor.logo : '');
    const related = (notes || []).filter((note) => note.invoice_id === invoice.id);
    const status = invoiceStatus(invoice, related);
    const items = invoice.items.map((item) => `
      <tr>
        <td>${esc(item.descripcion)}${item.iva_tipo === 'exento' ? ' <span class="inv-e">(E)</span>' : ''}
          <div class="inv-muted">${esc(quantity(item.cantidad))} ${esc(item.unidad)} × Bs ${money(item.precio_unitario)}</div></td>
        <td class="inv-num">${money(item.subtotal)}</td>
        <td class="inv-num">${item.iva_tipo === 'exento' ? 'E' : money(item.iva)}</td>
        <td class="inv-num">${money(invoice.tasa_usd > 0 ? item.subtotal / invoice.tasa_usd : 0)}</td>
      </tr>`).join('');

    const payments = invoice.pagos.length
      ? invoice.pagos.map((payment) => `<li>${esc(payment.label)}${payment.referencia ? ' · ' + esc(payment.referencia) : ''}: ${payment.moneda === 'USD' ? 'USD ' : 'Bs '}${money(payment.monto)}</li>`).join('')
      : '<li class="inv-muted">Sin pagos registrados</li>';

    const notesHtml = related.length
      ? `<div class="inv-notes">
          <strong>Notas</strong>
          <ul>${related.map((note) => `<li>${esc(note.numero_completo)} · ${note.tipo === 'credito' ? 'Crédito' : 'Débito'} · Bs ${money(note.monto)} · ${esc(note.motivo)}</li>`).join('')}</ul>
        </div>`
      : '';

    return `
      <article class="inv-doc">
        <header class="inv-head">
          <div class="inv-brand">
            ${logo ? `<img class="inv-logo" src="${esc(logo)}" alt="" />` : ''}
            <div class="inv-business">${esc(invoice.emisor.razon_social)}</div>
            <div>RIF: ${esc(invoice.emisor.rif)}</div>
            <div>${esc(invoice.emisor.direccion)}</div>
            ${invoice.emisor.telefono ? `<div>Tel.: ${esc(invoice.emisor.telefono)}</div>` : ''}
          </div>
          <div class="inv-title">
            <div class="inv-kind">FACTURA</div>
            <div class="inv-number">N° ${esc(invoice.numero_completo)}</div>
            <div>${esc(dateTime(invoice.emitida_at))}</div>
            ${invoice.origen === 'contingencia' ? '<div class="inv-muted">Registrada desde contingencia</div>' : ''}
            <div class="inv-status inv-status-${esc(status.key)}">${esc(status.label)}</div>
          </div>
        </header>

        <section class="inv-parties">
          <div class="inv-party">
            <span>Cliente</span>
            <strong>${esc(invoice.cliente.nombre)}</strong>
            <div>${invoice.cliente.documento ? 'C.I./RIF: ' + esc(invoice.cliente.documento) : 'Documento no indicado'}</div>
            <div>${invoice.cliente.direccion ? esc(invoice.cliente.direccion) : 'Dirección no indicada'}</div>
          </div>
          <div class="inv-party">
            <span>Condición</span>
            <strong>${esc(invoice.condicion || 'Contado')}</strong>
            <div>Tasa BCV: Bs ${rateText(invoice.tasa_usd)} / USD</div>
            <div>Venta: ${esc(dateTime(invoice.fecha))}</div>
            ${invoice.talonario ? `<div>Talonario / control: ${esc(invoice.talonario)}</div>` : ''}
          </div>
        </section>

        <table class="inv-table">
          <thead>
            <tr><th>Descripción</th><th class="inv-num">Total Bs</th><th class="inv-num">IVA</th><th class="inv-num">Total USD</th></tr>
          </thead>
          <tbody>${items}</tbody>
        </table>

        <section class="inv-totals">
          <div><span>Base imponible (${money(invoice.iva_rate)}%)</span><strong>Bs ${money(invoice.base)}</strong></div>
          <div><span>IVA (${money(invoice.iva_rate)}%)</span><strong>Bs ${money(invoice.iva)}</strong></div>
          <div><span>Operaciones exentas (E)</span><strong>Bs ${money(invoice.exento)}</strong></div>
          <div class="inv-total"><span>Total Bs</span><strong>Bs ${money(invoice.total)}</strong></div>
          <div><span>Total USD</span><strong>$ ${money(invoice.total_usd)}</strong></div>
        </section>

        <section class="inv-bottom">
          <div>
            <strong>Pagos</strong>
            <ul>${payments}</ul>
          </div>
          <div class="inv-muted inv-small">
            <div>Total en divisa: $ ${money(invoice.total_usd)}</div>
            <div>Equivalente en bolívares: Bs ${money(invoice.total)}</div>
            <div>Tasa aplicada: Bs ${rateText(invoice.tasa_usd)} por USD</div>
          </div>
        </section>

        ${notesHtml}

        <footer class="inv-footer">
          <div>Documento generado por el sistema de Bodegas. Las correcciones se realizan con notas de crédito o débito; la factura no se modifica ni se elimina.</div>
          <div class="inv-hash">Integridad: ${esc(invoice.hash)} · Anterior: ${esc(invoice.prev_hash || '—')}</div>
        </footer>
      </article>`;
  }

  const PRINT_CSS = `
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px; background: #fff; color: #111; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; font-size: 12px; }
    .inv-doc { max-width: 780px; margin: 0 auto; }
    .inv-head { display: flex; justify-content: space-between; gap: 24px; border-bottom: 2px solid #111; padding-bottom: 12px; }
    .inv-logo { display: block; height: 44px; max-width: 160px; object-fit: contain; margin-bottom: 7px; }
    .inv-business { font-size: 17px; font-weight: 700; margin-bottom: 4px; }
    .inv-title { text-align: right; }
    .inv-kind { font-size: 20px; font-weight: 800; letter-spacing: .08em; }
    .inv-number { font-size: 14px; font-weight: 700; margin: 2px 0; }
    .inv-status { display: inline-block; margin-top: 4px; padding: 2px 8px; border: 1px solid #111; border-radius: 999px; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; }
    .inv-parties { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin: 14px 0; }
    .inv-party span { display: block; font-size: 10px; text-transform: uppercase; letter-spacing: .06em; color: #555; }
    .inv-party strong { display: block; margin: 2px 0 3px; font-size: 13px; }
    .inv-table { width: 100%; border-collapse: collapse; margin: 8px 0 12px; }
    .inv-table th, .inv-table td { border-bottom: 1px solid #ddd; padding: 6px 4px; text-align: left; vertical-align: top; }
    .inv-table th { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #555; }
    .inv-num { text-align: right; font-variant-numeric: tabular-nums; }
    .inv-muted { color: #666; font-size: 11px; }
    .inv-e { font-weight: 700; }
    .inv-totals { margin-left: auto; width: min(340px, 100%); display: grid; gap: 3px; }
    .inv-totals > div { display: flex; justify-content: space-between; gap: 16px; padding: 3px 0; }
    .inv-total { border-top: 2px solid #111; margin-top: 4px; padding-top: 6px !important; font-size: 15px; }
    .inv-bottom { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 14px; }
    .inv-bottom ul { margin: 4px 0 0; padding-left: 16px; }
    .inv-small { font-size: 11px; }
    .inv-notes { margin-top: 12px; border-top: 1px solid #ddd; padding-top: 8px; }
    .inv-notes ul { margin: 4px 0 0; padding-left: 16px; }
    .inv-footer { margin-top: 18px; border-top: 1px solid #ddd; padding-top: 8px; color: #555; font-size: 10px; }
    .inv-hash { margin-top: 4px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }
    @media print { body { padding: 0; } .inv-doc { max-width: none; } }
  `;

  function print(invoice, notes, logoOverride) {
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8">
      <title>Factura ${esc(invoice.numero_completo)}</title>
      <style>${PRINT_CSS}</style></head>
      <body>${documentHtml(invoice, notes, logoOverride)}
      <script>window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 250); });<\/script>
      </body></html>`;
    const win = global.open('', '_blank', 'width=900,height=1000');
    if (!win) return false;
    win.document.open();
    win.document.write(html);
    win.document.close();
    return true;
  }

  global.Fiscal = {
    DEFAULT_IVA,
    sanitizeSerie,
    formatNumber,
    getIssuer,
    saveIssuer,
    getSerie,
    setSerie,
    isLocalMeta,
    nextNumberPreview,
    noteNumberPreview,
    lineTax,
    issueSale,
    issueNote,
    issueManualInvoice,
    summarizeNotes,
    invoiceStatus,
    verify,
    documentHtml,
    print,
    money,
    rateText
  };
})(window);
