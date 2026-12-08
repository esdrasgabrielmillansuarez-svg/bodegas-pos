/* ============================================================
 * dashboard.js · Resumen con datos reales de la bodega
 * Lee IndexedDB (ventas, stock, fiados y facturas) y pinta las
 * métricas, la lista de stock bajo y el gráfico de ventas.
 * ============================================================ */
(function () {
  'use strict';

  const RANGE_KEY = 'bodegas-dash-range';
  const RANGES = [7, 30, 90];

  const state = {
    days: 7,
    data: null,
    points: [],
    plotWidth: 1
  };

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function $$(selector, root) {
    return Array.from((root || document).querySelectorAll(selector));
  }

  const moneyFmt = new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });

  function money(value) {
    const n = Number(value);
    return moneyFmt.format(Number.isFinite(n) ? n : 0);
  }

  function compact(value) {
    const n = Number(value) || 0;
    if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace('.', ',')} M`;
    if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace('.', ',')} k`;
    return String(Math.round(n));
  }

  function dayKey(date) {
    const d = date instanceof Date ? date : new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function monthKey(date) {
    const d = date instanceof Date ? date : new Date(date);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  function shortDate(date) {
    return `${date.getDate()}/${date.getMonth() + 1}`;
  }

  /** Saldo de una cuenta por cobrar expresado en bolívares. */
  function saldoBs(row, rate) {
    const monto = Number(row.monto) || 0;
    const saldo = Number(row.saldo) || 0;
    if (row.moneda === 'USD' && row.monto_bs != null && monto > 0) {
      return (Number(row.monto_bs) || 0) * (saldo / monto);
    }
    return row.moneda === 'USD' ? saldo * rate : saldo;
  }

  function isWeighted(product) {
    return !!(product && (product.por_peso || product.unidad === 'kg'));
  }

  function quantityText(value) {
    const n = Number(value) || 0;
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace('.', ',');
  }

  function currentRate() {
    try {
      if (window.POS && window.POS.state && Number(window.POS.state.rate) > 0) {
        return Number(window.POS.state.rate);
      }
    } catch (error) {
      // Sin POS inicializado todavía.
    }
    return 36.5;
  }

  async function loadData() {
    const [products, sales, saleItems, receivables, invoices, stock] = await Promise.all([
      DB.getAll('products'),
      DB.getAll('sales'),
      DB.getAll('sale_items'),
      DB.getAll('receivables'),
      DB.getAll('invoices'),
      DB.stockByProduct()
    ]);
    return { products, sales, saleItems, receivables, invoices, stock, rate: currentRate() };
  }

  function salesByDay(sales) {
    const map = new Map();
    sales.forEach((sale) => {
      if (!sale || sale.estado === 'anulada') return;
      const key = dayKey(Number(sale.fecha) || sale.fecha);
      const entry = map.get(key) || { total: 0, count: 0 };
      entry.total += Number(sale.total) || 0;
      entry.count += 1;
      map.set(key, entry);
    });
    return map;
  }

  function buildSeries(map, days) {
    const series = [];
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    for (let i = days - 1; i >= 0; i -= 1) {
      const date = new Date(today);
      date.setDate(today.getDate() - i);
      const key = dayKey(date);
      const entry = map.get(key) || { total: 0, count: 0 };
      series.push({ date, key, total: entry.total, count: entry.count });
    }
    return series;
  }

  function renderToday(data, map) {
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);

    const todayEntry = map.get(dayKey(today)) || { total: 0, count: 0 };
    const yesterdayEntry = map.get(dayKey(yesterday)) || { total: 0, count: 0 };

    const totalEl = $('#dash-today-total');
    if (totalEl) totalEl.textContent = money(todayEntry.total);

    const countEl = $('#dash-today-count');
    if (countEl) countEl.textContent = `${todayEntry.count} ${todayEntry.count === 1 ? 'venta' : 'ventas'}`;

    const usdEl = $('#dash-today-usd');
    if (usdEl) {
      const rate = data.rate || 0;
      usdEl.textContent = rate > 0 ? `≈ $${money(todayEntry.total / rate)}` : '≈ $0,00';
    }

    const ticketEl = $('#dash-ticket');
    if (ticketEl) {
      ticketEl.textContent = `Bs ${money(todayEntry.count > 0 ? todayEntry.total / todayEntry.count : 0)}`;
    }

    const todayKey = dayKey(today);
    const todayIds = new Set(
      (data.sales || [])
        .filter((sale) => sale && sale.estado !== 'anulada' && dayKey(Number(sale.fecha) || sale.fecha) === todayKey)
        .map((sale) => sale.id)
    );
    const units = (data.saleItems || [])
      .filter((item) => todayIds.has(item.sale_id))
      .reduce((sum, item) => sum + (Number(item.cantidad) || 0), 0);
    const unitsEl = $('#dash-units');
    if (unitsEl) unitsEl.textContent = quantityText(units);

    const deltaEl = $('#dash-today-delta');
    if (deltaEl) {
      deltaEl.classList.remove('up', 'down');
      if (yesterdayEntry.total > 0) {
        const delta = ((todayEntry.total - yesterdayEntry.total) / yesterdayEntry.total) * 100;
        const up = delta >= 0;
        deltaEl.classList.add(up ? 'up' : 'down');
        deltaEl.textContent = `${up ? '+' : ''}${delta.toFixed(1).replace('.', ',')} % vs ayer`;
      } else if (todayEntry.total > 0) {
        deltaEl.textContent = 'Sin ventas ayer';
      } else {
        deltaEl.textContent = 'Aún sin ventas hoy';
      }
    }

    // Mini barras de los últimos 7 días: contexto inmediato sin salir de la tarjeta.
    const spark = $('#dash-spark');
    if (spark) {
      const days = buildSeries(map, 7);
      const max = Math.max(...days.map((day) => day.total), 1);
      spark.innerHTML = days.map((day) => {
        const pct = Math.max(8, Math.round((day.total / max) * 100));
        const label = day.date.toLocaleDateString('es-VE', { day: 'numeric', month: 'short' });
        const title = `${label}: Bs ${money(day.total)} · ${day.count} ${day.count === 1 ? 'venta' : 'ventas'}`;
        return `<span style="height:${pct}%" title="${title}"></span>`;
      }).join('');
    }
  }

  function renderKpis(data, map) {
    // Semana (7 días)
    const week = buildSeries(map, 7);
    const weekTotal = week.reduce((sum, day) => sum + day.total, 0);
    const weekCount = week.reduce((sum, day) => sum + day.count, 0);
    const weekEl = $('#kpi-week');
    if (weekEl) weekEl.textContent = `Bs ${money(weekTotal)}`;
    const weekSub = $('#kpi-week-sub');
    if (weekSub) weekSub.textContent = `${weekCount} ${weekCount === 1 ? 'venta' : 'ventas'}`;

    // Cuentas por cobrar
    const pending = data.receivables.filter((row) => (Number(row.saldo) || 0) > 0.005);
    const debt = pending.reduce((sum, row) => sum + saldoBs(row, data.rate), 0);
    const debtEl = $('#kpi-debt');
    if (debtEl) debtEl.textContent = `Bs ${money(debt)}`;
    const debtSub = $('#kpi-debt-sub');
    if (debtSub) debtSub.textContent = `${pending.length} ${pending.length === 1 ? 'fiado' : 'fiados'}`;

    // Facturas del mes
    const month = monthKey(new Date());
    const monthInvoices = data.invoices.filter((invoice) => monthKey(new Date(invoice.emitida_at || invoice.fecha || 0)) === month);
    const invoicesTotal = monthInvoices.reduce((sum, invoice) => sum + (Number(invoice.total) || 0), 0);
    const invoicesEl = $('#kpi-invoices');
    if (invoicesEl) invoicesEl.textContent = String(monthInvoices.length);
    const invoicesSub = $('#kpi-invoices-sub');
    if (invoicesSub) invoicesSub.textContent = `Bs ${money(invoicesTotal)}`;

    // Inventario
    const active = data.products.filter((product) => product.activo !== false);
    const low = active.filter((product) => (data.stock.get(product.id) || 0) <= (Number(product.stock_minimo) || 0));
    const productsEl = $('#kpi-products');
    if (productsEl) productsEl.textContent = String(active.length);
    const productsSub = $('#kpi-products-sub');
    if (productsSub) productsSub.textContent = `${low.length} con stock bajo`;

    const todayCount = (map.get(dayKey(new Date())) || {}).count || 0;
    const insight = $('#dash-insight');
    if (insight) {
      const parts = [
        `${todayCount} ${todayCount === 1 ? 'venta hoy' : 'ventas hoy'}`,
        low.length ? `${low.length} por reponer` : 'stock en orden',
        pending.length ? `${pending.length} ${pending.length === 1 ? 'fiado por cobrar' : 'fiados por cobrar'}` : 'sin fiados pendientes'
      ];
      insight.textContent = parts.join(' · ');
    }
  }

  function renderLowStock(data) {
    const container = $('#dash-low-stock');
    if (!container) return;

    const active = data.products.filter((product) => product.activo !== false);
    const allLow = active
      .map((product) => ({
        product,
        stock: data.stock.get(product.id) || 0,
        min: Number(product.stock_minimo) || 0
      }))
      .filter((row) => row.stock <= row.min)
      .sort((a, b) => (a.stock - a.min) - (b.stock - b.min));
    const rows = allLow.slice(0, 6);

    const foot = $('#dash-low-foot');
    if (foot) {
      if (!allLow.length) {
        foot.hidden = true;
      } else {
        foot.hidden = false;
        const shown = rows.length < allLow.length ? `Mostrando ${rows.length} de ${allLow.length}` : `${allLow.length} de ${active.length}`;
        foot.textContent = `${shown} productos por reponer`;
      }
    }

    if (!rows.length) {
      container.innerHTML = `
        <div class="low-empty">
          <strong>Todo en orden</strong>
          <span>Ningún producto está por debajo del mínimo.</span>
        </div>`;
      return;
    }

    container.innerHTML = rows.map(({ product, stock, min }) => {
      const out = stock <= 0;
      const unit = isWeighted(product) ? 'kg' : (product.unidad || 'u');
      const initial = String(product.nombre || '?').trim().charAt(0).toUpperCase() || '?';
      const thumb = product.imagen
        ? `<span class="low-thumb"><img src="${product.imagen}" alt="" loading="lazy" /></span>`
        : `<span class="low-thumb">${initial}</span>`;
      const meta = [product.sku, product.categoria].filter(Boolean).join(' · ') || 'Sin categoría';
      return `
        <button class="low-item" type="button" data-open-products>
          <span class="low-id">
            ${thumb}
            <span class="low-name">
              <strong>${escapeHtml(product.nombre || 'Producto')}</strong>
              <small>${escapeHtml(meta)}</small>
            </span>
          </span>
          <span class="low-num">
            <strong>${quantityText(stock)} ${escapeHtml(unit)}</strong>
            <small>mín ${quantityText(min)}</small>
            <span class="badge-low ${out ? 'out' : 'warn'}">${out ? 'Agotado' : 'Bajo'}</span>
          </span>
        </button>`;
    }).join('');
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function smoothPath(points) {
    if (!points.length) return '';
    let d = `M ${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length; i += 1) {
      const prev = points[i - 1];
      const cur = points[i];
      const cx = (prev.x + cur.x) / 2;
      d += ` C ${cx} ${prev.y}, ${cx} ${cur.y}, ${cur.x} ${cur.y}`;
    }
    return d;
  }

  function renderChart(series) {
    const svg = $('#dash-chart');
    if (!svg) return;

    const max = Math.max(0, ...series.map((day) => day.total));
    const scaleMax = max > 0 ? max : 1;
    const top = 18;
    const bottom = 240;
    const usable = bottom - top;
    const count = series.length;

    const points = series.map((day, index) => ({
      x: count > 1 ? (index / (count - 1)) * 1000 : 500,
      y: bottom - (day.total / scaleMax) * usable,
      day
    }));
    state.points = points;
    state.series = series;

    // Líneas de referencia + etiquetas del eje Y.
    const grid = $('#dash-grid-lines');
    const yAxis = $('#dash-y-axis');
    if (grid) {
      let g = '';
      for (let i = 0; i <= 4; i += 1) {
        const y = top + (usable * i) / 4;
        g += `<line x1="0" y1="${y.toFixed(1)}" x2="1000" y2="${y.toFixed(1)}"></line>`;
      }
      grid.innerHTML = g;
    }
    if (yAxis) {
      const labels = [];
      for (let i = 4; i >= 0; i -= 1) {
        labels.push(`<span>${compact((scaleMax * i) / 4)}</span>`);
      }
      yAxis.innerHTML = labels.join('');
    }

    const line = $('#dash-line');
    const area = $('#dash-area');
    if (line) line.setAttribute('d', smoothPath(points));
    if (area && points.length) {
      const path = smoothPath(points);
      area.setAttribute('d', `${path} L ${points[points.length - 1].x} ${bottom} L ${points[0].x} ${bottom} Z`);
    }

    // Eje X: todas las posiciones, solo se muestran algunas etiquetas.
    const xAxis = $('#dash-x-axis');
    if (xAxis) {
      const step = count <= 8 ? 1 : Math.ceil((count - 1) / 5);
      xAxis.innerHTML = series.map((day, index) => {
        const show = index === 0 || index === count - 1 || index % step === 0;
        return `<span style="visibility:${show ? 'visible' : 'hidden'}">${shortDate(day.date)}</span>`;
      }).join('');
    }

    const total = series.reduce((sum, day) => sum + day.total, 0);
    const salesCount = series.reduce((sum, day) => sum + day.count, 0);
    const sub = $('#dash-chart-sub');
    if (sub) {
      sub.textContent = `Bs ${money(total)} en total · ${salesCount} ${salesCount === 1 ? 'venta' : 'ventas'}`;
    }

    hideTip();
  }

  function hideTip() {
    const cursor = $('#dash-cursor');
    const dot = $('#dash-dot');
    const tip = $('#dash-tip');
    if (cursor) cursor.setAttribute('opacity', '0');
    if (dot) dot.setAttribute('opacity', '0');
    if (tip) tip.hidden = true;
  }

  function showTip(event) {
    const plot = $('#dash-plot');
    const cursor = $('#dash-cursor');
    const dot = $('#dash-dot');
    const tip = $('#dash-tip');
    if (!plot || !state.points.length) return;

    const rect = plot.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const index = Math.round(ratio * (state.points.length - 1));
    const point = state.points[index];
    if (!point) return;

    if (cursor) {
      cursor.setAttribute('x1', point.x);
      cursor.setAttribute('x2', point.x);
      cursor.setAttribute('opacity', '.6');
    }
    if (dot) {
      dot.setAttribute('cx', point.x);
      dot.setAttribute('cy', point.y);
      dot.setAttribute('opacity', '1');
    }
    if (tip) {
      const left = (point.x / 1000) * 100;
      const topPct = Math.min(84, Math.max(8, (point.y / 240) * 100));
      tip.style.left = `${left}%`;
      tip.style.top = `${topPct}%`;
      tip.classList.toggle('flip', left > 72);
      const dateEl = $('#dash-tip-date');
      const valueEl = $('#dash-tip-value');
      const countEl = $('#dash-tip-count');
      const day = point.day;
      if (dateEl) dateEl.textContent = `${day.date.getDate()}/${day.date.getMonth() + 1}/${day.date.getFullYear()}`;
      if (valueEl) valueEl.textContent = `Bs ${money(day.total)}`;
      if (countEl) countEl.textContent = `${day.count} ${day.count === 1 ? 'venta' : 'ventas'}`;
      tip.hidden = false;
    }
  }

  function bindChart() {
    const plot = $('#dash-plot');
    if (!plot) return;
    plot.addEventListener('pointermove', showTip);
    plot.addEventListener('pointerleave', hideTip);
    plot.addEventListener('pointerdown', showTip);
  }

  function bindRanges() {
    $$('[data-range]').forEach((button) => {
      button.addEventListener('click', () => {
        const days = Number(button.dataset.range) || 7;
        if (!RANGES.includes(days)) return;
        state.days = days;
        try {
          localStorage.setItem(RANGE_KEY, String(days));
        } catch (error) {
          // Sin almacenamiento: solo dura la sesión.
        }
        $$('[data-range]').forEach((other) => {
          const active = other === button;
          other.classList.toggle('is-active', active);
          other.setAttribute('aria-selected', String(active));
        });
        refresh();
      });
    });
  }

  function restoredRange() {
    try {
      const value = Number(localStorage.getItem(RANGE_KEY));
      return RANGES.includes(value) ? value : 7;
    } catch (error) {
      return 7;
    }
  }

  async function refresh() {
    try {
      const data = await loadData();
      state.data = data;
      const map = salesByDay(data.sales);
      renderToday(data, map);
      renderKpis(data, map);
      renderLowStock(data);
      renderChart(buildSeries(map, state.days));
    } catch (error) {
      console.error('Resumen:', error);
    }
  }

  function init() {
    state.days = restoredRange();
    $$('[data-range]').forEach((button) => {
      const active = Number(button.dataset.range) === state.days;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', String(active));
    });

    bindChart();
    bindRanges();

    window.addEventListener('bodegas:view', (event) => {
      if (event.detail && event.detail.view === 'dashboard') refresh();
    });
    window.addEventListener('bodegas:ready', refresh);
    window.addEventListener('bodegas:changed', refresh);
    window.addEventListener('focus', () => {
      const view = window.BodegasShell && window.BodegasShell.current ? window.BodegasShell.current() : 'dashboard';
      if (view === 'dashboard') refresh();
    });

    // Recalcular cuando la pestaña vuelve a estar visible.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        const view = window.BodegasShell && window.BodegasShell.current ? window.BodegasShell.current() : 'dashboard';
        if (view === 'dashboard') refresh();
      }
    });

    // Respaldo si el evento de arranque no llega (por ejemplo, caché vieja).
    refresh();
    setTimeout(refresh, 800);
    setTimeout(refresh, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
