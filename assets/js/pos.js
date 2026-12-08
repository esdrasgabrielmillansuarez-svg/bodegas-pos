/* ============================================================
 * pos.js · Lógica del punto de venta
 * - Tasa BCV automática (con respaldo local y manual)
 * - Precios por producto en Bs o USD
 * - Inventario: alta/edición, ajustes y mermas trazables
 * - Fiados: clientes, ventas a crédito, cuentas por cobrar y abonos
 * ============================================================ */
(function () {
  'use strict';

  // Sincronización: base del proyecto Supabase. Vacío = modo local (demo).
  const CONFIG = {
    supabaseUrl: '',   // ej. https://TU-PROYECTO.supabase.co
    supabaseKey: ''    // ej. TU_ANON_KEY
  };

  const BCV_API = 'https://ve.dolarapi.com/v1/dolares/oficial';
  const DEFAULT_RATE = 36.5;

  const METHOD_LABELS = {
    pago_movil: 'Pago Móvil',
    divisa: 'Divisa',
    usdt: 'USDT',
    tarjeta: 'Tarjeta',
    bolivares_eft: 'Bolívares EFT',
    // Métodos antiguos: solo para mostrar registros históricos.
    efectivo: 'Efectivo',
    transferencia: 'Transferencia',
    punto: 'Punto de venta'
  };

  /** Moneda natural de cada método de pago. */
  const METHOD_CURRENCY = {
    pago_movil: 'VES',
    divisa: 'USD',
    usdt: 'USD',
    tarjeta: 'VES',
    bolivares_eft: 'VES'
  };

  /** Orden fijo para los resúmenes de caja. */
  const METHOD_ORDER = ['pago_movil', 'divisa', 'usdt', 'tarjeta', 'bolivares_eft'];
  function methodRank(method) {
    const index = METHOD_ORDER.indexOf(method);
    return index === -1 ? METHOD_ORDER.length : index;
  }

  const MERMA_LABELS = {
    rotura: 'Rotura',
    vencimiento: 'Vencimiento',
    robo_hormiga: 'Robo hormiga',
    otro: 'Otro'
  };

  const ADJUST_LABELS = {
    compra: 'Compra / entrada',
    conteo: 'Corrección de conteo',
    devolucion: 'Devolución',
    otro: 'Ajuste manual'
  };

  const state = {
    products: [],
    cart: new Map(),        // product_id -> { product, qty }
    payments: [],           // pagos en dinero (el fiado va aparte)
    fiado: 0,               // equivalente en Bs que queda a crédito
    fiadoCurrency: 'VES',   // moneda en que se anota el fiado
    selectedCustomerId: '',
    customerEditingId: null,
    reportMonth: '',
    reportSort: 'profit',
    productTab: 'catalog',
    reportSales: [],
    reportItems: [],
    reportInvoices: [],
    invoices: [],
    fiscalNotes: [],
    fiscalSales: [],
    fiscalTab: 'list',
    issuer: null,
    serie: 'A',
    fiscalPreview: null,
    modalLocked: false,
    customers: [],
    receivables: [],
    movements: [],
    rate: DEFAULT_RATE,
    rateInfo: null,
    stock: new Map(),
    search: '',
    chat: [],
    chatBusy: false,
    chatData: null,
    chatDataAt: 0,
    ai: null
  };

  const numberFmt = new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
  const rateFmt = new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4
  });
  const qtyFmt = new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 3
  });
  const pctFmt = new Intl.NumberFormat('es-VE', {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1
  });

  const $ = (selector) => document.querySelector(selector);
  const money = (value) => numberFmt.format(Number(value) || 0);
  const rateText = (value) => rateFmt.format(Number(value) || 0);
  const qtyText = (value) => qtyFmt.format(Number(value) || 0);
  const pctText = (value) => `${pctFmt.format(Number(value) || 0)} %`;
  const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // ---------- Tema claro / oscuro ----------
  const THEME_KEY = 'bodegas-theme';

  function currentTheme() {
    return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  }

  function applyTheme(theme, persist) {
    const next = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    if (persist) {
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch (error) {
        // Modo privado o almacenamiento bloqueado: el cambio dura la sesión.
      }
    }
    const button = $('#btn-theme');
    if (button) {
      const dark = next === 'dark';
      const label = dark ? 'Cambiar a modo claro' : 'Cambiar a modo oscuro';
      button.setAttribute('aria-label', label);
      button.setAttribute('title', label);
      button.setAttribute('aria-pressed', String(dark));
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'dark' ? '#08060e' : '#f5f2fb');
  }

  function toggleTheme() {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark', true);
  }

  /** Miniatura del producto: foto comprimida o inicial como respaldo. */
  function productThumbHtml(product, className = '', withPlaceholder = true) {
    const extra = className ? ' ' + className : '';
    if (product && product.imagen) {
      return `<span class="thumb${extra}"><img src="${esc(product.imagen)}" alt="" loading="lazy" /></span>`;
    }
    if (!withPlaceholder) return '';
    const initial = String((product && product.nombre) || '?').trim().charAt(0).toUpperCase() || '?';
    return `<span class="thumb thumb-empty${extra}">${esc(initial)}</span>`;
  }

  /** Redimensiona y comprime la foto para no llenar la base local. */
  function compressImage(file, maxSide = 640, quality = 0.82, type = 'image/jpeg') {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//.test(file.type)) {
        reject(new Error('Formato no compatible'));
        return;
      }
      const url = URL.createObjectURL(file);
      const image = new Image();
      image.onload = () => {
        try {
          const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
          const width = Math.max(1, Math.round(image.naturalWidth * scale));
          const height = Math.max(1, Math.round(image.naturalHeight * scale));
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (type === 'image/jpeg') {
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, width, height);
          }
          ctx.drawImage(image, 0, 0, width, height);
          resolve(canvas.toDataURL(type, quality));
        } catch (error) {
          reject(error);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Imagen inválida'));
      };
      image.src = url;
    });
  }

  /** Guarda la imagen en el campo oculto y refresca la vista previa. */
  function setProductImage(value) {
    const form = $('#product-form');
    if (!form) return;
    if (form.elements.imagen) form.elements.imagen.value = value || '';
    const preview = $('#product-image-preview');
    if (preview) {
      preview.innerHTML = value
        ? `<img src="${esc(value)}" alt="Vista previa del producto" />`
        : '<span>Sin imagen</span>';
    }
    const remove = $('#product-image-remove');
    if (remove) remove.hidden = !value;
  }

  async function handleProductImage(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast('Selecciona una imagen');
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      toast('Imagen muy grande (máx. 15 MB)');
      return;
    }
    try {
      setProductImage(await compressImage(file));
      toast('Imagen lista');
    } catch (error) {
      toast('No se pudo leer la imagen');
    }
  }

  /** Logo del negocio: se guarda como PNG pequeño para conservar transparencia. */
  function setIssuerLogo(value) {
    const form = document.querySelector('#business-form, #fiscal-form');
    if (form && form.elements.logo) form.elements.logo.value = value || '';

    const name = form && form.elements.razon_social ? form.elements.razon_social.value : '';
    const initial = String(name || 'B').trim().charAt(0).toUpperCase() || 'B';

    const preview = document.getElementById('issuer-logo-preview');
    if (preview) {
      preview.classList.toggle('has-logo', Boolean(value));
      preview.innerHTML = value
        ? `<img src="${esc(value)}" alt="Vista previa del logo" />`
        : esc(initial);
    }

    const remove = document.querySelector('[data-logo-remove]');
    if (remove) remove.hidden = !value;

    const mark = document.querySelector('.setup-mark');
    if (mark) {
      mark.classList.toggle('has-logo', Boolean(value));
      mark.innerHTML = value ? `<img src="${esc(value)}" alt="" />` : esc(initial);
    }
  }

  async function handleIssuerLogo(file) {
    if (!file) return;
    if (!/^image\//.test(file.type)) {
      toast('Selecciona una imagen para el logo');
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      toast('Imagen muy grande (máx. 8 MB)');
      return;
    }
    try {
      const logo = await compressImage(file, 256, 0.92, 'image/png');
      if (logo.length > 250000) {
        toast('El logo quedó muy pesado, prueba una imagen más simple');
        return;
      }
      setIssuerLogo(logo);
      toast('Logo listo');
    } catch (error) {
      toast('No se pudo leer el logo');
    }
  }

  function productById(id) {
    return state.products.find((p) => p.id === id);
  }

  function customerById(id) {
    return state.customers.find((c) => c.id === id);
  }

  /** Nombre completo del cliente; los registros viejos traen todo en `nombre`. */
  function customerName(customer) {
    if (!customer) return 'Cliente';
    return [customer.nombre, customer.apellido].filter(Boolean).join(' ').trim() || 'Cliente';
  }

  /** Cédula sin espacios y en mayúsculas (ej. V-12345678). */
  function normalizeCedula(value) {
    return String(value || '')
      .trim()
      .toUpperCase()
      .replace(/\s+/g, '')
      .replace(/^([VEJ])(\d)/, '$1-$2');
  }

  /** Acepta V/E/J opcional, guion opcional y entre 5 y 10 dígitos. */
  function isValidCedula(value) {
    return /^[VEJ]?-?\d{5,10}$/.test(value);
  }

  function stockOf(product) {
    return state.stock.get(product.id) || 0;
  }

  /** Cantidad con la que se cargó el producto; en datos viejos se usa el stock actual. */
  function initialStockOf(product) {
    if (!product) return 0;
    const stored = Number(product.stock_inicial);
    if (Number.isFinite(stored) && stored > 0) return stored;
    return Math.max(0, stockOf(product));
  }

  /** Inversión inicial total del producto; en datos viejos se reconstruye con el costo. */
  function initialInvestmentOf(product) {
    if (!product) return 0;
    if (product.inversion_inicial != null) return Number(product.inversion_inicial) || 0;
    return (Number(product.costo) || 0) * initialStockOf(product);
  }

  /** ¿El stock llegó al umbral de alerta configurado? */
  function isLowStock(product) {
    if (!product || product.activo === false) return false;
    return stockOf(product) <= (Number(product.stock_minimo) || 0);
  }

  /** Productos activos en o por debajo de su umbral, el más crítico primero. */
  function lowStockList() {
    return state.products
      .filter((p) => p.activo !== false)
      .map((p) => ({
        product: p,
        stock: stockOf(p),
        min: Number(p.stock_minimo) || 0
      }))
      .filter((row) => row.stock <= row.min)
      .sort((a, b) => (a.stock - a.min) - (b.stock - b.min));
  }

  /** Mensaje corto de alerta para uno o varios productos. */
  function lowStockMessage(ids) {
    const unique = Array.from(new Set(ids));
    const low = unique
      .map((id) => productById(id))
      .filter((p) => p && isLowStock(p))
      .map((p) => `${p.nombre} (${quantityText(p, stockOf(p))})`);
    if (!low.length) return '';
    return `Stock bajo: ${low.slice(0, 2).join(', ')}${low.length > 2 ? ` y ${low.length - 2} más` : ''}`;
  }

  /** Precio de venta en bolívares según la moneda del producto. */
  function priceBs(product) {
    const value = Number(product.precio) || 0;
    return product.precio_moneda === 'USD' ? value * state.rate : value;
  }

  function priceUsd(product) {
    return state.rate > 0 ? priceBs(product) / state.rate : 0;
  }

  /** Charcutería: se vende por peso (kg). Los productos viejos con unidad kg se toman así. */
  function isWeighted(product) {
    if (!product) return false;
    if (product.por_peso === true) return true;
    if (product.por_peso === false) return false;
    return product.unidad === 'kg';
  }

  /** Cantidad legible: 250 g para menos de 1 kg, 1,250 kg en adelante. */
  function weightText(kg) {
    const value = Number(kg) || 0;
    if (value > 0 && value < 1) return `${qtyFmt.format(value * 1000)} g`;
    return `${qtyFmt.format(value)} kg`;
  }

  /** Cantidad con su unidad, según si el producto se vende por peso. */
  function quantityText(product, qty) {
    const value = Number(qty) || 0;
    return isWeighted(product) ? weightText(value) : `${qtyText(value)} ${product ? product.unidad || 'unidad' : ''}`.trim();
  }

  /** Precio unitario con su etiqueta: Bs por kg o Bs por unidad. */
  function priceUnitLabel(product) {
    return isWeighted(product) ? 'por kg' : `· ${product.unidad || 'unidad'}`;
  }

  function cartTotal() {
    let total = 0;
    state.cart.forEach((line) => {
      total += line.qty * priceBs(line.product);
    });
    return total;
  }

  function cashPaidBs() {
    return state.payments.reduce((sum, payment) => {
      return sum + (payment.currency === 'USD' ? payment.amount * state.rate : payment.amount);
    }, 0);
  }

  function coveredBs() {
    return cashPaidBs() + state.fiado;
  }

  function changeBs() {
    return Math.max(0, cashPaidBs() - (cartTotal() - state.fiado));
  }

  /** Tasa con la que se anotó una cuenta (respaldo: tasa actual). */
  function receivableRate(row) {
    const rate = Number(row.tasa_usd);
    return rate > 0 ? rate : state.rate;
  }

  /** Convierte un monto entre Bs y USD usando la tasa indicada. */
  function convertCurrency(amount, from, to, rate) {
    const value = Number(amount) || 0;
    if (from === to || !(rate > 0)) return value;
    return from === 'USD' ? value * rate : value / rate;
  }

  /** Valor en Bs de un monto anotado en la moneda de la cuenta. */
  function amountBs(row, field) {
    const value = Number(row[field]) || 0;
    return row.moneda === 'USD' ? value * receivableRate(row) : value;
  }

  /**
   * Valor en Bs del saldo pendiente. Para cuentas en USD se conserva la
   * proporción del monto original en Bs, así el saldo no "sube" por redondeos.
   */
  function saldoBs(row) {
    const saldo = Number(row.saldo) || 0;
    const monto = Number(row.monto) || 0;
    if (row.moneda === 'USD' && row.monto_bs != null && monto > 0) {
      return (Number(row.monto_bs) || 0) * (saldo / monto);
    }
    return amountBs(row, 'saldo');
  }

  function currencyLabel(moneda) {
    return moneda === 'USD' ? 'USD' : 'Bs';
  }

  function customerDebt(customerId) {
    return state.receivables
      .filter((row) => row.cliente_id === customerId && Number(row.saldo) > 0.005)
      .reduce((sum, row) => sum + saldoBs(row), 0);
  }

  // ---------- Asistente local ----------
  const CHAT_STOPWORDS = new Set([
    'de', 'del', 'la', 'el', 'los', 'las', 'un', 'una', 'unos', 'unas', 'al', 'a', 'en', 'con', 'sin',
    'por', 'para', 'que', 'cual', 'cuales', 'quien', 'quienes', 'como', 'cuando', 'donde',
    'cuanto', 'cuanta', 'cuantos', 'cuantas', 'hay', 'tengo', 'tiene', 'tienen', 'queda', 'quedan',
    'stock', 'precio', 'precios', 'cuesta', 'cuestan', 'vale', 'valen', 'sale', 'salen',
    'producto', 'productos', 'catalogo', 'lista', 'venta', 'ventas', 'vendi', 'vendido', 'vendidos',
    'facturado', 'facturacion', 'ingreso', 'ingresos', 'cobrado', 'cobrar', 'ticket',
    'ganancia', 'ganancias', 'gane', 'utilidad', 'margen', 'rentabilidad',
    'debe', 'deben', 'deuda', 'deudas', 'fiado', 'fiados', 'me', 'pendiente', 'pendientes',
    'inventario', 'invertido', 'inversion', 'capital', 'mercancia', 'valor',
    'merma', 'mermas', 'perdida', 'perdidas', 'danado', 'vencido', 'robo',
    'cliente', 'clientes', 'tasa', 'dolar', 'bcv', 'hoy', 'ayer', 'semana', 'mes', 'mensual',
    'pasado', 'ultimos', 'dias', 'kilo', 'kilos', 'gramo', 'gramos', 'libra', 'libras',
    'unidad', 'unidades', 'caja', 'cajas', 'litro', 'litros',
    'esta', 'estan', 'es', 'son', 'mi', 'mis', 'tu', 'tus', 'su', 'sus', 'y', 'o', 'pero',
    'si', 'no', 'mas', 'menos', 'muy', 'favor', 'porfa'
  ]);

  function normalizeText(value) {
    return String(value || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function chatTokens(text) {
    return normalizeText(text)
      .split(' ')
      .filter((token) => token.length >= 3 && !CHAT_STOPWORDS.has(token));
  }

  function tokenVariants(token) {
    const variants = [token];
    if (token.length > 4 && token.endsWith('es')) variants.push(token.slice(0, -2));
    if (token.length > 3 && token.endsWith('s')) variants.push(token.slice(0, -1));
    return variants;
  }

  /** Cantidad con plural correcto para las respuestas del asistente. */
  function chatQuantity(product, qty) {
    if (isWeighted(product)) return weightText(qty);
    const unit = (product && product.unidad) || 'unidad';
    const value = Number(qty) || 0;
    const plurals = { unidad: 'unidades', caja: 'cajas', litro: 'litros' };
    const label = Math.abs(value) === 1 ? unit : (plurals[unit] || `${unit}s`);
    return `${qtyText(value)} ${label}`;
  }

  function chatNoSales(range) {
    if (range.label === 'hoy') return 'Todavía no hay ventas registradas hoy.';
    if (range.label === 'ayer') return 'No hubo ventas registradas ayer.';
    return `No hay ventas registradas en ${range.label}.`;
  }

  function scoreProduct(product, tokens, normalizedQuestion) {
    const haystack = normalizeText([
      product.nombre,
      product.sku,
      product.barcode,
      product.categoria
    ].filter(Boolean).join(' '));
    let score = 0;
    tokens.forEach((token) => {
      if (tokenVariants(token).some((variant) => haystack.includes(variant))) {
        score += Math.min(8, token.length);
      }
    });
    const name = normalizeText(product.nombre);
    if (name && normalizedQuestion.includes(name)) score += 40;
    if (product.sku && normalizedQuestion.includes(normalizeText(product.sku))) score += 40;
    if (product.activo === false) score -= 3;
    return score;
  }

  function findProducts(question, limit = 4) {
    const normalized = normalizeText(question);
    const tokens = chatTokens(question);
    if (!tokens.length) return [];
    return state.products
      .map((product) => ({ product, score: scoreProduct(product, tokens, normalized) }))
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || String(a.product.nombre).localeCompare(String(b.product.nombre), 'es'))
      .slice(0, limit);
  }

  function findCustomer(question) {
    const tokens = chatTokens(question);
    if (!tokens.length) return null;
    let best = null;
    let bestScore = 0;
    state.customers.forEach((customer) => {
      const haystack = normalizeText([
        customerName(customer),
        customer.cedula,
        customer.telefono
      ].filter(Boolean).join(' '));
      let score = 0;
      tokens.forEach((token) => {
        if (tokenVariants(token).some((variant) => haystack.includes(variant))) {
          score += Math.min(8, token.length);
        }
      });
      if (score > bestScore) {
        best = customer;
        bestScore = score;
      }
    });
    return bestScore > 0 ? best : null;
  }

  /** Periodo pedido en la pregunta; por defecto hoy o el mes actual. */
  function chatRange(question, fallback = 'today') {
    const q = normalizeText(question);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const day = 24 * 60 * 60 * 1000;

    if (q.includes('mes pasado')) {
      const prev = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = new Date(today.getFullYear(), today.getMonth(), 1);
      return { start: prev.getTime(), end: end.getTime(), label: monthRange(monthKey(prev)).label };
    }
    if (q.includes('semana')) {
      return { start: today.getTime() - 6 * day, end: today.getTime() + day, label: 'los últimos 7 días' };
    }
    if (q.includes('ayer')) {
      return { start: today.getTime() - day, end: today.getTime(), label: 'ayer' };
    }
    if (q.includes('hoy')) {
      return { start: today.getTime(), end: today.getTime() + day, label: 'hoy' };
    }
    if (q.includes('mes') || q.includes('mensual') || fallback === 'month') {
      const range = monthRange(monthKey(now));
      return { start: range.start, end: range.end, label: range.label };
    }
    return { start: today.getTime(), end: today.getTime() + day, label: 'hoy' };
  }

  function chatSalesSummary(data, range) {
    const sales = data.sales.filter(
      (sale) => sale.fecha >= range.start && sale.fecha < range.end && sale.estado !== 'anulada'
    );
    const saleIds = new Set(sales.map((sale) => sale.id));
    const items = data.items.filter((item) => saleIds.has(item.sale_id));
    const revenue = sales.reduce((sum, sale) => sum + (Number(sale.total) || 0), 0);
    let cost = 0;
    items.forEach((item) => {
      const qty = Number(item.cantidad) || 0;
      const product = productById(item.product_id);
      const unitCost = item.costo_unitario != null
        ? Number(item.costo_unitario) || 0
        : Number(product && product.costo) || 0;
      cost += unitCost * qty;
    });
    const profit = revenue - cost;
    return {
      sales,
      items,
      revenue,
      cost,
      profit,
      count: sales.length,
      margin: revenue > 0 ? (profit / revenue) * 100 : 0
    };
  }

  function chatFiado(range) {
    return state.receivables
      .filter((row) => row.created_at >= range.start && row.created_at < range.end)
      .reduce((sum, row) => {
        const value = row.monto_bs != null ? Number(row.monto_bs) : amountBs(row, 'monto');
        return sum + (Number(value) || 0);
      }, 0);
  }

  function chatDebtRows() {
    return state.receivables.filter((row) => Number(row.saldo) > 0.005);
  }

  function chatDebtTotal(rows) {
    return rows.reduce((sum, row) => sum + saldoBs(row), 0);
  }

  function chatTopProducts(data, range, limit = 5) {
    const sales = data.sales.filter(
      (sale) => sale.fecha >= range.start && sale.fecha < range.end && sale.estado !== 'anulada'
    );
    const saleIds = new Set(sales.map((sale) => sale.id));
    const byProduct = new Map();
    data.items.forEach((item) => {
      if (!saleIds.has(item.sale_id)) return;
      const qty = Number(item.cantidad) || 0;
      const revenue = item.subtotal != null
        ? Number(item.subtotal) || 0
        : qty * (Number(item.precio_unitario) || 0);
      const row = byProduct.get(item.product_id) || { productId: item.product_id, qty: 0, revenue: 0 };
      row.qty += qty;
      row.revenue += revenue;
      byProduct.set(item.product_id, row);
    });
    return Array.from(byProduct.values())
      .map((row) => ({ ...row, product: productById(row.productId) }))
      .sort((a, b) => b.qty - a.qty || b.revenue - a.revenue)
      .slice(0, limit);
  }

  function chatInventory() {
    const active = state.products.filter((product) => product.activo !== false);
    let value = 0;
    let retail = 0;
    active.forEach((product) => {
      const stock = Math.max(0, stockOf(product));
      value += (Number(product.costo) || 0) * stock;
      retail += priceBs(product) * stock;
    });
    return { count: active.length, value, retail };
  }

  function chatMermas(data, range) {
    const rows = data.movements.filter(
      (movement) => movement.tipo === 'merma' && movement.ts >= range.start && movement.ts < range.end
    );
    const cost = rows.reduce((sum, movement) => {
      const product = productById(movement.product_id);
      return sum + Math.abs(Number(movement.cantidad) || 0) * (Number(product && product.costo) || 0);
    }, 0);
    return { rows, cost };
  }

  function chatWelcome() {
    const aiReady = state.ai && state.ai.status && state.ai.status.configured;
    return [
      '¡Hola! Soy el asistente de la bodega.',
      aiReady
        ? 'Respondo con tus datos y con la IA conectada.'
        : 'Respondo con tus datos locales, sin internet.',
      '',
      'Puedo ayudarte con stock, precios, ventas, ganancias, fiados, inventario, mermas y tasa BCV.',
      'Prueba con una sugerencia o escribe tu pregunta.'
    ].join('\n');
  }

  function chatHelp() {
    return [
      'Puedo responder cosas como:',
      '• “¿Cuánto queda de arroz?”',
      '• “¿Qué está bajo de stock?”',
      '• “¿Cuánto vendí hoy?”',
      '• “Ganancia del mes”',
      '• “¿Quién me debe?”',
      '• “¿Cuánto cuesta el jamón?”',
      '• “Inventario”, “mermas”, “tasa BCV” o “clientes”.'
    ].join('\n');
  }

  function chatFallback() {
    return [
      'No entendí esa pregunta.',
      '',
      'Puedo ayudarte con stock, precios, ventas, ganancias, fiados, inventario, mermas, clientes y tasa BCV.',
      'Prueba: “¿cuánto queda de arroz?”, “ventas de hoy” o “¿quién me debe?”.'
    ].join('\n');
  }

  function chatProductPrice(product) {
    const unit = isWeighted(product) ? 'por kg' : `por ${product.unidad || 'unidad'}`;
    const lines = [
      `${product.nombre}`,
      `Precio: Bs ${money(priceBs(product))} ${unit} (≈ $ ${money(priceUsd(product))}).`
    ];
    if (product.precio_moneda === 'USD') lines.push('Anotado en USD; se cobra a la tasa del día.');
    return lines.join('\n');
  }

  function chatProductStock(product, matches) {
    const stock = stockOf(product);
    const min = Number(product.stock_minimo) || 0;
    const lines = [`${product.nombre}: ${chatQuantity(product, stock)} disponibles.`];
    if (stock <= 0) {
      lines.push('⚠ Agotado.');
    } else if (stock <= min) {
      lines.push(`⚠ En el umbral de alerta (mínimo ${chatQuantity(product, min)}).`);
    } else {
      lines.push(`Mínimo configurado: ${chatQuantity(product, min)}.`);
    }
    lines.push(`Precio: Bs ${money(priceBs(product))}${isWeighted(product) ? ' por kg' : ''}.`);
    if (matches && matches.length > 1) {
      lines.push(`También encontré: ${matches.slice(1, 4).map((row) => row.product.nombre).join(', ')}.`);
    }
    return lines.join('\n');
  }

  function chatProductSales(product, data, question) {
    const range = chatRange(question, 'month');
    const sales = data.sales.filter(
      (sale) => sale.fecha >= range.start && sale.fecha < range.end && sale.estado !== 'anulada'
    );
    const saleIds = new Set(sales.map((sale) => sale.id));
    const items = data.items.filter(
      (item) => item.sale_id && saleIds.has(item.sale_id) && item.product_id === product.id
    );
    const qty = items.reduce((sum, item) => sum + (Number(item.cantidad) || 0), 0);
    const revenue = items.reduce((sum, item) => {
      return sum + (item.subtotal != null
        ? Number(item.subtotal) || 0
        : (Number(item.cantidad) || 0) * (Number(item.precio_unitario) || 0));
    }, 0);
    const cost = items.reduce((sum, item) => {
      const unitCost = item.costo_unitario != null
        ? Number(item.costo_unitario) || 0
        : Number(product.costo) || 0;
      return sum + (Number(item.cantidad) || 0) * unitCost;
    }, 0);
    if (!items.length) return `No hay ventas de ${product.nombre} en ${range.label}.`;
    return [
      `Ventas de ${product.nombre} (${range.label}):`,
      `• Cantidad vendida: ${chatQuantity(product, qty)}`,
      `• Bs ${money(revenue)} en ventas`,
      `• Ganancia: Bs ${money(revenue - cost)}`
    ].join('\n');
  }

  function chatLowStock() {
    const low = state.products
      .filter((product) => product.activo !== false)
      .filter((product) => stockOf(product) <= (Number(product.stock_minimo) || 0))
      .sort((a, b) => (stockOf(a) - Number(a.stock_minimo || 0)) - (stockOf(b) - Number(b.stock_minimo || 0)));
    if (!low.length) return 'Todo el stock está por encima del umbral configurado. 👌';
    const lines = [`${low.length} producto(s) en alerta:`];
    low.slice(0, 6).forEach((product) => {
      lines.push(`• ${product.nombre}: ${chatQuantity(product, stockOf(product))} (mín. ${chatQuantity(product, Number(product.stock_minimo) || 0)})`);
    });
    if (low.length > 6) lines.push(`… y ${low.length - 6} más. Abre Productos → Catálogo para verlos todos.`);
    return lines.join('\n');
  }

  function chatDebtAnswer(customer) {
    const rows = chatDebtRows();
    const total = chatDebtTotal(rows);
    const usd = state.rate > 0 ? total / state.rate : 0;

    if (customer) {
      const own = rows.filter((row) => row.cliente_id === customer.id);
      if (!own.length) return `${customerName(customer)} no tiene deudas pendientes.`;
      const ownTotal = chatDebtTotal(own);
      const ownUsd = state.rate > 0 ? ownTotal / state.rate : 0;
      return [
        `${customerName(customer)} debe Bs ${money(ownTotal)} (≈ $ ${money(ownUsd)}).`,
        `${own.length} cuenta(s) pendiente(s).`
      ].join('\n');
    }

    if (!rows.length) return 'No hay fiados pendientes. Todo cobrado. 👌';
    const byCustomer = new Map();
    rows.forEach((row) => {
      const current = byCustomer.get(row.cliente_id) || 0;
      byCustomer.set(row.cliente_id, current + saldoBs(row));
    });
    const top = Array.from(byCustomer.entries())
      .map(([id, value]) => ({ customer: customerById(id), value }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);

    const lines = [
      `Fiados pendientes: Bs ${money(total)} (≈ $ ${money(usd)}) en ${rows.length} cuenta(s).`
    ];
    top.forEach((row) => {
      lines.push(`• ${row.customer ? customerName(row.customer) : 'Cliente eliminado'}: Bs ${money(row.value)}`);
    });
    return lines.join('\n');
  }

  function chatSalesAnswer(data, question) {
    const range = chatRange(question, 'today');
    const summary = chatSalesSummary(data, range);
    if (!summary.count) return chatNoSales(range);
    const ticket = summary.revenue / summary.count;
    const fiado = chatFiado(range);
    const lines = [
      `Ventas de ${range.label}: Bs ${money(summary.revenue)}`,
      `• ${summary.count} venta(s) · ticket promedio Bs ${money(ticket)}`
    ];
    if (fiado > 0.005) lines.push(`• Fiado: Bs ${money(fiado)}`);
    return lines.join('\n');
  }

  function chatProfitAnswer(data, question) {
    const range = chatRange(question, 'month');
    const summary = chatSalesSummary(data, range);
    if (!summary.count) return chatNoSales(range);
    const profitUsd = state.rate > 0 ? summary.profit / state.rate : 0;
    return [
      `Ganancia de ${range.label}:`,
      `• Ventas: Bs ${money(summary.revenue)}`,
      `• Costo de lo vendido: Bs ${money(summary.cost)}`,
      `• Ganancia bruta: Bs ${money(summary.profit)} (≈ $ ${money(profitUsd)})`,
      `• Margen: ${pctText(summary.margin)}`
    ].join('\n');
  }

  function chatTopAnswer(data, question) {
    const range = chatRange(question, 'month');
    const rows = chatTopProducts(data, range);
    if (!rows.length) return chatNoSales(range);
    const lines = [`Más vendidos de ${range.label}:`];
    rows.forEach((row, index) => {
      const product = row.product;
      const qty = product ? chatQuantity(product, row.qty) : qtyText(row.qty);
      lines.push(`${index + 1}. ${product ? product.nombre : 'Producto eliminado'}: ${qty} · Bs ${money(row.revenue)}`);
    });
    return lines.join('\n');
  }

  function chatInventoryAnswer() {
    const inventory = chatInventory();
    const low = state.products
      .filter((product) => product.activo !== false)
      .filter((product) => stockOf(product) <= (Number(product.stock_minimo) || 0)).length;
    return [
      `Inventario a costo: Bs ${money(inventory.value)}`,
      `• ${inventory.count} producto(s) activos`,
      `• Valor a precio de venta: Bs ${money(inventory.retail)}`,
      low ? `• ${low} producto(s) en alerta de stock` : '• Sin alertas de stock'
    ].join('\n');
  }

  function chatMermaAnswer(data, question) {
    const range = chatRange(question, 'month');
    const mermas = chatMermas(data, range);
    if (!mermas.rows.length) return `No hay mermas registradas en ${range.label}.`;
    return [
      `Mermas de ${range.label}: Bs ${money(mermas.cost)} a costo.`,
      `• ${mermas.rows.length} registro(s) de pérdida.`
    ].join('\n');
  }

  function chatCustomersAnswer() {
    const active = state.customers.filter((customer) => customer.activo !== false);
    const rows = chatDebtRows();
    const total = chatDebtTotal(rows);
    return [
      `Clientes: ${active.length} activo(s) de ${state.customers.length}.`,
      rows.length
        ? `• ${rows.length} cuenta(s) con deuda por Bs ${money(total)}.`
        : '• Sin deudas pendientes.'
    ].join('\n');
  }

  function chatCashAnswer(data, question) {
    const range = chatRange(question, 'today');
    const summary = chatSalesSummary(data, range);
    const fiado = chatFiado(range);
    const lines = [
      `Caja de ${range.label}: ${summary.count} venta(s) por Bs ${money(summary.revenue)}.`
    ];
    if (fiado > 0.005) lines.push(`• Fiado del periodo: Bs ${money(fiado)}`);
    lines.push('Para el cuadre por método de pago abre Cierre de caja.');
    return lines.join('\n');
  }

  function chatProductsAnswer(question) {
    const normalized = normalizeText(question);
    const active = state.products
      .filter((product) => product.activo !== false)
      .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));
    const categories = Array.from(new Set(active.map((product) => product.categoria).filter(Boolean)));
    const category = categories.find((value) => normalized.includes(normalizeText(value)));
    const list = category ? active.filter((product) => product.categoria === category) : active;
    if (!list.length) return 'No hay productos activos en esa categoría.';
    const names = list.slice(0, 8).map((product) => product.nombre);
    return [
      category ? `Productos de ${category} (${list.length}):` : `Tienes ${list.length} producto(s) activo(s):`,
      `• ${names.join(', ')}${list.length > 8 ? ', …' : ''}`,
      'Pregunta por uno para ver su stock y precio.'
    ].join('\n');
  }

  function chatRateAnswer() {
    const lines = [`Tasa: Bs ${rateText(state.rate)} por USD.`];
    if (state.rateInfo && state.rateInfo.fetchedAt) {
      const stamp = new Date(state.rateInfo.fetchedAt).toLocaleString('es-VE', {
        day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
      });
      lines.push(`Fuente: ${state.rateInfo.source || 'BCV'} · ${stamp}`);
    } else {
      lines.push('Fuente: tasa manual guardada en el equipo.');
    }
    return lines.join('\n');
  }

  function chatProductInfo(product, matches) {
    const lines = [
      product.nombre,
      `• Stock: ${chatQuantity(product, stockOf(product))}`,
      `• Precio: Bs ${money(priceBs(product))}${isWeighted(product) ? ' por kg' : ''} (≈ $ ${money(priceUsd(product))})`,
      `• Mínimo: ${chatQuantity(product, Number(product.stock_minimo) || 0)}`
    ];
    if (product.categoria) lines.push(`• Categoría: ${product.categoria}`);
    if (matches && matches.length > 1) {
      lines.push(`También encontré: ${matches.slice(1, 4).map((row) => row.product.nombre).join(', ')}.`);
    }
    return lines.join('\n');
  }

  async function loadAssistantData(force) {
    if (!force && state.chatData && Date.now() - state.chatDataAt < 8000) return state.chatData;
    const [sales, items, movements] = await Promise.all([
      DB.getAll('sales'),
      DB.getAll('sale_items'),
      DB.getAll('movements')
    ]);
    state.chatData = { sales, items, movements };
    state.chatDataAt = Date.now();
    return state.chatData;
  }

  async function answerLocally(question) {
    const q = normalizeText(question);
    if (!q) return chatFallback();

    const data = await loadAssistantData();
    const matches = findProducts(question);
    const product = matches[0] ? matches[0].product : null;
    const customer = findCustomer(question);

    // Coincidencia por palabra completa: evita que "inventario" active "venta".
    const has = (pattern) => pattern.test(q);

    if (has(/^(hola|buenas|buenos dias|buenas tardes|buenas noches|hey|saludos)\b/)) {
      return chatWelcome();
    }
    if (has(/\b(ayuda|que puedes|que sabes|como funciona|opciones|comandos|para que sirves)\b/)) {
      return chatHelp();
    }
    if (has(/\b(tasa|dolar|bcv)\b/)) {
      return chatRateAnswer();
    }
    if (product && has(/\b(precio|precios|cuesta|cuestan|vale|valen|sale|salen)\b/)) {
      return chatProductPrice(product);
    }
    if (product && has(/\b(stock|queda|quedan|hay|tengo|tiene|disponible|existencia|cantidad|falta)\b/)) {
      return chatProductStock(product, matches);
    }
    if (product && has(/\b(vendi|vendido|vendidos|venta|ventas|factur\w*)\b/)) {
      return chatProductSales(product, data, question);
    }
    if (has(/\b(stock bajo|bajo de stock|agotad\w*|reponer|critico|alerta|acabando|acabarse|sin stock)\b/)) {
      return chatLowStock();
    }
    if (has(/\b(debe|deben|deuda|deudas|fiado|fiados|por cobrar|me deben|cobrar|pendiente|pendientes)\b/)) {
      return chatDebtAnswer(customer);
    }
    if (has(/\b(ganancia|ganancias|gane|utilidad|margen|rentabilidad)\b/)) {
      return chatProfitAnswer(data, question);
    }
    if (has(/\b(mas vendido|se vende|top|estrella|salida|que se vendio|producto fuerte)\b/)) {
      return chatTopAnswer(data, question);
    }
    if (has(/\b(vendi|vendido|vendidos|venta|ventas|factur\w*|ingres\w*|cobr\w*|ticket)\b/)) {
      return chatSalesAnswer(data, question);
    }
    if (has(/\b(inventario|invertido|inversion|capital|mercancia|stock)\b/)) {
      return chatInventoryAnswer();
    }
    if (has(/\b(merma|mermas|perdida|perdidas|danad\w*|vencid\w*|robo)\b/)) {
      return chatMermaAnswer(data, question);
    }
    if (has(/\b(clientes|cliente)\b/)) {
      return chatCustomersAnswer();
    }
    if (has(/\b(caja|cierre|efectivo|dinero|neto)\b/)) {
      return chatCashAnswer(data, question);
    }
    if (has(/\b(productos|producto|catalogo|lista)\b/)) {
      return chatProductsAnswer(question);
    }
    if (product) {
      return chatProductInfo(product, matches);
    }
    if (/(precio|cuesta|vale)/.test(q)) {
      return 'Dime el nombre del producto y te digo su precio. Ejemplo: “¿cuánto cuesta el arroz?”.';
    }
    if (/(stock|queda|hay|disponible)/.test(q)) {
      return 'Dime el producto y te digo cuánto queda. Ejemplo: “¿cuánto queda de arroz?”.';
    }
    return chatFallback();
  }

  // ---------- Asistente con IA (a través de lan_server.py) ----------
  const AI_TTL = 60000;
  const AI_FALLBACK_PRESETS = {
    openai: { base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    deepseek: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    gemini: { base_url: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.0-flash' },
    groq: { base_url: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
    openrouter: { base_url: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' }
  };

  async function aiToken() {
    if (window.Sync && Sync.lanToken) return Sync.lanToken;
    try {
      const saved = await DB.getMeta('lan_token');
      if (saved) return saved;
    } catch (error) {
      // Sin token guardado: la app no usa lan_server.py.
    }
    return '';
  }

  async function aiRequest(path, options = {}) {
    const token = await aiToken();
    if (!token) throw new Error('Servidor LAN no disponible');
    const response = await fetch(path, {
      method: options.method || 'GET',
      headers: Object.assign(
        { Accept: 'application/json', 'X-Sync-Token': token },
        options.body ? { 'Content-Type': 'application/json' } : {}
      ),
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`);
    return data;
  }

  async function refreshAiStatus(force) {
    const now = Date.now();
    if (!force && state.ai && now - (state.ai.at || 0) < AI_TTL) return state.ai.status;
    let status = null;
    try {
      status = await aiRequest('/api/ai/status');
    } catch (error) {
      status = null;
    }
    state.ai = { status, at: now };
    return status;
  }

  function aiStatusText(status) {
    if (status && status.configured) {
      return `<span class="ai-dot on"></span> IA conectada · ${esc(status.model || 'modelo')}`;
    }
    if (status && status.key_locked) {
      return '<span class="ai-dot warn"></span> IA bloqueada · vuelve a guardar la clave';
    }
    return '<span class="ai-dot"></span> Respuestas locales · IA sin configurar';
  }

  function updateAiStatusLine(status) {
    const el = document.getElementById('ai-status');
    if (el) el.innerHTML = aiStatusText(status);
  }

  /** El saludo inicial cambia según haya IA o no. */
  function refreshWelcome() {
    if (!state.chat.length) return;
    const first = state.chat[0];
    if (!first || first.role !== 'bot' || !/^¡Hola! Soy el asistente de la bodega\./.test(first.text)) return;
    first.text = chatWelcome();
    renderChat();
  }

  function summaryForAi(summary) {
    return {
      ventas_bs: Number(summary.revenue.toFixed(2)),
      ganancia_bs: Number(summary.profit.toFixed(2)),
      tickets: summary.count,
      ticket_promedio_bs: summary.count ? Number((summary.revenue / summary.count).toFixed(2)) : 0
    };
  }

  /** Resumen compacto: la IA no recibe la base completa, solo lo necesario. */
  function aiContext(data) {
    const today = chatSalesSummary(data, chatRange('hoy', 'today'));
    const month = chatSalesSummary(data, chatRange('mes', 'month'));
    const low = state.products
      .filter((product) => product.activo !== false)
      .filter((product) => stockOf(product) <= (Number(product.stock_minimo) || 0))
      .sort((a, b) => stockOf(a) - stockOf(b))
      .slice(0, 10)
      .map((product) => ({
        nombre: product.nombre,
        stock: Number(stockOf(product).toFixed(3)),
        minimo: Number(product.stock_minimo) || 0,
        precio_bs: Number(priceBs(product).toFixed(2))
      }));

    const top = chatTopProducts(data, chatRange('mes', 'month'), 5).map((row) => ({
      nombre: row.product ? row.product.nombre : 'Producto eliminado',
      cantidad: Number(Number(row.qty).toFixed(3)),
      ventas_bs: Number(Number(row.revenue).toFixed(2))
    }));

    const debtRows = chatDebtRows();
    const debtTotal = chatDebtTotal(debtRows);
    const byCustomer = new Map();
    debtRows.forEach((row) => {
      byCustomer.set(row.cliente_id, (byCustomer.get(row.cliente_id) || 0) + saldoBs(row));
    });
    const debtors = Array.from(byCustomer.entries())
      .map(([id, value]) => ({
        cliente: customerById(id) ? customerName(customerById(id)) : 'Cliente eliminado',
        debe_bs: Number(Number(value).toFixed(2))
      }))
      .sort((a, b) => b.debe_bs - a.debe_bs)
      .slice(0, 6);

    return {
      negocio: (state.issuer && state.issuer.razon_social) || 'Bodegas',
      moneda: 'bolívares (Bs)',
      tasa_bcv_bs_por_usd: Number(state.rate) || 0,
      productos_activos: state.products.filter((product) => product.activo !== false).length,
      clientes: state.customers.length,
      hoy: summaryForAi(today),
      mes: summaryForAi(month),
      stock_bajo: low,
      fiados: {
        total_bs: Number(debtTotal.toFixed(2)),
        cuentas: debtRows.length,
        top_deudores: debtors
      },
      mas_vendidos_mes: top
    };
  }

  function aiSystemPrompt(context) {
    return [
      `Eres el asistente de "${context.negocio}", una bodega en Venezuela.`,
      'Respondes en español claro y breve (máximo 120 palabras), con montos en bolívares.',
      'Usa SOLO el contexto para cifras de ventas, stock y deudas. Si falta un dato, dilo y sugiere dónde consultarlo.',
      'No inventes productos, ventas, clientes ni deudas. No prometas acciones que no puedes ejecutar.',
      'Puedes dar consejos prácticos de inventario, precios y cobranza.',
      '',
      'CONTEXTO ACTUAL (JSON):',
      JSON.stringify(context)
    ].join('\n');
  }

  async function askAI(question) {
    const status = await refreshAiStatus();
    if (!status || !status.configured) throw new Error('IA no configurada');

    const data = await loadAssistantData();
    const context = aiContext(data);
    const history = state.chat
      .filter((message) => !message.typing)
      .slice(0, -1)
      .slice(-6)
      .map((message) => ({
        role: message.role === 'user' ? 'user' : 'assistant',
        content: String(message.text || '').slice(0, 800)
      }))
      .filter((message) => message.content);

    const result = await aiRequest('/api/ai', {
      method: 'POST',
      body: {
        messages: [
          { role: 'system', content: aiSystemPrompt(context) },
          ...history,
          { role: 'user', content: question }
        ]
      }
    });
    if (!result || !result.reply) throw new Error('Respuesta vacía de la IA');
    return String(result.reply);
  }

  async function answerQuestion(question) {
    const q = normalizeText(question);
    if (!q) return chatFallback();

    // Saludos y ayuda se resuelven al instante, sin gastar tokens.
    const has = (pattern) => pattern.test(q);
    if (
      has(/^(hola|buenas|buenos dias|buenas tardes|buenas noches|hey|saludos)\b/) ||
      has(/\b(ayuda|que puedes|que sabes|como funciona|opciones|comandos|para que sirves)\b/) ||
      has(/\b(tasa|dolar|bcv)\b/)
    ) {
      return answerLocally(question);
    }

    try {
      const status = await refreshAiStatus();
      if (status && status.configured) return await askAI(question);
    } catch (error) {
      if (window.console) console.warn('IA:', error);
    }
    return answerLocally(question);
  }

  function aiPresets() {
    const server = state.ai && state.ai.status && state.ai.status.presets;
    return Object.assign({}, AI_FALLBACK_PRESETS, server || {});
  }

  function applyAiPreset(name) {
    const preset = aiPresets()[name];
    const base = document.getElementById('ai-base-url');
    const model = document.getElementById('ai-model');
    if (!preset) return;
    if (base) base.value = preset.base_url;
    if (model) model.value = preset.model;
  }

  function aiConfigHtml(status) {
    const presets = aiPresets();
    const current = status || {};
    const isLocal = ['localhost', '127.0.0.1', '::1'].includes(location.hostname);

    if (!status) {
      return `
        <div class="fiscal-warning">
          <strong>Conecta el servidor de Bodegas</strong>
          <p>La IA pasa por <code>lan_server.py</code> para que la clave no viaje al navegador. Abre la app desde <strong>http://localhost:8787</strong> en la PC para configurarla.</p>
          <p>En la PC: <code>python3 lan_server.py</code></p>
        </div>`;
    }

    if (!isLocal) {
      return `
        <div class="fiscal-warning">
          <strong>Configura la IA desde la computadora</strong>
          <p>Abre <strong>http://localhost:8787</strong> en la PC y entra al Asistente → IA. La clave se guarda en el servidor, nunca en el móvil.</p>
        </div>`;
    }

    const provider = current.provider === 'custom' || presets[current.provider] ? current.provider : 'openai';
    const baseUrl = current.base_url || (presets[provider] ? presets[provider].base_url : '');
    const model = current.model || (presets[provider] ? presets[provider].model : '');
    const hint = current.key_hint ? `Guardada (${esc(current.key_hint)})` : '';
    const locked = current.key_locked
      ? `
        <div class="fiscal-warning">
          <strong>La clave guardada no se pudo descifrar</strong>
          <p>Puede que se haya movido la carpeta de datos a otro equipo o cambiado la clave maestra. Vuelve a escribir la clave y guarda.</p>
        </div>`
      : '';

    return `
      <form id="ai-config-form" class="fiscal-form ai-form" autocomplete="off">
        <div class="fiscal-warning">
          <strong>Conecta el asistente a un proveedor de IA</strong>
          <p>La clave se guarda <strong>cifrada</strong> en este equipo; el navegador solo recibe los últimos 4 caracteres y viaja al proveedor únicamente en cada pregunta.</p>
        </div>
        ${locked}
        <div class="form-grid">
          <label>Proveedor
            <select name="provider" id="ai-provider">
              <option value="openai" ${provider === 'openai' ? 'selected' : ''}>OpenAI</option>
              <option value="deepseek" ${provider === 'deepseek' ? 'selected' : ''}>DeepSeek</option>
              <option value="gemini" ${provider === 'gemini' ? 'selected' : ''}>Google Gemini</option>
              <option value="groq" ${provider === 'groq' ? 'selected' : ''}>Groq</option>
              <option value="openrouter" ${provider === 'openrouter' ? 'selected' : ''}>OpenRouter</option>
              <option value="custom" ${provider === 'custom' ? 'selected' : ''}>Otro (compatible OpenAI)</option>
            </select>
          </label>
          <label>Modelo<input name="model" id="ai-model" required value="${esc(model)}" placeholder="gpt-4o-mini" /></label>
          <label class="span-2">URL base<input name="base_url" id="ai-base-url" value="${esc(baseUrl)}" placeholder="https://api.openai.com/v1" /></label>
          <label class="span-2">Clave API<input name="api_key" id="ai-key" type="password" placeholder="${hint ? esc(hint) : 'sk-…'}" autocomplete="new-password" /></label>
        </div>
        <p class="muted small">Si dejas la clave vacía, se conserva la que ya estaba guardada.</p>
        <div class="ai-actions">
          <button class="btn primary" type="submit">Guardar</button>
          <button class="btn ghost" type="button" data-ai-test>Probar conexión</button>
        </div>
        <p class="muted small" id="ai-test-result"></p>
      </form>`;
  }

  async function openAiConfig() {
    const status = await refreshAiStatus(false);
    openModal('Asistente de IA', aiConfigHtml(status));
  }

  async function saveAiConfig(form) {
    const payload = {
      provider: form.elements.provider.value,
      base_url: form.elements.base_url.value,
      model: form.elements.model.value,
      api_key: form.elements.api_key.value
    };
    try {
      const status = await aiRequest('/api/ai/config', { method: 'POST', body: payload });
      state.ai = { status, at: Date.now() };
      toast(status.configured ? 'IA conectada' : 'Configuración guardada');
      openAssistant();
    } catch (error) {
      toast(error && error.message ? error.message : 'No se pudo guardar la IA');
    }
  }

  async function testAiConnection() {
    const out = document.getElementById('ai-test-result');
    if (out) out.textContent = 'Probando…';
    try {
      const result = await aiRequest('/api/ai', {
        method: 'POST',
        body: { messages: [{ role: 'user', content: 'Responde solo: OK' }] }
      });
      if (out) out.textContent = `Funciona · ${String(result.reply || '').slice(0, 90)}`;
    } catch (error) {
      if (out) out.textContent = `Error: ${error && error.message ? error.message : 'sin respuesta'}`;
    }
  }

  function chatMessageHtml(message) {
    const role = message.role === 'user' ? 'user' : 'bot';
    return `<div class="chat-msg ${role}${message.typing ? ' typing' : ''}"><div class="chat-bubble">${esc(message.text)}</div></div>`;
  }

  function renderChat() {
    const log = $('#chat-log');
    if (!log) return;
    log.innerHTML = state.chat.map(chatMessageHtml).join('');
    log.scrollTop = log.scrollHeight;
  }

  function assistantHtml() {
    const suggestions = [
      '¿Qué está bajo de stock?',
      'Ventas de hoy',
      'Ganancia del mes',
      '¿Quién me debe?',
      'Tasa BCV',
      'Inventario'
    ];
    const status = state.ai && state.ai.status;
    return `
      <div class="assistant">
        <div class="assistant-head">
          <span class="ai-status" id="ai-status">${aiStatusText(status)}</span>
          <div class="assistant-head-actions">
            <button class="btn ghost small" type="button" data-ai-config>IA</button>
            <button class="btn ghost small" type="button" data-chat-clear>Limpiar</button>
          </div>
        </div>
        <div id="chat-log" class="chat-log" role="log" aria-live="polite" aria-label="Conversación con el asistente"></div>
        <div class="chat-suggestions">
          ${suggestions.map((text) => `<button class="chat-chip" type="button" data-chat-q="${esc(text)}">${esc(text)}</button>`).join('')}
        </div>
        <form id="chat-form" class="chat-form" autocomplete="off">
          <input id="chat-input" name="pregunta" placeholder="Pregunta sobre stock, ventas, fiados…" maxlength="160" aria-label="Pregunta para el asistente" />
          <button class="btn primary" type="submit">Enviar</button>
        </form>
      </div>`;
  }

  async function sendChat(forcedQuestion) {
    if (state.chatBusy) return;
    const input = $('#chat-input');
    const question = String(forcedQuestion != null ? forcedQuestion : (input ? input.value : '')).trim();
    if (!question) return;

    state.chat.push({ role: 'user', text: question });
    if (input) input.value = '';
    state.chatBusy = true;
    const typing = { role: 'bot', text: 'Escribiendo…', typing: true };
    state.chat.push(typing);
    renderChat();

    try {
      const answer = await answerQuestion(question);
      const index = state.chat.indexOf(typing);
      if (index >= 0) state.chat[index] = { role: 'bot', text: answer };
      else state.chat.push({ role: 'bot', text: answer });
    } catch (error) {
      const index = state.chat.indexOf(typing);
      const text = 'No pude consultar los datos. Intenta de nuevo.';
      if (index >= 0) state.chat[index] = { role: 'bot', text };
      else state.chat.push({ role: 'bot', text });
    } finally {
      state.chatBusy = false;
      renderChat();
      if (input) input.focus();
    }
  }

  function openAssistant() {
    if (!state.chat.length) state.chat.push({ role: 'bot', text: chatWelcome() });
    openModal('Asistente', assistantHtml());
    renderChat();
    const input = $('#chat-input');
    if (input) input.focus();
    loadAssistantData(true).catch(() => {});
    refreshAiStatus(true)
      .then((status) => {
        updateAiStatusLine(status);
        refreshWelcome();
      })
      .catch(() => {});
  }

  // ---------- Sincronización LAN ----------
  function qrSvg(text) {
    try {
      if (typeof qrcode !== 'function') return '';
      const qr = qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    } catch (error) {
      return '';
    }
  }

  function lanAddressText(url) {
    try {
      return new URL(url).origin;
    } catch (error) {
      return url;
    }
  }

  function openSync() {
    openModal('Sincronizar PC y móvil', '<p class="muted">Buscando el servidor local…</p>');
    renderSyncPanel().catch((error) => {
      console.error('Sincronizar:', error);
      const body = $('#modal-body');
      if (body) body.innerHTML = '<p class="muted">No se pudo consultar el servidor local.</p>';
    });
  }

  async function syncQrHtml(url) {
    const svg = qrSvg(url);
    return `
      <div class="sync-qr">${svg || '<p class="muted">No se pudo dibujar el QR.</p>'}</div>
      <p class="sync-url"><strong>Dirección:</strong> <span>${esc(url)}</span></p>
      <p class="sync-note">Abre esa dirección en el móvil, en la misma red WiFi. La PC debe quedar encendida con el servidor abierto.</p>
      <div class="sync-actions">
        <button class="btn ghost" type="button" data-sync-action="copy">Copiar dirección</button>
        <button class="btn ghost" type="button" data-sync-action="reload">Actualizar QR</button>
      </div>`;
  }

  async function renderSyncPanel() {
    const body = $('#modal-body');
    if (!body) return;

    if (Sync.lanUrl) {
      const pending = await Sync.pendingCount();
      const stateText = Sync.connected ? 'Conectado a la PC' : 'Reconectando…';
      body.innerHTML = `
        <div class="sync-panel">
          <div class="sync-badge ${Sync.connected ? 'ok' : 'warn'}">${esc(stateText)}</div>
          <p class="sync-url"><strong>Servidor:</strong> <span>${esc(lanAddressText(Sync.lanUrl))}</span></p>
          <p class="muted small">${pending ? `${pending} operación(es) por enviar.` : 'Todos los cambios están sincronizados.'}</p>
          <p class="sync-note">Los cambios se reflejan en el otro equipo en 1–2 segundos. Si se cae la WiFi, cada equipo sigue trabajando y sincroniza al volver.</p>
          <div class="sync-actions">
            <button class="btn" type="button" data-sync-action="retry">Reintentar ahora</button>
            <button class="btn ghost" type="button" data-sync-action="show-qr">Ver QR para otro móvil</button>
            <button class="btn ghost" type="button" data-sync-action="pull">Recargar desde la PC</button>
            <button class="btn ghost danger" type="button" data-sync-action="disconnect">Desconectar</button>
          </div>
        </div>`;
      return;
    }

    // Si la app la sirve el servidor LAN, la PC muestra el QR para emparejar.
    let session = null;
    try {
      const response = await fetch('/api/session', { headers: { Accept: 'application/json' } });
      if (response.ok) session = await response.json();
    } catch (error) {
      // Sin servidor LAN: se muestran las instrucciones.
    }

    if (session && session.url) {
      state.syncUrl = session.url;
      body.innerHTML = `
        <div class="sync-panel">
          <p>Escanea este código con el móvil:</p>
          ${await syncQrHtml(session.url)}
        </div>`;
      return;
    }

    const isHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname);
    body.innerHTML = isHost
      ? `
      <div class="sync-panel">
        <p>Para sincronizar en tiempo real, abre la app desde el servidor LAN de la PC.</p>
        <pre class="sync-code">python3 lan_server.py</pre>
        <p>Luego abre <strong>http://localhost:8787</strong> en la PC y pulsa <strong>Sincronizar</strong> para ver el QR.</p>
        <p class="sync-note">Abrir la app con <code>serve.py</code> o como archivo suelto no activa la sincronización. El servidor LAN guarda una copia central y reparte los cambios por WiFi.</p>
        <div class="sync-actions">
          <button class="btn ghost" type="button" data-sync-action="reload">Ya lo abrí, reintentar</button>
        </div>
      </div>`
      : `
      <div class="sync-panel">
        <p>Este equipo no está emparejado con la PC.</p>
        <p>Abre la app en la PC, pulsa <strong>Sincronizar</strong> y escanea el QR desde este móvil. Ambos deben estar en la misma red WiFi.</p>
        <p class="sync-note">Si ya escaneaste el QR y no conecta, revisa que la PC siga encendida y con el servidor abierto.</p>
        <div class="sync-actions">
          <button class="btn ghost" type="button" data-sync-action="reload">Reintentar</button>
        </div>
      </div>`;
  }

  async function handleSyncAction(action) {
    if (action === 'copy') {
      if (!state.syncUrl) return;
      try {
        await navigator.clipboard.writeText(state.syncUrl);
        toast('Dirección copiada');
      } catch (error) {
        toast('Copia manual: ' + state.syncUrl);
      }
      return;
    }

    if (action === 'retry') {
      Sync.retry();
      await renderSyncPanel();
      toast('Buscando la PC…');
      return;
    }

    if (action === 'reload') {
      await renderSyncPanel();
      return;
    }

    if (action === 'show-qr') {
      const response = await fetch('/api/session', { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        toast('Abre el QR desde la PC');
        return;
      }
      const session = await response.json();
      if (!session.url) {
        toast('El servidor no entregó una dirección');
        return;
      }
      state.syncUrl = session.url;
      const body = $('#modal-body');
      if (body) {
        body.innerHTML = `<div class="sync-panel"><p>Escanea este código con el otro móvil:</p>${await syncQrHtml(session.url)}</div>`;
      }
      return;
    }

    if (action === 'pull') {
      if (!window.confirm('Se reemplazarán los datos de este equipo con los de la PC. ¿Continuar?')) return;
      await Sync.resetLocalFromServer();
      state.cart.clear();
      state.fiado = 0;
      await refreshState();
      renderAll();
      await renderSyncPanel();
      toast('Datos recargados desde la PC');
      return;
    }

    if (action === 'disconnect') {
      if (!window.confirm('¿Desconectar este equipo de la sincronización LAN?')) return;
      await Sync.disconnectLan();
      await renderSyncPanel();
      toast('Sincronización LAN desconectada');
    }
  }

  // ---------- Tasa BCV ----------
  function updateRateUi() {
    const input = $('#rate-input');
    if (input && document.activeElement !== input) input.value = state.rate;

    const status = $('#rate-status');
    if (!status) return;
    if (!state.rateInfo) {
      status.textContent = 'manual';
      return;
    }
    const stamp = new Date(state.rateInfo.fetchedAt).toLocaleString('es-VE', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
    });
    status.textContent = `${state.rateInfo.source} · ${stamp}`;
  }

  async function loadCachedRate() {
    const cached = Number(await DB.getMeta('rate_usd'));
    if (cached > 0) state.rate = cached;
    state.rateInfo = (await DB.getMeta('rate_info')) || null;
  }

  async function saveRateMeta(rate, info) {
    const now = Date.now();
    const rows = [
      { key: 'rate_usd', value: rate, updated_at: now },
      { key: 'rate_info', value: info, updated_at: now }
    ];
    await DB.transaction(['meta', 'outbox'], 'readwrite', (tx) => {
      rows.forEach((row) => {
        tx.objectStore('meta').put(row);
        tx.objectStore('outbox').put(makeOutbox('meta', { meta: row }));
      });
    });
    Sync.flush();
  }

  async function fetchBcvRate(options) {
    const opts = options || {};
    try {
      const response = await fetch(BCV_API, { headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      const rate = Number(data.promedio ?? data.venta);
      if (!(rate > 0)) throw new Error('Tasa inválida');

      state.rate = rate;
      state.rateInfo = {
        source: 'BCV',
        fetchedAt: Date.now(),
        apiUpdatedAt: data.fechaActualizacion || null
      };
      await saveRateMeta(rate, state.rateInfo);

      updateRateUi();
      renderAll();
      if (!opts.silent) toast('Tasa BCV: Bs ' + rateText(rate));
      return rate;
    } catch (error) {
      if (!opts.silent) toast('No se pudo consultar el BCV. Se mantiene la tasa actual.');
      updateRateUi();
      return null;
    }
  }

  async function setManualRate(value) {
    const rate = Number(value);
    if (!(rate > 0)) return false;
    state.rate = rate;
    state.rateInfo = { source: 'Manual', fetchedAt: Date.now() };
    await saveRateMeta(rate, state.rateInfo);
    updateRateUi();
    renderAll();
    return true;
  }

  // ---------- Clientes ----------
  function renderCustomerSelect() {
    const select = $('#cliente-select');
    if (!select) return;

    const current = state.selectedCustomerId;
    const options = ['<option value="">Consumidor final</option>'].concat(
      state.customers
        .filter((c) => c.activo !== false)
        .sort((a, b) => customerName(a).localeCompare(customerName(b), 'es'))
        .map((c) => {
          const debt = customerDebt(c.id);
          const suffix = debt > 0.005 ? ` · debe Bs ${money(debt)}` : '';
          return `<option value="${esc(c.id)}">${esc(customerName(c))}${esc(suffix)}</option>`;
        })
    );

    select.innerHTML = options.join('');
    const currentCustomer = customerById(current);
    if (current && currentCustomer && currentCustomer.activo !== false) {
      select.value = current;
    } else {
      state.selectedCustomerId = '';
      select.value = '';
    }

    const hint = $('#customer-hint');
    if (hint) {
      const customer = customerById(state.selectedCustomerId);
      hint.textContent = customer
        ? `${customerName(customer)}${customer.cedula ? ' · ' + customer.cedula : ''}`
        : 'Consumidor final · sin fiado';
      hint.classList.toggle('warn', !customer && state.fiado > 0.005);
    }
  }

  // ---------- Render ----------
  function renderProducts() {
    const term = state.search.trim().toLowerCase();
    const list = state.products
      .filter((p) => p.activo !== false)
      .filter((p) => {
        if (!term) return true;
        return [p.nombre, p.sku, p.barcode, p.categoria]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(term));
      })
      .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'));

    const container = $('#products');
    container.innerHTML = list.map((p) => {
      const stock = stockOf(p);
      const low = stock <= Number(p.stock_minimo || 0);
      const out = stock <= 0;
      const weighted = isWeighted(p);
      return `
        <article class="card${out ? ' out' : ''}${weighted ? ' weighted' : ''}" data-id="${esc(p.id)}" role="button" tabindex="0">
          ${productThumbHtml(p)}
          <div class="name">${esc(p.nombre)}${weighted ? ' <span class="tag-weight">peso</span>' : ''}</div>
          <div class="cat">${esc(p.categoria || 'Sin categoría')} · ${weighted ? 'por kg' : esc(p.unidad)}</div>
          <div class="row">
            <span class="price">Bs ${money(priceBs(p))}${weighted ? '<span class="per-unit">/kg</span>' : ''}</span>
            <span class="stock${low ? ' low' : ''}">${esc(quantityText(p, stock))}</span>
          </div>
          <div class="subprice">$ ${money(priceUsd(p))}${weighted ? ' /kg' : ''}${p.precio_moneda === 'USD' ? ' · precio en USD' : ''}</div>
        </article>`;
    }).join('') || '<p class="empty">Sin resultados.</p>';

    $('#product-count').textContent = `${list.length} producto(s)`;
    renderStockAlert();
  }

  /** Aviso persistente arriba del catálogo con los productos bajo su umbral. */
  function renderStockAlert() {
    const el = $('#stock-alert');
    if (!el) return;
    const low = lowStockList();
    if (!low.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const names = low
      .slice(0, 3)
      .map((row) => `${row.product.nombre} (${quantityText(row.product, row.stock)})`)
      .join(' · ');
    el.hidden = false;
    el.innerHTML = `
      <span class="stock-alert-title">⚠ ${low.length} producto(s) en alerta</span>
      <span class="stock-alert-detail">${esc(names)}${low.length > 3 ? ` · +${low.length - 3}` : ''}</span>`;
  }

  function renderCart() {
    const container = $('#cart-lines');

    if (state.cart.size === 0) {
      container.innerHTML = `<div class="empty-state">
        <svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="9" cy="20" r="1.4"></circle>
          <circle cx="18" cy="20" r="1.4"></circle>
          <path d="M2 3h2.2l2.3 11.2a1.6 1.6 0 0 0 1.6 1.3h8.7a1.6 1.6 0 0 0 1.6-1.3L20 7H5.2"></path>
        </svg>
        <p>Toca un producto o busca por código para empezar.</p>
      </div>`;
    } else {
      container.innerHTML = Array.from(state.cart.values()).map((line) => {
        const unit = priceBs(line.product);
        const subtotal = line.qty * unit;
        const weighted = isWeighted(line.product);
        const qtyValue = weighted ? Math.round(line.qty * 1000) : line.qty;
        const thumb = productThumbHtml(line.product, 'line-thumb', false);
        return `
          <div class="line${weighted ? ' weighted' : ''}${thumb ? ' has-thumb' : ''}" data-id="${esc(line.product.id)}">
            ${thumb}
            <div class="info">
              <div class="name">${esc(line.product.nombre)}</div>
              <div class="unit">Bs ${money(unit)} ${weighted ? 'por kg' : '· ' + esc(line.product.unidad)}</div>
              <div class="sub">Bs ${money(subtotal)}${weighted ? ` <span class="weight-note">· ${weightText(line.qty)}</span>` : ''}</div>
            </div>
            <div class="ops">
              <button class="icon-btn" data-act="dec" type="button" aria-label="${weighted ? 'Restar 100 gramos' : 'Quitar uno'}" title="${weighted ? 'Restar 100 g' : 'Quitar uno'}">−</button>
              <span class="qty-wrap">
                <input class="qty${weighted ? ' has-unit' : ''}" type="number" min="1" step="1" value="${qtyValue}" inputmode="decimal" aria-label="${weighted ? 'Peso en gramos' : 'Cantidad'}" />
                ${weighted ? '<span class="qty-unit">g</span>' : ''}
              </span>
              <button class="icon-btn" data-act="inc" type="button" aria-label="${weighted ? 'Sumar 100 gramos' : 'Agregar uno'}" title="${weighted ? 'Sumar 100 g' : 'Agregar uno'}">+</button>
              <button class="icon-btn del" data-act="del" type="button" aria-label="Eliminar">✕</button>
            </div>
          </div>`;
      }).join('');
    }

    const total = cartTotal();
    $('#total-bs').textContent = money(total);
    $('#total-usd').textContent = money(total / state.rate);
    renderMiniCart();
  }

  /** Barra flotante de móvil: resumen de la venta en curso. */
  function renderMiniCart() {
    const btn = $('#mini-cart');
    if (!btn) return;
    const count = state.cart.size;
    if (count === 0) {
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    $('#mini-cart-count').textContent = `${count} artículo${count === 1 ? '' : 's'}`;
    $('#mini-cart-total').textContent = `Bs ${money(cartTotal())}`;
  }

  function bumpMiniCart() {
    const btn = $('#mini-cart');
    if (!btn || btn.hidden) return;
    btn.classList.remove('bump');
    void btn.offsetWidth;
    btn.classList.add('bump');
  }

  function renderPayments() {
    const list = $('#pay-list');
    list.innerHTML = state.payments.map((payment, index) => `
      <li>
        <span>${esc(METHOD_LABELS[payment.method] || payment.method)}${payment.ref ? ' · ' + esc(payment.ref) : ''}</span>
        <span>${payment.currency === 'USD' ? 'USD ' : 'Bs '}${money(payment.amount)}
          <button class="rm" data-index="${index}" type="button" aria-label="Quitar pago">✕</button>
        </span>
      </li>`).join('');

    $('#paid-bs').textContent = money(cashPaidBs());
    $('#change-bs').textContent = money(changeBs());

    const total = cartTotal();
    const shortfall = Math.max(0, total - coveredBs());
    const shortfallRow = $('#shortfall-row');
    if (shortfallRow) {
      const show = state.cart.size > 0 && total > 0 && shortfall > 0.005;
      shortfallRow.hidden = !show;
      const value = $('#shortfall-bs');
      if (value) value.textContent = money(shortfall);
    }

    const fiadoValue = state.fiadoCurrency === 'USD' ? state.fiado / state.rate : state.fiado;
    $('#fiado-bs').textContent = state.fiado > 0.005
      ? `${currencyLabel(state.fiadoCurrency)} ${money(fiadoValue)}`
      : '0,00';

    const fiadoSelect = $('#fiado-currency');
    if (fiadoSelect) fiadoSelect.value = state.fiadoCurrency;

    const fiadoBtn = $('#btn-fiado');
    if (fiadoBtn) {
      fiadoBtn.textContent = state.fiado > 0 ? 'Quitar fiado' : 'Fiar saldo restante';
      fiadoBtn.disabled = state.cart.size === 0;
    }
  }

  function renderTotalsAndButton() {
    const total = cartTotal();
    const covered = coveredBs();
    const needsCustomer = state.fiado > 0 && !customerById(state.selectedCustomerId);
    $('#btn-checkout').disabled = !(
      state.issuer &&
      total > 0 &&
      state.cart.size > 0 &&
      covered + 0.005 >= total &&
      !needsCustomer
    );
  }

  function clampFiado() {
    if (state.cart.size === 0) {
      state.fiado = 0;
      return;
    }
    const remaining = Math.max(0, cartTotal() - cashPaidBs());
    if (state.fiado > remaining + 0.005) state.fiado = remaining;
  }

  function renderAll() {
    clampFiado();
    renderCustomerSelect();
    renderProducts();
    renderCart();
    renderPayments();
    renderTotalsAndButton();
  }

  // ---------- Carrito ----------
  async function recalcStock() {
    state.stock = await DB.stockByProduct();
  }

  async function refreshState() {
    const [products, customers, receivables, issuer, serie] = await Promise.all([
      DB.getAll('products'),
      DB.getAll('customers'),
      DB.getAll('receivables'),
      Fiscal.getIssuer(),
      Fiscal.getSerie()
    ]);
    state.products = products;
    state.customers = customers;
    state.receivables = receivables;
    state.issuer = issuer;
    state.serie = serie;
    state.chatData = null;
    await recalcStock();
    renderBusinessName();
    renderCustomerSelect();
  }

  function addToCart(product) {
    if (stockOf(product) <= 0) {
      toast('Sin stock disponible');
      return;
    }
    if (isWeighted(product)) {
      openWeightModal(product);
      return;
    }
    const existing = state.cart.get(product.id);
    const nextQty = (existing ? existing.qty : 0) + 1;
    if (nextQty > stockOf(product)) {
      toast('No hay suficiente stock');
      return;
    }
    state.cart.set(product.id, { product, qty: nextQty });
    renderAll();
    toast(`${product.nombre} · Bs ${money(priceBs(product) * nextQty)}`);
    bumpMiniCart();
    const card = document.querySelector(`#products .card[data-id="${product.id}"]`);
    if (card) {
      card.classList.remove('added');
      void card.offsetWidth;
      card.classList.add('added');
    }
  }

  function setQty(productId, qty) {
    const line = state.cart.get(productId);
    if (!line) return;
    const max = stockOf(line.product);
    const weighted = isWeighted(line.product);
    let next = Math.min(Math.max(Number(qty) || 0, 0.001), max);
    if (weighted) next = roundKg(next);
    line.qty = next;
    renderAll();
  }

  /** Peso en kilogramos redondeado a gramos. */
  function roundKg(value) {
    return Math.round((Number(value) || 0) * 1000) / 1000;
  }

  // ---------- Charcutería por peso ----------
  function openWeightModal(product) {
    const line = state.cart.get(product.id);
    const grams = line ? Math.round(line.qty * 1000) : 0;
    openModal(`Pesar · ${product.nombre}`, `
      <form id="weight-form" class="weight-form" autocomplete="off">
        <input type="hidden" name="product_id" value="${esc(product.id)}" />
        <div class="weight-head">
          <div>
            <div class="muted small">Precio por kg</div>
            <strong>Bs ${money(priceBs(product))}</strong>
            <div class="muted small">$ ${money(priceUsd(product))} / kg</div>
          </div>
          <div class="muted small">Disponible: ${esc(quantityText(product, stockOf(product)))}</div>
        </div>
        <label class="weight-input">Peso en gramos
          <input name="peso" type="number" min="1" step="1" inputmode="numeric" placeholder="0" value="${grams || ''}" />
        </label>
        <div class="weight-quick">
          <button class="btn ghost small" type="button" data-weight="100">100 g</button>
          <button class="btn ghost small" type="button" data-weight="250">250 g</button>
          <button class="btn ghost small" type="button" data-weight="500">500 g</button>
          <button class="btn ghost small" type="button" data-weight="1000">1 kg</button>
        </div>
        <p id="weight-preview" class="muted"></p>
        <div class="form-actions">
          <button class="btn primary" type="submit">${line ? 'Actualizar peso' : 'Agregar al carrito'}</button>
          <button class="btn ghost" type="button" data-weight-cancel>Cancelar</button>
        </div>
      </form>
    `);
    const input = $('#weight-form [name="peso"]');
    if (input) {
      input.focus();
      input.select();
    }
    updateWeightPreview();
  }

  function updateWeightPreview() {
    const form = $('#weight-form');
    const preview = $('#weight-preview');
    if (!form || !preview) return;
    const product = productById(form.elements.product_id.value);
    if (!product) return;
    const grams = Number(form.elements.peso.value) || 0;
    if (!(grams > 0)) {
      preview.textContent = 'Ingresa el peso en gramos o usa un atajo.';
      preview.classList.remove('danger');
      return;
    }
    const kg = roundKg(grams / 1000);
    const total = kg * priceBs(product);
    const over = kg > stockOf(product) + 1e-9;
    preview.textContent = `${weightText(kg)} → Bs ${money(total)} · $ ${money(total / state.rate)}${over ? ` · Solo hay ${quantityText(product, stockOf(product))}` : ''}`;
    preview.classList.toggle('danger', over);
  }

  function applyWeight(form) {
    const product = productById(form.elements.product_id.value);
    if (!product) return;
    const grams = Number(form.elements.peso.value);
    if (!(grams > 0)) {
      toast('Ingresa un peso válido');
      return;
    }
    const kg = roundKg(grams / 1000);
    if (kg > stockOf(product) + 1e-9) {
      toast(`Solo hay ${quantityText(product, stockOf(product))}`);
      return;
    }
    const existing = state.cart.get(product.id);
    state.cart.set(product.id, { product, qty: kg });
    renderAll();
    closeModal();
    toast(`${product.nombre}: ${weightText(kg)} ${existing ? 'actualizado' : 'agregado'}`);
  }

  function removeLine(productId) {
    state.cart.delete(productId);
    renderAll();
  }

  // ---------- Pagos ----------
  function addPayment() {
    const method = $('#pay-method').value;
    const currency = $('#pay-currency').value;
    const input = $('#pay-amount');
    const ref = $('#pay-ref').value.trim();

    let amount = parseFloat(input.value);
    const remaining = Math.max(0, cartTotal() - coveredBs());

    if (!Number.isFinite(amount) || amount <= 0) {
      if (remaining <= 0.005) {
        toast('La venta ya está pagada');
        return;
      }
      amount = currency === 'USD' ? remaining / state.rate : remaining;
    }

    state.payments.push({ method, amount: Number(amount), currency, ref: ref || null });
    input.value = '';
    $('#pay-ref').value = '';
    renderAll();
  }

  function removePayment(index) {
    state.payments.splice(index, 1);
    renderAll();
  }

  function toggleFiado() {
    if (state.fiado > 0) {
      state.fiado = 0;
      renderAll();
      return;
    }
    if (!(cartTotal() > 0)) {
      toast('Agrega productos primero');
      return;
    }
    const customer = customerById(state.selectedCustomerId);
    if (!customer) {
      toast('Selecciona un cliente para fiar');
      return;
    }
    const remaining = Math.max(0, cartTotal() - cashPaidBs());
    if (remaining <= 0.005) {
      toast('La venta ya está pagada');
      return;
    }
    const limit = Number(customer.limite_credito) || 0;
    const debt = customerDebt(customer.id);
    if (limit > 0 && debt + remaining > limit + 0.005) {
      toast(`Excede el límite de crédito (Bs ${money(limit)})`);
      return;
    }
    state.fiado = remaining;
    renderAll();
  }

  // ---------- Cobro ----------
  async function checkout() {
    if (!state.issuer) {
      openBusinessSetup({ firstRun: true });
      toast('Completa los datos del negocio para cobrar');
      return;
    }
    const total = cartTotal();
    const fiado = state.fiado;
    if (!(total > 0)) return;
    if (coveredBs() + 0.005 < total) {
      toast('El pago no cubre el total');
      return;
    }
    if (fiado > 0.005 && state.payments.length === 0 && fiado + 0.005 < total) {
      toast('Falta cubrir el total');
      return;
    }

    const customer = customerById(state.selectedCustomerId);
    if (fiado > 0.005 && !customer) {
      toast('Selecciona un cliente para fiar');
      return;
    }
    if (fiado > 0.005) {
      const limit = Number(customer.limite_credito) || 0;
      const debt = customerDebt(customer.id);
      if (limit > 0 && debt + fiado > limit + 0.005) {
        toast(`Excede el límite de crédito (Bs ${money(limit)})`);
        return;
      }
    }

    const saleId = DB.uid();
    const now = Date.now();
    const issuer = await Fiscal.getIssuer();
    const ivaRate = issuer ? Number(issuer.iva_rate) : Fiscal.DEFAULT_IVA;
    const items = Array.from(state.cart.values()).map((line) => {
      const unit = priceBs(line.product);
      const subtotalLine = line.qty * unit;
      const tax = Fiscal.lineTax(line.product, subtotalLine, ivaRate);
      return {
        id: DB.uid(),
        sale_id: saleId,
        product_id: line.product.id,
        descripcion: line.product.nombre,
        unidad: isWeighted(line.product) ? 'kg' : (line.product.unidad || 'unidad'),
        cantidad: line.qty,
        precio_unitario: unit,
        costo_unitario: Number(line.product.costo || 0),
        subtotal: subtotalLine,
        iva_tipo: tax.tipo,
        iva_rate: tax.iva_rate,
        base: tax.base,
        iva: tax.iva,
        exento: tax.exento
      };
    });
    const subtotal = items.reduce((sum, item) => sum + item.subtotal, 0);

    const sale = {
      id: saleId,
      fecha: now,
      usuario_id: 'cajero',
      cliente_id: customer ? customer.id : null,
      subtotal,
      descuento: 0,
      total: subtotal,
      moneda: 'VES',
      tasa_usd: state.rate,
      estado: 'completada',
      idempotency_key: saleId,
      synced: false
    };

    const payments = state.payments.map((payment) => ({
      id: DB.uid(),
      sale_id: saleId,
      metodo: payment.method,
      monto: payment.amount,
      moneda: payment.currency,
      referencia: payment.ref,
      tasa_usd: state.rate
    }));

    const movements = items.map((item) => ({
      id: DB.uid(),
      product_id: item.product_id,
      tipo: 'venta',
      cantidad: -item.cantidad,
      motivo: 'Venta',
      ref_type: 'sale',
      ref_id: saleId,
      usuario_id: 'cajero',
      ts: now,
      synced: false
    }));

    let receivable = null;
    const fiadoMoneda = state.fiadoCurrency === 'USD' ? 'USD' : 'VES';
    const fiadoMonto = round2(fiadoMoneda === 'USD' ? fiado / state.rate : fiado);
    if (fiado > 0.005 && customer) {
      receivable = {
        id: DB.uid(),
        cliente_id: customer.id,
        sale_id: saleId,
        monto: fiadoMonto,
        saldo: fiadoMonto,
        monto_bs: round2(fiado),
        moneda: fiadoMoneda,
        tasa_usd: state.rate,
        estado: 'pendiente',
        vence_at: null,
        created_at: now,
        updated_at: now,
        synced: false
      };
    }

    const outbox = [makeOutbox('sale', { sale, items, payments, movements })];
    if (receivable) outbox.push(makeOutbox('receivable', { receivable }));

    const stores = ['sales', 'sale_items', 'payments', 'movements', 'outbox'];
    if (receivable) stores.push('receivables');

    await DB.transaction(stores, 'readwrite', (tx) => {
      tx.objectStore('sales').put(sale);
      items.forEach((item) => tx.objectStore('sale_items').put(item));
      payments.forEach((payment) => tx.objectStore('payments').put(payment));
      movements.forEach((movement) => tx.objectStore('movements').put(movement));
      if (receivable) tx.objectStore('receivables').put(receivable);
      outbox.forEach((item) => tx.objectStore('outbox').put(item));
    });

    let invoice = null;
    if (issuer) {
      try {
        invoice = await Fiscal.issueSale({ sale, items, customer, payments, issuer });
      } catch (error) {
        console.error('Factura:', error);
        toast('La venta se guardó, pero la factura quedó pendiente');
      }
    }

    const receipt = {
      sale,
      items,
      payments,
      fiado,
      fiadoMoneda,
      customer,
      invoice,
      change: changeBs()
    };

    state.cart.clear();
    state.payments = [];
    state.fiado = 0;
    state.selectedCustomerId = '';
    await refreshState();
    renderAll();
    showReceipt(receipt);
    const lowAlert = lowStockMessage(items.map((item) => item.product_id));
    if (lowAlert) toast(lowAlert);
    Sync.flush();
    window.dispatchEvent(new CustomEvent('bodegas:changed'));
  }

  // ---------- Outbox ----------
  function makeOutbox(entity, payload) {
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

  // ---------- Inventario ----------
  function productListHtml() {
    const totalInvestment = state.products.reduce((sum, p) => {
      const cost = Number(p.costo) || 0;
      return sum + cost * Math.max(0, stockOf(p));
    }, 0);
    const lowRows = lowStockList();

    const rows = state.products
      .slice()
      .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'))
      .map((p) => {
        const stock = stockOf(p);
        const cost = Number(p.costo) || 0;
        const initialStock = initialStockOf(p);
        const investment = initialInvestmentOf(p);
        const stockValue = cost * Math.max(0, stock);
        const weighted = isWeighted(p);
        const unit = weighted ? 'kg' : (p.unidad || 'unidad');
        const min = Number(p.stock_minimo) || 0;
        const out = stock <= 0;
        const low = stock <= min;
        const usdBadge = p.precio_moneda === 'USD' ? ' <span class="tag-usd">USD</span>' : '';
        const weightBadge = weighted ? ' <span class="tag-weight">peso</span>' : '';
        const alertBadge = low
          ? `<div class="low-badge${out ? ' out' : ''}">${out ? 'Agotado' : '⚠ Bajo'}</div>`
          : '';
        return `<tr${low ? ' class="low-row"' : ''}>
          <td>
            <div class="product-cell">
              ${productThumbHtml(p, 'small')}
              <div class="product-cell-text">${esc(p.nombre)}${usdBadge}${weightBadge}<div class="muted small">${esc(p.sku || 'sin SKU')} · ${esc(p.categoria || 'sin categoría')}</div></div>
            </div>
          </td>
          <td class="num">Bs ${money(investment)}<div class="muted small">${esc(quantityText(p, initialStock))} · Bs ${money(cost)} c/${unit === 'unidad' ? 'u' : esc(unit)}</div><div class="muted small">Stock: Bs ${money(stockValue)}</div></td>
          <td class="num">Bs ${money(priceBs(p))}${weighted ? '<div class="muted small">por kg</div>' : ''}<div class="muted small">$ ${money(priceUsd(p))}${weighted ? ' / kg' : ''}</div><div class="muted small">${p.iva === 'exento' ? 'IVA exento (E)' : 'IVA ' + money(state.issuer ? state.issuer.iva_rate : 16) + '%'}</div></td>
          <td class="num">${esc(quantityText(p, stock))}${alertBadge}${min > 0 ? `<div class="muted small">Alerta ≤ ${esc(quantityText(p, min))}</div>` : ''}</td>
          <td class="num actions"><button class="btn" type="button" data-adjust="${esc(p.id)}">Ajustar</button> <button class="btn" type="button" data-edit="${esc(p.id)}">Editar</button></td>
        </tr>`;
      }).join('') || '<tr><td colspan="5" class="muted">Sin productos.</td></tr>';

    const adjustOptions = state.products
      .slice()
      .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'))
      .map((p) => `<option value="${esc(p.id)}">${esc(p.nombre)} · ${esc(quantityText(p, stockOf(p)))}</option>`)
      .join('');

    const adjustForm = adjustOptions
      ? `<section class="adjust-box">
          <h3>Ajustar stock</h3>
          <form id="stock-form" autocomplete="off">
            <div class="form-grid">
              <label>Producto<select name="product_id" required>${adjustOptions}</select></label>
              <label>Cantidad nueva<input name="cantidad" type="number" min="0" step="0.001" required /></label>
              <label>Motivo
                <select name="motivo">
                  <option value="compra">Compra / entrada</option>
                  <option value="conteo">Corrección de conteo</option>
                  <option value="devolucion">Devolución</option>
                  <option value="otro">Otro</option>
                </select>
              </label>
              <label>Nota<input name="nota" maxlength="80" placeholder="Opcional" /></label>
            </div>
            <p id="stock-preview" class="muted small"></p>
            <div class="form-actions"><button class="btn" type="submit">Guardar ajuste</button></div>
          </form>
        </section>`
      : '';

    const mermaOptions = state.products
      .filter((p) => stockOf(p) > 0)
      .sort((a, b) => String(a.nombre).localeCompare(String(b.nombre), 'es'))
      .map((p) => `<option value="${esc(p.id)}">${esc(p.nombre)} · ${esc(quantityText(p, stockOf(p)))}</option>`)
      .join('');

    const mermaForm = mermaOptions
      ? `<section class="merma-box">
          <h3>Registrar merma</h3>
          <form id="merma-form" autocomplete="off">
            <div class="form-grid">
              <label>Producto<select name="product_id" required>${mermaOptions}</select></label>
              <label>Cantidad<input name="cantidad" type="number" min="0.001" step="0.001" value="1" required /></label>
              <label>Motivo
                <select name="motivo">
                  <option value="rotura">Rotura</option>
                  <option value="vencimiento">Vencimiento</option>
                  <option value="robo_hormiga">Robo hormiga</option>
                  <option value="otro">Otro</option>
                </select>
              </label>
              <label>Nota<input name="nota" maxlength="80" placeholder="Opcional" /></label>
            </div>
            <p id="merma-preview" class="muted small"></p>
            <div class="form-actions"><button class="btn" type="submit">Registrar merma</button></div>
          </form>
          ${recentMermasHtml()}
        </section>`
      : '';

    const tabs = [
      { key: 'catalog', label: 'Catálogo' },
      { key: 'stock', label: 'Ajustar stock' },
      { key: 'merma', label: 'Mermas' },
      { key: 'form', label: 'Nuevo producto' }
    ];

    const catalogPanel = `<section class="tab-panel" data-panel="catalog">
      <div class="catalog-head">
        <p class="inventory-total">
          Valor del inventario a costo: <strong>Bs ${money(totalInvestment)}</strong>
          <span class="muted">· costo por unidad/kg × stock actual</span>
        </p>
        <button class="btn primary" type="button" data-tab-go="form">+ Nuevo producto</button>
      </div>
      ${lowRows.length ? `<div class="stock-alert inline">
        <span class="stock-alert-title">⚠ ${lowRows.length} producto(s) con stock bajo</span>
        <span class="stock-alert-detail">${esc(lowRows.slice(0, 4).map((row) => `${row.product.nombre} (${quantityText(row.product, row.stock)})`).join(' · '))}${lowRows.length > 4 ? ` · +${lowRows.length - 4}` : ''}</span>
      </div>` : ''}
      <div class="product-table-wrap">
        <table class="product-table">
          <thead><tr><th>Producto</th><th class="num">Inversión inicial</th><th class="num">Precio público</th><th class="num">Stock</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>`;

    const stockPanel = `<section class="tab-panel" data-panel="stock" hidden>
      ${adjustForm || '<p class="muted">No hay productos para ajustar.</p>'}
    </section>`;

    const mermaPanel = `<section class="tab-panel" data-panel="merma" hidden>
      ${mermaForm || '<p class="muted">No hay productos con stock para registrar mermas.</p>'}
    </section>`;

    const formPanel = `<section class="tab-panel" data-panel="form" hidden>
      <form id="product-form" class="product-form" autocomplete="off">
        <h3 id="product-form-title">Nuevo producto</h3>
        <input type="hidden" name="id" />
        <input type="hidden" name="imagen" />
        <div class="image-field">
          <div class="image-preview" id="product-image-preview"><span>Sin imagen</span></div>
          <div class="image-actions">
            <input type="file" id="product-image-input" accept="image/*" hidden />
            <button class="btn" type="button" id="product-image-pick">Subir imagen</button>
            <button class="btn" type="button" id="product-image-remove" hidden>Quitar imagen</button>
            <p class="muted small">JPG o PNG · máx. 15 MB. Se guarda comprimida.</p>
          </div>
        </div>
        <div class="form-grid">
          <label>Nombre<input name="nombre" required maxlength="80" /></label>
          <label>SKU / código<input name="sku" maxlength="40" /></label>
          <label>Categoría<input name="categoria" maxlength="40" /></label>
          <label>Unidad
            <select name="unidad">
              <option value="unidad">unidad</option>
              <option value="kg">kg</option>
              <option value="litro">litro</option>
              <option value="caja">caja</option>
            </select>
          </label>
          <label class="checkbox-field">
            <input name="por_peso" type="checkbox" />
            <span>Vender por peso (charcutería)</span>
          </label>
          <label>Inversión inicial del lote (Bs)<input name="inversion" type="number" step="0.01" min="0" value="0" /></label>
          <label>Precio al público
            <span class="price-row">
              <input name="precio" type="number" step="0.01" min="0" value="0" required />
              <select name="precio_moneda">
                <option value="VES">Bs</option>
                <option value="USD">USD</option>
              </select>
            </span>
          </label>
          <label>Alertar cuando quede ≤<input name="stock_minimo" type="number" step="0.001" min="0" value="0" /></label>
          <label>IVA
            <select name="iva">
              <option value="general">General ${money(state.issuer ? state.issuer.iva_rate : 16)}%</option>
              <option value="exento">Exento / no gravado (E)</option>
            </select>
          </label>
          <label><span id="stock-label">Stock inicial</span><input name="stock" type="number" step="0.001" min="0" value="0" /></label>
        </div>
        <p id="price-preview" class="muted"></p>
        <div class="form-actions">
          <button class="btn primary" type="submit">Guardar producto</button>
          <button class="btn" type="button" id="product-new">Nuevo / limpiar</button>
        </div>
      </form>
    </section>`;

    return `
      <div class="product-tabs" role="tablist" aria-label="Inventario">
        ${tabs.map((tab) => `<button class="product-tab" type="button" role="tab" data-tab="${tab.key}" aria-selected="false">${tab.label}</button>`).join('')}
      </div>
      ${catalogPanel}
      ${stockPanel}
      ${mermaPanel}
      ${formPanel}`;
  }

  function recentMermasHtml() {
    const rows = state.movements
      .filter((m) => m.tipo === 'merma')
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 5)
      .map((m) => {
        const product = productById(m.product_id);
        return `<tr>
          <td>${esc(product ? product.nombre : 'Producto eliminado')}</td>
          <td class="num">− ${esc(product ? quantityText(product, Math.abs(m.cantidad)) : qtyText(Math.abs(m.cantidad)))}</td>
          <td>${esc(m.motivo || 'Merma')}</td>
          <td class="num muted">${new Date(m.ts).toLocaleDateString('es-VE')}</td>
        </tr>`;
      }).join('');

    if (!rows) return '';
    return `<div class="merma-list">
      <table>
        <thead><tr><th>Últimas mermas</th><th class="num">Cant.</th><th>Motivo</th><th class="num">Fecha</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  }

  async function openProducts(tab) {
    if (tab) state.productTab = tab;
    if (!state.productTab) state.productTab = 'catalog';
    state.movements = await DB.getAll('movements');
    openModal('Productos', productListHtml());
    applyProductTab();
    updatePricePreview();
    updateStockPreview(true);
    updateMermaPreview();
  }

  /** Muestra la pestaña activa del modal de inventario. */
  function applyProductTab() {
    const tab = state.productTab || 'catalog';
    document.querySelectorAll('.product-tab').forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('#modal-body [data-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== tab;
    });
  }

  function updatePricePreview() {
    const form = $('#product-form');
    const preview = $('#price-preview');
    if (!form || !preview) return;
    const price = Number(form.elements.precio.value) || 0;
    const inUsd = form.elements.precio_moneda.value === 'USD';
    const weighted = !!form.elements.por_peso.checked;
    const unit = weighted ? 'kg' : (form.elements.unidad.value || 'unidad');
    const bs = inUsd ? price * state.rate : price;
    const usd = state.rate > 0 ? bs / state.rate : 0;
    const inversion = Number(form.elements.inversion.value) || 0;
    const currentStock = Number(form.elements.stock.value) || 0;
    const existing = form.elements.id.value ? productById(form.elements.id.value) : null;
    const initialStock = existing ? initialStockOf(existing) : currentStock;
    const unitCost = initialStock > 0 ? inversion / initialStock : 0;
    const stockValue = unitCost * currentStock;
    const margin = bs - unitCost;
    const qtyLabel = quantityText(existing || { unidad: unit, por_peso: weighted }, initialStock);
    preview.innerHTML = `<div class="preview-grid">
      <div class="preview-chip"><span>Inversión</span><strong>Bs ${money(inversion)}</strong><small>${qtyLabel}</small></div>
      <div class="preview-chip"><span>Costo / ${unit}</span><strong>Bs ${money(unitCost)}</strong><small>stock Bs ${money(stockValue)}</small></div>
      <div class="preview-chip"><span>Precio</span><strong>Bs ${money(bs)}</strong><small>$ ${money(usd)}</small></div>
      <div class="preview-chip${margin < 0 ? ' neg' : ''}"><span>Margen</span><strong>Bs ${money(margin)}</strong><small>tasa ${rateText(state.rate)}</small></div>
    </div>`;
  }

  function updateMermaPreview() {
    const form = $('#merma-form');
    const preview = $('#merma-preview');
    if (!form || !preview) return;
    const product = productById(form.elements.product_id.value);
    if (!product) {
      preview.textContent = '';
      return;
    }
    preview.textContent = `Disponible: ${quantityText(product, stockOf(product))}. La merma se registra como movimiento negativo, no se edita el stock.`;
  }

  /** Vista previa del ajuste; con setQuantity copia el stock actual al campo. */
  function updateStockPreview(setQuantity = false) {
    const form = $('#stock-form');
    const preview = $('#stock-preview');
    if (!form || !preview) return;
    const product = productById(form.elements.product_id.value);
    if (!product) {
      preview.textContent = '';
      return;
    }
    const current = stockOf(product);
    if (setQuantity) form.elements.cantidad.value = Number(current.toFixed(3));
    const raw = form.elements.cantidad.value;
    const next = Number(raw);
    if (raw === '' || !Number.isFinite(next) || next < 0) {
      preview.textContent = `Stock actual: ${quantityText(product, current)}. Escribe la cantidad nueva.`;
      return;
    }
    const delta = Math.round((next - current) * 1000) / 1000;
    const deltaText = Math.abs(delta) < 0.0005
      ? 'sin cambio'
      : `${delta > 0 ? '+' : ''}${quantityText(product, delta)}`;
    preview.textContent = `Stock actual: ${quantityText(product, current)} · Nuevo: ${quantityText(product, next)} · Ajuste: ${deltaText}`;
  }

  function fillProductForm(id) {
    const form = $('#product-form');
    const product = productById(id);
    if (!form || !product) return;

    form.elements.id.value = product.id;
    form.elements.nombre.value = product.nombre || '';
    form.elements.sku.value = product.sku || '';
    form.elements.categoria.value = product.categoria || '';
    form.elements.unidad.value = product.unidad || 'unidad';
    form.elements.por_peso.checked = isWeighted(product);
    if (form.elements.por_peso.checked) form.elements.unidad.value = 'kg';
    form.elements.inversion.value = initialInvestmentOf(product);
    form.elements.precio.value = product.precio ?? 0;
    form.elements.precio_moneda.value = product.precio_moneda === 'USD' ? 'USD' : 'VES';
    form.elements.iva.value = product.iva === 'exento' ? 'exento' : 'general';
    form.elements.stock_minimo.value = product.stock_minimo ?? 0;
    form.elements.stock.value = stockOf(product);
    const stockLabel = $('#stock-label');
    if (stockLabel) stockLabel.textContent = 'Stock actual (ajuste)';
    setProductImage(product.imagen || '');

    $('#product-form-title').textContent = 'Editar producto';
    const formTab = document.querySelector('.product-tab[data-tab="form"]');
    if (formTab) formTab.textContent = 'Editar producto';
    updatePricePreview();
    state.productTab = 'form';
    applyProductTab();
    form.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function resetProductForm() {
    const form = $('#product-form');
    if (!form) return;
    form.reset();
    form.elements.id.value = '';
    const title = $('#product-form-title');
    if (title) title.textContent = 'Nuevo producto';
    const formTab = document.querySelector('.product-tab[data-tab="form"]');
    if (formTab) formTab.textContent = 'Nuevo producto';
    const stockLabel = $('#stock-label');
    if (stockLabel) stockLabel.textContent = 'Stock inicial';
    const fileInput = $('#product-image-input');
    if (fileInput) fileInput.value = '';
    setProductImage('');
    updatePricePreview();
  }

  async function saveProduct(form) {
    const id = form.elements.id.value;
    const existing = id ? productById(id) : null;

    const nombre = form.elements.nombre.value.trim();
    const precio = Number(form.elements.precio.value);
    const precioMoneda = form.elements.precio_moneda.value === 'USD' ? 'USD' : 'VES';
    const porPeso = !!form.elements.por_peso.checked;
    const inversion = Number(form.elements.inversion.value) || 0;
    const stockMinimo = Number(form.elements.stock_minimo.value) || 0;
    const stockRaw = form.elements.stock.value;
    const stockValue = stockRaw === '' ? null : Number(stockRaw);

    if (!nombre) {
      toast('El nombre es obligatorio');
      return;
    }
    if (!Number.isFinite(precio) || precio < 0) {
      toast('Precio inválido');
      return;
    }
    if (!Number.isFinite(inversion) || inversion < 0) {
      toast('Inversión inicial inválida');
      return;
    }

    const currentStock = existing ? stockOf(existing) : 0;
    let stockInicial = existing ? Number(existing.stock_inicial) : NaN;
    if (!Number.isFinite(stockInicial) || stockInicial <= 0) {
      stockInicial = existing ? Math.max(0, currentStock) : (Number.isFinite(stockValue) ? Math.max(0, stockValue) : 0);
    }
    const costo = stockInicial > 0
      ? round2(inversion / stockInicial)
      : (existing ? Number(existing.costo) || 0 : 0);

    const product = {
      ...(existing || {}),
      id: id || DB.uid(),
      nombre,
      sku: form.elements.sku.value.trim() || null,
      barcode: (existing && existing.barcode) || null,
      categoria: form.elements.categoria.value.trim() || null,
      unidad: porPeso ? 'kg' : form.elements.unidad.value,
      por_peso: porPeso,
      inversion_inicial: inversion,
      stock_inicial: stockInicial,
      costo,
      precio,
      precio_moneda: precioMoneda,
      iva: form.elements.iva.value === 'general' ? 'general' : 'exento',
      stock_minimo: stockMinimo,
      imagen: form.elements.imagen.value || null,
      activo: true,
      created_at: (existing && existing.created_at) || Date.now(),
      updated_at: Date.now()
    };

    let movement = null;

    if (!existing) {
      const initial = Number.isFinite(stockValue) ? Math.max(0, stockValue) : 0;
      if (initial > 0) {
        movement = {
          id: DB.uid(),
          product_id: product.id,
          tipo: 'entrada',
          cantidad: initial,
          motivo: 'Alta de producto',
          ref_type: 'adjustment',
          ref_id: null,
          usuario_id: 'admin',
          ts: Date.now(),
          synced: false
        };
      }
    } else if (Number.isFinite(stockValue) && Math.abs(stockValue - currentStock) > 1e-9) {
      movement = {
        id: DB.uid(),
        product_id: product.id,
        tipo: 'ajuste',
        cantidad: stockValue - currentStock,
        motivo: 'Ajuste manual',
        ref_type: 'adjustment',
        ref_id: null,
        usuario_id: 'admin',
        ts: Date.now(),
        synced: false
      };
    }

    const outbox = [makeOutbox('product', { product })];
    if (movement) outbox.push(makeOutbox('movement', { movement, product }));

    await DB.transaction(['products', 'movements', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('products').put(product);
      if (movement) tx.objectStore('movements').put(movement);
      outbox.forEach((item) => tx.objectStore('outbox').put(item));
    });

    await refreshState();
    state.productTab = 'catalog';
    await openProducts();
    renderAll();
    const alert = lowStockMessage([product.id]);
    toast(`${existing ? 'Producto actualizado' : 'Producto creado'}${alert ? ` · ${alert}` : ''}`);
    Sync.flush();
  }

  async function registerStockAdjustment(form) {
    const product = productById(form.elements.product_id.value);
    const targetRaw = form.elements.cantidad.value;
    const target = Number(targetRaw);
    const motivoKey = form.elements.motivo.value;
    const nota = form.elements.nota.value.trim();

    if (!product) {
      toast('Selecciona un producto');
      return;
    }
    if (targetRaw === '' || !Number.isFinite(target) || target < 0) {
      toast('Cantidad inválida');
      return;
    }

    const current = stockOf(product);
    const delta = Math.round((target - current) * 1000) / 1000;
    if (Math.abs(delta) < 0.0005) {
      toast('El stock no cambia');
      return;
    }

    const motivo = ADJUST_LABELS[motivoKey] || 'Ajuste manual';
    const movement = {
      id: DB.uid(),
      product_id: product.id,
      tipo: delta > 0 ? 'entrada' : 'ajuste',
      cantidad: delta,
      motivo: nota ? `${motivo} · ${nota}` : motivo,
      ref_type: 'adjustment',
      ref_id: null,
      usuario_id: 'admin',
      ts: Date.now(),
      synced: false
    };

    await DB.transaction(['movements', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('movements').put(movement);
      tx.objectStore('outbox').put(makeOutbox('movement', { movement, product }));
    });

    await refreshState();
    state.productTab = 'stock';
    await openProducts();
    renderAll();
    const updated = productById(product.id);
    const alert = lowStockMessage([product.id]);
    toast(`Stock ajustado: ${product.nombre} → ${quantityText(updated || product, target)}${alert ? ` · ${alert}` : ''}`);
    Sync.flush();
  }

  async function registerMerma(form) {
    const product = productById(form.elements.product_id.value);
    const cantidad = Number(form.elements.cantidad.value);
    const motivoKey = form.elements.motivo.value;
    const nota = form.elements.nota.value.trim();

    if (!product) {
      toast('Selecciona un producto');
      return;
    }
    if (!(cantidad > 0)) {
      toast('Cantidad inválida');
      return;
    }
    if (cantidad > stockOf(product) + 1e-9) {
      toast(`Stock insuficiente (${quantityText(product, stockOf(product))})`);
      return;
    }

    const motivo = MERMA_LABELS[motivoKey] || 'Merma';
    const movement = {
      id: DB.uid(),
      product_id: product.id,
      tipo: 'merma',
      cantidad: -cantidad,
      motivo: nota ? `${motivo} · ${nota}` : motivo,
      ref_type: 'merma',
      ref_id: null,
      usuario_id: 'admin',
      ts: Date.now(),
      synced: false
    };

    await DB.transaction(['movements', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('movements').put(movement);
      tx.objectStore('outbox').put(makeOutbox('movement', { movement, product }));
    });

    await refreshState();
    state.productTab = 'merma';
    await openProducts();
    renderAll();
    const alert = lowStockMessage([product.id]);
    toast(`Merma registrada: ${quantityText(product, cantidad)}${alert ? ` · ${alert}` : ''}`);
    Sync.flush();
  }

  // ---------- Fiados ----------
  function openReceivables() {
    return state.receivables
      .filter((row) => Number(row.saldo) > 0.005)
      .sort((a, b) => a.created_at - b.created_at);
  }

  function fiadosHtml() {
    const open = openReceivables();
    const totalBs = open.reduce((sum, row) => sum + saldoBs(row), 0);
    const totalUsd = state.rate > 0 ? totalBs / state.rate : 0;

    const rows = open.map((row) => {
      const customer = customerById(row.cliente_id);
      const moneda = row.moneda === 'USD' ? 'USD' : 'VES';
      const montoBs = row.monto_bs != null ? Number(row.monto_bs) : amountBs(row, 'monto');
      const pendienteBs = saldoBs(row);
      const montoCell = moneda === 'USD'
        ? `USD ${money(row.monto)}<div class="muted small">Bs ${money(montoBs)}</div>`
        : `Bs ${money(row.monto)}`;
      const saldoCell = moneda === 'USD'
        ? `USD ${money(row.saldo)}<div class="muted small">Bs ${money(pendienteBs)}</div>`
        : `Bs ${money(row.saldo)}`;
      return `<tr>
        <td>${esc(customerName(customer))}<div class="muted small">${esc(customer && customer.cedula ? customer.cedula + ' · ' : '')}${new Date(row.created_at).toLocaleDateString('es-VE')}</div></td>
        <td class="num">${montoCell}</td>
        <td class="num">${saldoCell}</td>
        <td><span class="badge ${esc(row.estado)}">${esc(row.estado)}</span></td>
        <td class="num"><button class="btn" type="button" data-abonar="${esc(row.id)}">Abonar</button></td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">No hay cuentas pendientes.</td></tr>';

    const abonoForm = open.length
      ? `<form id="abono-form" class="abono-form" autocomplete="off">
          <h3>Registrar abono</h3>
          <div class="form-grid">
            <label>Cuenta
              <select name="receivable_id" required>
                ${open.map((row) => {
                  const customer = customerById(row.cliente_id);
                  const moneda = row.moneda === 'USD' ? 'USD' : 'VES';
                  const sub = moneda === 'USD' ? ` · Bs ${money(saldoBs(row))}` : '';
                  return `<option value="${esc(row.id)}">${esc(customerName(customer))} · saldo ${moneda} ${money(row.saldo)}${esc(sub)}</option>`;
                }).join('')}
              </select>
            </label>
            <label>Monto<input name="monto" type="number" min="0.01" step="0.01" required /></label>
            <label>Moneda
              <select name="moneda">
                <option value="VES">Bs</option>
                <option value="USD">USD</option>
              </select>
            </label>
            <label>Método
              <select name="metodo">
                <option value="pago_movil">Pago Móvil</option>
                <option value="divisa">Divisa</option>
                <option value="usdt">USDT</option>
                <option value="tarjeta">Tarjeta</option>
                <option value="bolivares_eft">Bolívares EFT</option>
              </select>
            </label>
            <label>Referencia<input name="referencia" maxlength="40" placeholder="Opcional" /></label>
          </div>
          <p id="abono-preview" class="muted"></p>
          <div class="form-actions"><button class="btn primary" type="submit">Registrar abono</button></div>
        </form>`
      : '<p class="muted">Los abonos aparecen cuando exista una cuenta pendiente.</p>';

    return `
      <div class="section-title"><h3>Cuentas por cobrar</h3><span class="muted">${open.length} cuenta(s)</span></div>
      <table class="receivable-table">
        <thead><tr><th>Cliente</th><th class="num">Monto</th><th class="num">Saldo</th><th>Estado</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="debt-total"><span>Total por cobrar</span><strong>Bs ${money(totalBs)}</strong></div>
      <p class="muted small">Referencia: USD ${money(totalUsd)} a la tasa actual Bs ${rateText(state.rate)}. Cada cuenta conserva la tasa con la que se anotó.</p>
      ${abonoForm}
      <div class="form-actions">
        <button class="btn" type="button" data-open-clientes>Gestionar clientes</button>
      </div>`;
  }

  async function openFiados() {
    await refreshState();
    openModal('Fiados', fiadosHtml());
    const form = $('#abono-form');
    const first = openReceivables()[0];
    if (form && first) form.elements.moneda.value = first.moneda === 'USD' ? 'USD' : 'VES';
    updateAbonoPreview();
  }

  // ---------- Clientes ----------
  function customerRowsHtml(filter) {
    const query = String(filter || '').trim().toLowerCase();
    const list = state.customers
      .slice()
      .sort((a, b) => customerName(a).localeCompare(customerName(b), 'es'))
      .filter((customer) => {
        if (!query) return true;
        return [customerName(customer), customer.cedula, customer.rif, customer.telefono, customer.direccion]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(query));
      });

    if (!list.length) {
      return `<tr><td colspan="6" class="muted">${query ? 'Sin clientes que coincidan.' : 'Sin clientes registrados.'}</td></tr>`;
    }

    return list.map((customer) => {
      const debt = customerDebt(customer.id);
      const debtUsd = state.rate > 0 ? debt / state.rate : 0;
      const debtHtml = debt > 0.005
        ? `Bs ${money(debt)}<div class="muted small">≈ USD ${money(debtUsd)}</div>`
        : '—';
      const inactive = customer.activo === false ? '<div class="muted small">Inactivo</div>' : '';
      return `<tr>
        <td>${esc(customerName(customer))}${inactive}<div class="muted small">${esc(customer.direccion || 'sin dirección')}</div></td>
        <td>${esc(customer.cedula || '—')}${customer.rif ? `<div class="muted small">RIF ${esc(customer.rif)}</div>` : ''}</td>
        <td>${esc(customer.telefono || '—')}</td>
        <td class="num">${debtHtml}</td>
        <td class="num">${Number(customer.limite_credito) > 0 ? 'Bs ' + money(customer.limite_credito) : 'sin límite'}</td>
        <td class="num customer-actions">
          <button class="btn small" type="button" data-edit-customer="${esc(customer.id)}">Editar</button>
          <button class="btn ghost small" type="button" data-toggle-customer="${esc(customer.id)}">${customer.activo === false ? 'Activar' : 'Desactivar'}</button>
        </td>
      </tr>`;
    }).join('');
  }

  function clientesHtml() {
    const editing = customerById(state.customerEditingId);
    const value = (field) => editing ? esc(editing[field] || '') : '';
    return `
      <div class="section-title"><h3>Listado</h3><span class="muted">${state.customers.length} registrado(s)</span></div>
      <input id="customer-search" class="customer-search" type="search" placeholder="Buscar por nombre, cédula o teléfono…" />
      <table class="customer-table">
        <thead><tr><th>Cliente</th><th>Cédula</th><th>Teléfono</th><th class="num">Debe</th><th class="num">Límite</th><th></th></tr></thead>
        <tbody id="customer-rows">${customerRowsHtml('')}</tbody>
      </table>
      <form id="customer-form" class="customer-form" autocomplete="off">
        <input type="hidden" name="id" value="${editing ? esc(editing.id) : ''}" />
        <h3>${editing ? 'Editar cliente' : 'Nuevo cliente'}</h3>
        <div class="form-grid">
          <label>Nombre<input name="nombre" required maxlength="80" value="${value('nombre')}" /></label>
          <label>Apellido<input name="apellido" required maxlength="80" value="${value('apellido')}" /></label>
          <label>Cédula<input name="cedula" required maxlength="12" placeholder="V-12345678" autocapitalize="characters" value="${value('cedula')}" /></label>
          <label>RIF (opcional)<input name="rif" maxlength="15" placeholder="J-12345678-9" autocapitalize="characters" value="${value('rif')}" /></label>
          <label>Teléfono<input name="telefono" maxlength="30" value="${value('telefono')}" /></label>
          <label>Dirección<input name="direccion" maxlength="160" value="${value('direccion')}" /></label>
          <label>Límite de crédito (Bs)<input name="limite_credito" type="number" min="0" step="0.01" value="${editing ? Number(editing.limite_credito) || 0 : 0}" /></label>
        </div>
        <div class="form-actions">
          <button class="btn primary" type="submit">${editing ? 'Guardar cambios' : 'Guardar cliente'}</button>
          ${editing ? '<button class="btn ghost" type="button" data-cancel-customer>Cancelar</button>' : ''}
        </div>
      </form>`;
  }

  async function openClientes() {
    await refreshState();
    state.customerEditingId = null;
    openModal('Clientes', clientesHtml());
  }

  function editCustomer(id) {
    if (!customerById(id)) return;
    state.customerEditingId = id;
    openModal('Clientes', clientesHtml());
    const form = $('#customer-form');
    if (form) form.elements.nombre.focus();
  }

  async function toggleCustomer(id) {
    const customer = customerById(id);
    if (!customer) return;
    if (customer.activo !== false && customerDebt(customer.id) > 0.005) {
      toast('No se puede desactivar: tiene deuda pendiente');
      return;
    }
    const updated = { ...customer, activo: customer.activo === false, updated_at: Date.now(), synced: false };
    if (!updated.activo && state.selectedCustomerId === customer.id) {
      state.selectedCustomerId = '';
      state.fiado = 0;
    }
    await DB.transaction(['customers', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('customers').put(updated);
      tx.objectStore('outbox').put(makeOutbox('customer', { customer: updated }));
    });
    await openClientes();
    renderAll();
    toast(updated.activo ? 'Cliente activado' : 'Cliente desactivado');
    Sync.flush();
  }

  function updateAbonoPreview() {
    const form = $('#abono-form');
    const preview = $('#abono-preview');
    if (!form || !preview) return;
    const receivable = state.receivables.find((row) => row.id === form.elements.receivable_id.value);
    if (!receivable) {
      preview.textContent = '';
      return;
    }
    const monedaCuenta = receivable.moneda === 'USD' ? 'USD' : 'VES';
    const monedaPago = form.elements.moneda.value === 'USD' ? 'USD' : 'VES';
    const rate = receivableRate(receivable);
    const monto = Number(form.elements.monto.value) || 0;
    const aplicado = convertCurrency(monto, monedaPago, monedaCuenta, rate);
    const saldo = Number(receivable.saldo) || 0;
    const customer = customerById(receivable.cliente_id);
    const after = Math.max(0, saldo - aplicado);
    const label = currencyLabel(monedaCuenta);

    if (aplicado > saldo + 0.005) {
      preview.textContent = `El abono supera el saldo (${label} ${money(saldo)}).`;
      return;
    }
    const pagoTexto = monedaPago === monedaCuenta
      ? ''
      : ` · paga ${currencyLabel(monedaPago)} ${money(monto)} a Bs ${rateText(rate)}`;
    preview.textContent = `${customerName(customer)} · abono ${label} ${money(aplicado)} · saldo ${label} ${money(saldo)} → ${label} ${money(after)}${pagoTexto}`;
  }

  async function registerAbono(form) {
    const receivable = state.receivables.find((row) => row.id === form.elements.receivable_id.value);
    const monedaPago = form.elements.moneda.value === 'USD' ? 'USD' : 'VES';
    const montoPago = Number(form.elements.monto.value);
    const metodo = form.elements.metodo.value;
    const referencia = form.elements.referencia.value.trim() || null;

    if (!receivable) {
      toast('Selecciona una cuenta');
      return;
    }
    if (!(montoPago > 0)) {
      toast('Monto inválido');
      return;
    }

    const monedaCuenta = receivable.moneda === 'USD' ? 'USD' : 'VES';
    const rate = receivableRate(receivable);
    const aplicadoRaw = round2(convertCurrency(montoPago, monedaPago, monedaCuenta, rate));
    const saldoActual = Number(receivable.saldo) || 0;

    if (aplicadoRaw > saldoActual + 0.005) {
      toast(`El abono supera el saldo (${currencyLabel(monedaCuenta)} ${money(saldoActual)})`);
      return;
    }

    const now = Date.now();
    const aplicado = round2(Math.min(aplicadoRaw, saldoActual));
    const saldo = round2(Math.max(0, saldoActual - aplicado));
    const estado = saldo <= 0.005 ? 'pagada' : 'parcial';
    const abono = {
      id: DB.uid(),
      receivable_id: receivable.id,
      cliente_id: receivable.cliente_id,
      monto: aplicado,               // aplicado al saldo en la moneda de la cuenta
      moneda: monedaCuenta,
      tasa_usd: rate,
      monto_pago: round2(montoPago), // lo que entregó el cliente
      moneda_pago: monedaPago,
      monto_bs: round2(monedaPago === 'USD' ? montoPago * rate : montoPago),
      metodo,
      referencia,
      ts: now,
      usuario_id: 'cajero',
      synced: false
    };
    const updated = { ...receivable, saldo, estado, updated_at: now, synced: false };

    await DB.transaction(['receivables', 'abonos', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('receivables').put(updated);
      tx.objectStore('abonos').put(abono);
      tx.objectStore('outbox').put(makeOutbox('abono', { abono, receivable: updated }));
    });

    await openFiados();
    renderAll();
    toast(`Abono registrado: ${currencyLabel(monedaPago)} ${money(montoPago)}`);
    Sync.flush();
  }

  async function saveCustomer(form) {
    const editId = form.elements.id ? form.elements.id.value : '';
    const existing = editId ? customerById(editId) : null;
    const nombre = form.elements.nombre.value.trim();
    const apellido = form.elements.apellido.value.trim();
    const cedula = normalizeCedula(form.elements.cedula.value);
    const rif = form.elements.rif.value.trim().toUpperCase() || null;
    const telefono = form.elements.telefono.value.trim() || null;
    const direccion = form.elements.direccion.value.trim() || null;
    const limite = Number(form.elements.limite_credito.value) || 0;

    if (!nombre || !apellido) {
      toast('Nombre y apellido son obligatorios');
      return;
    }
    if (!cedula) {
      toast('La cédula es obligatoria');
      return;
    }
    if (!isValidCedula(cedula)) {
      toast('Cédula inválida (ej. V-12345678)');
      return;
    }
    if (state.customers.some((c) => c.id !== editId && normalizeCedula(c.cedula) === cedula)) {
      toast('Ya existe un cliente con esa cédula');
      return;
    }
    if (limite < 0) {
      toast('Límite inválido');
      return;
    }

    const customer = existing
      ? { ...existing, nombre, apellido, cedula, rif, telefono, direccion, limite_credito: limite, updated_at: Date.now(), synced: false }
      : {
        id: DB.uid(),
        nombre,
        apellido,
        cedula,
        rif,
        telefono,
        direccion,
        limite_credito: limite,
        activo: true,
        created_at: Date.now(),
        updated_at: Date.now()
      };

    await DB.transaction(['customers', 'outbox'], 'readwrite', (tx) => {
      tx.objectStore('customers').put(customer);
      tx.objectStore('outbox').put(makeOutbox('customer', { customer }));
    });

    state.customerEditingId = null;
    await openClientes();
    renderAll();
    toast(existing ? 'Cliente actualizado' : 'Cliente creado');
    Sync.flush();
  }

  // ---------- Cierre de caja ----------
  async function closeCash() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const sales = (await DB.getAll('sales')).filter(
      (sale) => sale.fecha >= start.getTime() && sale.estado !== 'anulada'
    );
    const saleIds = new Set(sales.map((sale) => sale.id));
    const payments = (await DB.getAll('payments')).filter((payment) => saleIds.has(payment.sale_id));
    const abonos = (await DB.getAll('abonos')).filter((abono) => abono.ts >= start.getTime());
    const receivables = (await DB.getAll('receivables')).filter(
      (row) => row.created_at >= start.getTime()
    );

    const paymentsBySale = new Map();
    payments.forEach((payment) => {
      const list = paymentsBySale.get(payment.sale_id) || [];
      list.push(payment);
      paymentsBySale.set(payment.sale_id, list);
    });

    const byMethod = {};
    const byMethodAbonos = {};
    let receivedSales = 0;
    let receivedAbonos = 0;
    let changeTotal = 0;

    sales.forEach((sale) => {
      const list = paymentsBySale.get(sale.id) || [];
      const paid = list.reduce((sum, payment) => {
        return sum + (payment.moneda === 'USD' ? payment.monto * (payment.tasa_usd || state.rate) : payment.monto);
      }, 0);
      changeTotal += Math.max(0, paid - Number(sale.total));
      list.forEach((payment) => {
        const paymentBs = payment.moneda === 'USD' ? payment.monto * (payment.tasa_usd || state.rate) : payment.monto;
        byMethod[payment.metodo] = (byMethod[payment.metodo] || 0) + paymentBs;
        receivedSales += paymentBs;
      });
    });

    abonos.forEach((abono) => {
      // monto_bs es lo realmente recibido en bolívares; los abonos viejos no lo traen.
      const amount = abono.monto_bs != null
        ? Number(abono.monto_bs)
        : (abono.moneda === 'USD'
          ? (Number(abono.monto) || 0) * (Number(abono.tasa_usd) || state.rate)
          : (Number(abono.monto) || 0));
      byMethodAbonos[abono.metodo] = (byMethodAbonos[abono.metodo] || 0) + amount;
      receivedAbonos += amount;
    });

    const ventasTotal = sales.reduce((sum, sale) => sum + Number(sale.total), 0);
    const fiadoHoy = receivables.reduce((sum, row) => {
      const montoBs = row.monto_bs != null ? Number(row.monto_bs) : amountBs(row, 'monto');
      return sum + montoBs;
    }, 0);
    const fiadoHoyUsd = state.rate > 0 ? fiadoHoy / state.rate : 0;
    const netReceived = receivedSales + receivedAbonos - changeTotal;

    const salesRows = Object.entries(byMethod)
      .sort((a, b) => methodRank(a[0]) - methodRank(b[0]))
      .map(([method, amount]) => `<tr><td>${esc(METHOD_LABELS[method] || method)}</td><td class="num">Bs ${money(amount)}</td></tr>`)
      .join('') || '<tr><td colspan="2" class="muted">Sin cobros de ventas hoy.</td></tr>';

    const abonoRows = Object.entries(byMethodAbonos)
      .sort((a, b) => methodRank(a[0]) - methodRank(b[0]))
      .map(([method, amount]) => `<tr><td>${esc(METHOD_LABELS[method] || method)}</td><td class="num">Bs ${money(amount)}</td></tr>`)
      .join('');

    const ticket = sales.length ? ventasTotal / sales.length : 0;

    openModal('Cierre de caja · hoy', `
      <h3 class="muted small">Cobros de ventas</h3>
      <table>
        <thead><tr><th>Método</th><th class="num">Recibido</th></tr></thead>
        <tbody>${salesRows}</tbody>
      </table>
      <div class="receipt-total"><span>Total ventas</span><span>Bs ${money(ventasTotal)}</span></div>
      ${abonoRows ? `
        <h3 class="muted small">Abonos de fiados</h3>
        <table>
          <thead><tr><th>Método</th><th class="num">Recibido</th></tr></thead>
          <tbody>${abonoRows}</tbody>
        </table>` : ''}
      <hr />
      <table>
        <tbody>
          <tr><td>Recibido (ventas + abonos)</td><td class="num">Bs ${money(receivedSales + receivedAbonos)}</td></tr>
          <tr><td>Cambio entregado</td><td class="num">− Bs ${money(changeTotal)}</td></tr>
          <tr><td><strong>Neto recibido (ventas + abonos)</strong></td><td class="num"><strong>Bs ${money(netReceived)}</strong></td></tr>
          <tr><td>Fiado del día (no entra a caja)</td><td class="num">Bs ${money(fiadoHoy)}<div class="muted small">≈ USD ${money(fiadoHoyUsd)}</div></td></tr>
        </tbody>
      </table>
      <p class="muted">${sales.length} venta(s) · ticket promedio Bs ${money(ticket)}</p>
      <p class="muted">Las ventas y abonos pendientes de sincronizar se cuentan igual en el cierre local.</p>
    `);
  }

  // ---------- Reportes ----------
  function monthKey(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  }

  function monthRange(key) {
    const [year, month] = String(key || '').split('-').map(Number);
    const valid = year > 1970 && month >= 1 && month <= 12;
    const base = valid ? new Date(year, month - 1, 1) : new Date();
    const start = new Date(base.getFullYear(), base.getMonth(), 1);
    const end = new Date(base.getFullYear(), base.getMonth() + 1, 1);
    return {
      key: monthKey(start),
      start: start.getTime(),
      end: end.getTime(),
      label: start.toLocaleDateString('es-VE', { month: 'long', year: 'numeric' })
    };
  }

  function capitalize(value) {
    const text = String(value || '');
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function monthlyReport(sales, items, month, sortKey) {
    const range = monthRange(month);
    const monthSales = sales.filter(
      (sale) => sale.fecha >= range.start && sale.fecha < range.end && sale.estado !== 'anulada'
    );
    const saleIds = new Set(monthSales.map((sale) => sale.id));
    const byProduct = new Map();

    items.forEach((item) => {
      if (!saleIds.has(item.sale_id)) return;
      const product = productById(item.product_id);
      const qty = Number(item.cantidad) || 0;
      const revenue = item.subtotal != null
        ? Number(item.subtotal) || 0
        : qty * (Number(item.precio_unitario) || 0);
      const unitCost = item.costo_unitario != null
        ? Number(item.costo_unitario) || 0
        : Number(product && product.costo) || 0;
      const cost = unitCost * qty;
      const row = byProduct.get(item.product_id) || {
        id: item.product_id,
        product,
        qty: 0,
        revenue: 0,
        cost: 0,
        profit: 0
      };
      row.qty += qty;
      row.revenue += revenue;
      row.cost += cost;
      row.profit += revenue - cost;
      byProduct.set(item.product_id, row);
    });

    const rows = Array.from(byProduct.values()).map((row) => ({
      ...row,
      revenue: round2(row.revenue),
      cost: round2(row.cost),
      profit: round2(row.profit),
      margin: row.revenue > 0 ? (row.profit / row.revenue) * 100 : 0
    }));

    const sorters = {
      profit: (a, b) => b.profit - a.profit,
      revenue: (a, b) => b.revenue - a.revenue,
      units: (a, b) => b.qty - a.qty,
      margin: (a, b) => b.margin - a.margin || b.profit - a.profit
    };
    rows.sort(sorters[sortKey] || sorters.profit);

    const totals = rows.reduce((sum, row) => {
      sum.qty += row.qty;
      sum.revenue += row.revenue;
      sum.cost += row.cost;
      sum.profit += row.profit;
      return sum;
    }, { qty: 0, revenue: 0, cost: 0, profit: 0 });
    totals.revenue = round2(totals.revenue);
    totals.cost = round2(totals.cost);
    totals.profit = round2(totals.profit);
    totals.margin = totals.revenue > 0 ? (totals.profit / totals.revenue) * 100 : 0;

    return { range, rows, totals, salesCount: monthSales.length };
  }

  function reportHtml(month) {
    const data = monthlyReport(state.reportSales || [], state.reportItems || [], month, state.reportSort);
    const { range, rows, totals, salesCount } = data;
    const sortKey = state.reportSort;
    const profitUsd = state.rate > 0 ? totals.profit / state.rate : 0;
    const canShiftNext = range.key < monthKey(new Date());

    const rowsHtml = rows.map((row) => {
      const product = row.product;
      const weighted = isWeighted(product);
      const qtyLabel = product ? quantityText(product, row.qty) : qtyText(row.qty);
      const negative = row.profit < -0.005;
      return `<tr>
        <td>${esc(product ? product.nombre : 'Producto eliminado')}${weighted ? '<div class="muted small">venta por kg</div>' : ''}</td>
        <td class="num">${esc(qtyLabel)}</td>
        <td class="num">Bs ${money(row.revenue)}</td>
        <td class="num">Bs ${money(row.cost)}</td>
        <td class="num ${negative ? 'neg' : ''}"><strong>Bs ${money(row.profit)}</strong><div class="muted small">$ ${money(state.rate > 0 ? row.profit / state.rate : 0)}</div></td>
        <td class="num ${negative ? 'neg' : ''}">${pctText(row.margin)}</td>
      </tr>`;
    }).join('') || `<tr><td colspan="6" class="muted">Sin ventas registradas en ${esc(range.label)}.</td></tr>`;

    const options = [
      ['profit', 'Ganancia'],
      ['revenue', 'Ventas'],
      ['units', 'Cantidad'],
      ['margin', 'Margen']
    ].map(([value, label]) => `<option value="${value}"${sortKey === value ? ' selected' : ''}>${label}</option>`).join('');

    return `
      <div class="report-controls">
        <div class="report-month">
          <button class="btn ghost small" type="button" data-report-shift="-1" title="Mes anterior" aria-label="Mes anterior">‹</button>
          <input id="report-month" type="month" value="${range.key}" max="${monthKey(new Date())}" aria-label="Mes del reporte" />
          <button class="btn ghost small" type="button" data-report-shift="1" title="Mes siguiente" aria-label="Mes siguiente"${canShiftNext ? '' : ' disabled'}>›</button>
        </div>
        <label class="report-sort">Ordenar por
          <select id="report-sort">${options}</select>
        </label>
      </div>
      <div class="report-kpis">
        <div class="report-kpi"><span>Ventas</span><strong>Bs ${money(totals.revenue)}</strong><small>${salesCount} venta(s)</small></div>
        <div class="report-kpi"><span>Costo de lo vendido</span><strong>Bs ${money(totals.cost)}</strong><small>inversión de los productos vendidos</small></div>
        <div class="report-kpi profit"><span>Ganancia bruta</span><strong>Bs ${money(totals.profit)}</strong><small>≈ USD ${money(profitUsd)}</small></div>
        <div class="report-kpi"><span>Margen</span><strong>${pctText(totals.margin)}</strong><small>${rows.length} producto(s)</small></div>
      </div>
      <div class="report-table-wrap">
        <table class="report-table">
          <thead><tr><th>Producto</th><th class="num">Cant.</th><th class="num">Ventas</th><th class="num">Costo</th><th class="num">Ganancia</th><th class="num">Margen</th></tr></thead>
          <tbody>${rowsHtml}</tbody>
          ${rows.length ? `<tfoot><tr>
            <td>Total general · ${capitalize(range.label)}</td>
            <td class="num"></td>
            <td class="num">Bs ${money(totals.revenue)}</td>
            <td class="num">Bs ${money(totals.cost)}</td>
            <td class="num ${totals.profit < -0.005 ? 'neg' : ''}">Bs ${money(totals.profit)}</td>
            <td class="num">${pctText(totals.margin)}</td>
          </tr></tfoot>` : ''}
        </table>
      </div>
      <p class="muted small">Ganancia bruta = ventas − costo de lo vendido (inversión inicial de los productos vendidos). Usa el costo guardado en cada venta; no incluye mermas ni gastos operativos.</p>
    `;
  }

  // ---------- Facturación ----------
  function dateTimeText(ts) {
    try {
      return new Date(ts).toLocaleString('es-VE', {
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit'
      });
    } catch (error) {
      return new Date(ts).toISOString();
    }
  }

  function invoiceNotes(invoiceId) {
    return state.fiscalNotes.filter((note) => note.invoice_id === invoiceId);
  }

  function pendingInvoiceSales() {
    const have = new Set(state.invoices.map((invoice) => invoice.sale_id));
    return (state.fiscalSales || [])
      .filter((sale) => sale.estado !== 'anulada' && !have.has(sale.id))
      .sort((a, b) => Number(a.fecha) - Number(b.fecha));
  }

  function invoiceRowsHtml(filter) {
    const query = String(filter || '').trim().toLowerCase();
    const list = state.invoices
      .slice()
      .sort((a, b) => (Number(b.emitida_at || b.fecha) || 0) - (Number(a.emitida_at || a.fecha) || 0))
      .filter((invoice) => {
        if (!query) return true;
        return [invoice.numero_completo, invoice.numero, invoice.cliente.nombre, invoice.cliente.documento]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(query));
      });

    if (!list.length) {
      return `<tr><td colspan="6" class="muted">${query ? 'Sin facturas que coincidan.' : 'Aún no hay facturas emitidas.'}</td></tr>`;
    }

    return list.map((invoice) => {
      const notes = invoiceNotes(invoice.id);
      const status = Fiscal.invoiceStatus(invoice, notes);
      return `<tr>
        <td><strong>${esc(invoice.numero_completo)}</strong><div class="muted small">${esc(dateTimeText(invoice.emitida_at || invoice.fecha))}</div>${invoice.origen === 'contingencia' ? '<div class="muted small">Contingencia</div>' : ''}</td>
        <td>${esc(invoice.cliente.nombre)}${invoice.cliente.documento ? `<div class="muted small">${esc(invoice.cliente.documento)}</div>` : ''}</td>
        <td class="num">Bs ${money(invoice.total)}<div class="muted small">$ ${money(invoice.total_usd)}</div></td>
        <td class="num">Bs ${money(invoice.iva)}</td>
        <td><span class="inv-status inv-status-${status.key}">${esc(status.label)}</span></td>
        <td class="num actions">
          <button class="btn small" type="button" data-view-invoice="${esc(invoice.id)}">Ver</button>
          <button class="btn ghost small" type="button" data-print-invoice="${esc(invoice.id)}">Imprimir / PDF</button>
        </td>
      </tr>`;
    }).join('');
  }

  function fiscalNotesHtml() {
    if (!state.fiscalNotes.length) return '<p class="muted">Todavía no hay notas de crédito ni de débito.</p>';
    const rows = state.fiscalNotes
      .slice()
      .sort((a, b) => Number(b.fecha) - Number(a.fecha))
      .map((note) => `<tr>
        <td><strong>${esc(note.numero_completo)}</strong><div class="muted small">${note.tipo === 'credito' ? 'Nota de crédito' : 'Nota de débito'}</div></td>
        <td>${esc(note.invoice_numero)}</td>
        <td>${esc(note.cliente ? note.cliente.nombre : '—')}</td>
        <td class="num">Bs ${money(note.monto)}</td>
        <td>${esc(note.motivo)}</td>
        <td class="num">${esc(dateTimeText(note.fecha))}</td>
        <td class="num"><button class="btn ghost small" type="button" data-view-invoice="${esc(note.invoice_id)}">Ver factura</button></td>
      </tr>`).join('');
    return `<div class="product-table-wrap"><table class="product-table">
      <thead><tr><th>Nota</th><th>Factura</th><th>Cliente</th><th class="num">Monto</th><th>Motivo</th><th class="num">Fecha</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
  }

  /** Campos de identidad y facturación compartidos por el alta y la configuración. */
  function issuerFieldsHtml(issuer, options = {}) {
    const data = issuer || {};
    const serie = options.serie || state.serie || 'A';
    const logo = data.logo && /^data:image\//.test(data.logo) ? data.logo : '';
    const initial = String(data.razon_social || 'B').trim().charAt(0).toUpperCase() || 'B';
    return `
      <div class="logo-field span-2">
        <span class="logo-preview${logo ? ' has-logo' : ''}" id="issuer-logo-preview">${logo ? `<img src="${esc(logo)}" alt="Vista previa del logo" />` : esc(initial)}</span>
        <div class="logo-field-copy">
          <strong>Logo de la bodega</strong>
          <small>Se muestra en el panel y en tus facturas. PNG, JPG o WebP; se guarda en este equipo y se sincroniza.</small>
          <div class="logo-field-actions">
            <button class="btn ghost small" type="button" id="issuer-logo-pick">Subir logo</button>
            <button class="btn ghost small" type="button" data-logo-remove ${logo ? '' : 'hidden'}>Quitar</button>
          </div>
        </div>
        <input type="file" id="issuer-logo-input" accept="image/*" hidden />
        <input type="hidden" name="logo" value="${esc(logo)}" />
      </div>
      <div class="form-grid">
        <label>Razón social / nombre del negocio<input name="razon_social" required maxlength="120" value="${esc(data.razon_social || '')}" /></label>
        <label>RIF<input name="rif" required maxlength="15" placeholder="J-12345678-9" autocapitalize="characters" value="${esc(data.rif || '')}" /></label>
        <label class="span-2">Dirección fiscal<input name="direccion" required maxlength="180" value="${esc(data.direccion || '')}" /></label>
        <label>Teléfono<input name="telefono" maxlength="30" ${options.requirePhone ? 'required ' : ''}value="${esc(data.telefono || '')}" /></label>
        <label>IVA general (%)<input name="iva_rate" type="number" min="0" max="100" step="0.01" value="${Number.isFinite(Number(data.iva_rate)) ? Number(data.iva_rate) : 16}" /></label>
        <label>Serie de este equipo<input name="serie" maxlength="3" autocapitalize="characters" value="${esc(serie)}" /></label>
        <label class="span-2">Plan de contingencia<textarea name="plan_contingencia" rows="3" maxlength="600" placeholder="Talonarios físicos autorizados, imprenta, responsable y pasos para registrar las facturas manuales al día siguiente.">${esc(data.plan_contingencia || '')}</textarea></label>
      </div>`;
  }

  function fiscalConfigHtml() {
    const issuer = state.issuer || {};
    const preview = state.fiscalPreview || {};
    return `
      <form id="fiscal-form" class="fiscal-form" autocomplete="off">
        ${issuerFieldsHtml(issuer)}
        <div class="fiscal-preview">
          <span>Próxima factura <strong>${esc(preview.invoice || '—')}</strong></span>
          <span>Próxima nota de crédito <strong>${esc(preview.credit || '—')}</strong></span>
          <span>Próxima nota de débito <strong>${esc(preview.debit || '—')}</strong></span>
        </div>
        <p class="muted small">Cada equipo debe usar una serie distinta (por ejemplo A en la PC y B en el móvil) para que la numeración no se repita al sincronizar. La numeración es consecutiva por serie y no se reinicia.</p>
        <div class="form-actions">
          <button class="btn primary" type="submit">Guardar configuración</button>
          <button class="btn ghost" type="button" data-fiscal-verify>Verificar integridad</button>
        </div>
      </form>`;
  }

  /** Alta inicial y edición posterior de los datos del negocio. */
  function businessSetupHtml() {
    const issuer = state.issuer || {};
    const firstRun = !state.issuer;
    const logo = issuer.logo && /^data:image\//.test(issuer.logo) ? issuer.logo : '';
    const initial = String(issuer.razon_social || 'B').trim().charAt(0).toUpperCase() || 'B';
    return `
      <div class="setup-hero">
        <span class="setup-mark${logo ? ' has-logo' : ''}" aria-hidden="true">${logo ? `<img src="${esc(logo)}" alt="" />` : esc(initial)}</span>
        <div>
          <h3>${firstRun ? 'Prepara tu negocio para vender' : 'Datos del negocio'}</h3>
          <p>${firstRun
            ? 'Antes de cobrar, registra los datos que aparecerán en tus facturas. Se guardan en este equipo y puedes cambiarlos cuando quieras desde <strong>Negocio</strong>.'
            : 'Actualiza la identidad y la facturación del negocio. Los cambios se usan en las próximas facturas; las ya emitidas no se modifican.'}</p>
        </div>
      </div>
      <form id="business-form" class="fiscal-form business-form" autocomplete="off">
        ${issuerFieldsHtml(issuer, { requirePhone: firstRun })}
        <ul class="setup-steps">
          <li><strong>1</strong><span>Identidad y datos fiscales para facturar.</span></li>
          <li><strong>2</strong><span>La serie evita números repetidos entre la PC y el móvil.</span></li>
          <li><strong>3</strong><span>Revisa el catálogo de ejemplo y la tasa del día antes de la primera venta.</span></li>
        </ul>
        <div class="form-actions">
          <button class="btn primary big" type="submit">${firstRun ? 'Guardar y empezar' : 'Guardar datos del negocio'}</button>
          ${firstRun ? '' : '<button class="btn ghost" type="button" data-close-modal>Cancelar</button>'}
        </div>
      </form>`;
  }

  function openBusinessSetup(options = {}) {
    const firstRun = options.firstRun === true || !state.issuer;
    openModal(firstRun ? 'Bienvenido a Bodegas' : 'Negocio', businessSetupHtml(), { wide: true, locked: firstRun });
  }

  /** Si el alta está abierta y la sincronización trae el perfil, se cierra sola. */
  function closeSetupIfSynced() {
    if (!state.issuer || !state.modalLocked) return;
    if (!document.querySelector('#business-form')) return;
    closeModal(true);
    renderAll();
    toast('Datos del negocio sincronizados');
  }

  async function persistIssuer(form) {
    const logoEl = form.elements.logo;
    const issuer = await Fiscal.saveIssuer({
      razon_social: form.elements.razon_social.value,
      rif: form.elements.rif.value,
      direccion: form.elements.direccion.value,
      telefono: form.elements.telefono.value,
      iva_rate: form.elements.iva_rate.value,
      plan_contingencia: form.elements.plan_contingencia.value,
      logo: logoEl ? logoEl.value : (state.issuer && state.issuer.logo) || ''
    });
    await Fiscal.setSerie(form.elements.serie.value);
    state.issuer = issuer;
    state.serie = Fiscal.sanitizeSerie(form.elements.serie.value);
    renderBusinessName();
    return issuer;
  }

  async function saveBusinessSetup(form) {
    try {
      const issuer = await persistIssuer(form);
      closeModal(true);
      renderAll();
      toast(`Negocio configurado · ${issuer.razon_social}`);
    } catch (error) {
      toast(error && error.message ? error.message : 'No se pudo guardar');
    }
  }

  /** Muestra el nombre y el logo del negocio en el panel. */
  function renderBusinessName() {
    const name = state.issuer && state.issuer.razon_social ? state.issuer.razon_social : 'Bodegas';
    const initial = String(name).trim().charAt(0).toUpperCase() || 'B';
    const logo = state.issuer && state.issuer.logo ? state.issuer.logo : '';

    const title = document.querySelector('.brand strong');
    if (title) title.textContent = name;
    document.title = name === 'Bodegas' ? 'Bodegas · POS' : `${name} · POS`;

    const logoEl = document.querySelector('.logo');
    if (logoEl) {
      logoEl.classList.toggle('has-logo', Boolean(logo));
      logoEl.innerHTML = logo
        ? `<img src="${esc(logo)}" alt="Logo de ${esc(name)}" />`
        : esc(initial);
    }

    const avatar = document.querySelector('#user-avatar');
    if (avatar) {
      avatar.classList.toggle('has-logo', Boolean(logo));
      avatar.innerHTML = logo ? `<img src="${esc(logo)}" alt="" />` : esc(initial);
    }
  }

  function fiscalHtml() {
    const issuer = state.issuer;
    const pending = pendingInvoiceSales();
    const month = monthKey(new Date());
    const monthInvoices = state.invoices.filter((invoice) => monthKey(new Date(invoice.emitida_at || invoice.fecha)) === month);
    const totals = monthInvoices.reduce((acc, invoice) => {
      acc.total += Number(invoice.total) || 0;
      acc.iva += Number(invoice.iva) || 0;
      acc.exento += Number(invoice.exento) || 0;
      return acc;
    }, { total: 0, iva: 0, exento: 0 });
    const tabs = [
      { key: 'list', label: `Facturas${state.invoices.length ? ` (${state.invoices.length})` : ''}` },
      { key: 'notes', label: `Notas${state.fiscalNotes.length ? ` (${state.fiscalNotes.length})` : ''}` },
      { key: 'config', label: 'Configuración fiscal' }
    ];

    const warning = !issuer
      ? `<div class="fiscal-warning">
          <strong>Configura tu negocio para emitir facturas</strong>
          <p>La factura necesita razón social, RIF y dirección del emisor. Las ventas se guardan igual; sus facturas se pueden emitir después.</p>
          <button class="btn primary" type="button" data-fiscal-tab="config">Configurar datos fiscales</button>
        </div>`
      : '';

    const listPanel = `<section class="tab-panel" data-fiscal-panel="list">
      ${warning}
      <div class="fiscal-kpis">
        <div class="report-kpi"><span>Facturado del mes</span><strong>Bs ${money(totals.total)}</strong><small>${monthInvoices.length} factura(s)</small></div>
        <div class="report-kpi"><span>IVA del mes</span><strong>Bs ${money(totals.iva)}</strong><small>${money(issuer ? issuer.iva_rate : 16)}%</small></div>
        <div class="report-kpi"><span>Exento (E)</span><strong>Bs ${money(totals.exento)}</strong><small>operaciones no gravadas</small></div>
      </div>
      <div class="fiscal-toolbar">
        <input id="invoice-search" type="search" placeholder="Buscar por número, cliente o documento…" />
        <button class="btn ghost" type="button" data-fiscal-verify>Verificar integridad</button>
        <button class="btn ghost" type="button" data-fiscal-contingency>Contingencia</button>
        ${pending.length ? `<button class="btn" type="button" data-fiscal-pending>Generar ${pending.length} factura(s) pendiente(s)</button>` : ''}
      </div>
      <div class="product-table-wrap">
        <table class="product-table">
          <thead><tr><th>Factura</th><th>Cliente</th><th class="num">Total</th><th class="num">IVA</th><th>Estado</th><th></th></tr></thead>
          <tbody id="invoice-rows">${invoiceRowsHtml('')}</tbody>
        </table>
      </div>
      <p class="muted small">Las facturas no se editan ni se eliminan. Para corregir una venta se emite una nota de crédito o débito desde el detalle de la factura.</p>
    </section>`;

    const notesPanel = `<section class="tab-panel" data-fiscal-panel="notes" hidden>
      <p class="muted small">Las notas ajustan una factura sin modificarla. La nota de crédito reduce el monto; la de débito lo aumenta.</p>
      ${fiscalNotesHtml()}
    </section>`;

    const configPanel = `<section class="tab-panel" data-fiscal-panel="config" hidden>
      ${fiscalConfigHtml()}
      <div class="fiscal-warning">
        <strong>Plan de contingencia</strong>
        <p>Si falla la electricidad o el equipo, usa el talonario físico autorizado. Al día siguiente registra esas facturas en PDF y envíalas al SENIAT o a tu imprenta digital, según corresponda. Guarda aquí los datos del talonario y del responsable.</p>
      </div>
      <div class="fiscal-warning">
        <strong>Alcance de este módulo</strong>
        <p>Genera facturas con los datos exigidos y conserva la trazabilidad local. No sustituye la asesoría de tu contador ni la autorización de tus talonarios físicos.</p>
      </div>
      <p class="made-by">Creado por <strong>Esdras Millán</strong></p>
    </section>`;

    return `
      <div class="product-tabs" role="tablist" aria-label="Facturación">
        ${tabs.map((tab) => `<button class="product-tab${state.fiscalTab === tab.key ? ' active' : ''}" type="button" role="tab" data-fiscal-tab="${tab.key}" aria-selected="${state.fiscalTab === tab.key ? 'true' : 'false'}">${tab.label}</button>`).join('')}
      </div>
      ${listPanel}
      ${notesPanel}
      ${configPanel}`;
  }

  async function openFiscal(tab) {
    if (tab) state.fiscalTab = tab;
    if (!state.fiscalTab) state.fiscalTab = 'list';
    const [invoices, notes, issuer, serie, sales] = await Promise.all([
      DB.getAll('invoices'),
      DB.getAll('fiscal_notes'),
      Fiscal.getIssuer(),
      Fiscal.getSerie(),
      DB.getAll('sales')
    ]);
    state.invoices = invoices;
    state.fiscalNotes = notes;
    state.issuer = issuer;
    state.serie = serie;
    state.fiscalSales = sales;
    state.fiscalPreview = {
      invoice: await Fiscal.nextNumberPreview(serie),
      credit: await Fiscal.noteNumberPreview('credito', serie),
      debit: await Fiscal.noteNumberPreview('debito', serie)
    };
    openModal('Facturación', fiscalHtml(), { wide: true });
    applyFiscalTab();
  }

  function applyFiscalTab() {
    const tab = state.fiscalTab || 'list';
    document.querySelectorAll('[data-fiscal-tab]').forEach((button) => {
      const active = button.dataset.fiscalTab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-fiscal-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.fiscalPanel !== tab;
    });
  }

  async function showInvoice(id) {
    const invoice = state.invoices.find((row) => row.id === id) || await DB.get('invoices', id);
    if (!invoice) {
      toast('Factura no encontrada');
      return;
    }
    const notes = invoiceNotes(invoice.id);
    openModal(`Factura ${invoice.numero_completo}`, `
      <div class="invoice-wrap">${Fiscal.documentHtml(invoice, notes, state.issuer && state.issuer.logo)}</div>
      <div class="invoice-actions">
        <button class="btn" type="button" data-print-invoice="${esc(invoice.id)}">Imprimir / PDF</button>
        <button class="btn ghost" type="button" data-note-new="credito" data-invoice-id="${esc(invoice.id)}">Nota de crédito</button>
        <button class="btn ghost" type="button" data-note-new="debito" data-invoice-id="${esc(invoice.id)}">Nota de débito</button>
        <button class="btn ghost" type="button" data-open-fiscal>Volver</button>
      </div>
    `, { wide: true });
  }

  function noteFormHtml(invoice, tipo) {
    const totals = Fiscal.summarizeNotes(invoiceNotes(invoice.id));
    const available = round2(Math.max(0, Number(invoice.total) + totals.debit - totals.credit));
    const isCredit = tipo === 'credito';
    return `
      <form id="fiscal-note-form" class="fiscal-form" autocomplete="off">
        <input type="hidden" name="invoice_id" value="${esc(invoice.id)}" />
        <input type="hidden" name="tipo" value="${isCredit ? 'credito' : 'debito'}" />
        <div class="fiscal-warning">
          <strong>Factura ${esc(invoice.numero_completo)} · Bs ${money(invoice.total)}</strong>
          <p>${isCredit ? `Disponible para acreditar: Bs ${money(available)}` : 'La nota de débito aumenta el monto de la factura.'}</p>
        </div>
        <div class="form-grid">
          <label>Motivo
            <select name="motivo">
              <option value="Devolución">Devolución</option>
              <option value="Descuento posterior">Descuento posterior</option>
              <option value="Error de facturación">Error de facturación</option>
              <option value="Anulación">Anulación</option>
              <option value="Otro">Otro</option>
            </select>
          </label>
          <label>Monto (Bs)<input name="monto" type="number" min="0.01" step="0.01" value="${isCredit ? round2(available) : ''}" ${isCredit ? `max="${round2(available)}"` : ''} required /></label>
          <label class="span-2">Detalle<input name="detalle" maxlength="120" placeholder="Opcional" /></label>
        </div>
        <div class="form-actions">
          <button class="btn primary" type="submit">Emitir ${isCredit ? 'nota de crédito' : 'nota de débito'}</button>
          <button class="btn ghost" type="button" data-view-invoice="${esc(invoice.id)}">Cancelar</button>
        </div>
      </form>`;
  }

  async function saveFiscalConfig(form) {
    try {
      await persistIssuer(form);
      toast('Datos fiscales guardados');
      await openFiscal('config');
    } catch (error) {
      toast(error && error.message ? error.message : 'No se pudo guardar');
    }
  }

  async function saveFiscalNote(form) {
    const invoice = state.invoices.find((row) => row.id === form.elements.invoice_id.value);
    if (!invoice) {
      toast('Factura no encontrada');
      return;
    }
    const tipo = form.elements.tipo.value === 'debito' ? 'debito' : 'credito';
    const detalle = form.elements.detalle.value.trim();
    const motivo = form.elements.motivo.value + (detalle ? ' · ' + detalle : '');
    try {
      const note = await Fiscal.issueNote({
        tipo,
        invoice,
        monto: Number(form.elements.monto.value),
        motivo
      });
      toast(`${tipo === 'credito' ? 'Nota de crédito' : 'Nota de débito'} ${note.numero_completo} emitida`);
      await openFiscal('notes');
    } catch (error) {
      toast(error && error.message ? error.message : 'No se pudo emitir la nota');
    }
  }

  async function generatePendingInvoices() {
    const issuer = state.issuer || await Fiscal.getIssuer();
    if (!issuer) {
      await openFiscal('config');
      toast('Completa los datos fiscales para facturar');
      return;
    }
    const pending = pendingInvoiceSales();
    if (!pending.length) {
      toast('No hay facturas pendientes');
      return;
    }
    if (!window.confirm(`Se emitirán ${pending.length} factura(s) por ventas anteriores. ¿Continuar?`)) return;

    const serie = state.serie || await Fiscal.getSerie();
    const rate = Number(issuer.iva_rate) || Fiscal.DEFAULT_IVA;
    let count = 0;
    for (const sale of pending) {
      const [rawItems, payments, customer] = await Promise.all([
        DB.getAllByIndex('sale_items', 'sale_id', sale.id),
        DB.getAllByIndex('payments', 'sale_id', sale.id),
        sale.cliente_id ? DB.get('customers', sale.cliente_id) : Promise.resolve(null)
      ]);
      const lines = [];
      for (const item of rawItems) {
        const product = await DB.get('products', item.product_id);
        let base = Number(item.base);
        let iva = Number(item.iva);
        let exento = Number(item.exento);
        let tipo = item.iva_tipo;
        if (!Number.isFinite(base) || !Number.isFinite(iva) || !Number.isFinite(exento) || !tipo) {
          const tax = Fiscal.lineTax(product, item.subtotal, rate);
          base = tax.base;
          iva = tax.iva;
          exento = tax.exento;
          tipo = tax.tipo;
        }
        lines.push({
          descripcion: item.descripcion || (product ? product.nombre : 'Producto'),
          unidad: item.unidad || (product && product.por_peso ? 'kg' : (product && product.unidad) || 'unidad'),
          cantidad: item.cantidad,
          precio_unitario: item.precio_unitario,
          subtotal: item.subtotal,
          iva_tipo: tipo,
          base,
          iva,
          exento
        });
      }
      await Fiscal.issueSale({ sale, items: lines, customer, payments, issuer, serie });
      count += 1;
    }
    toast(`${count} factura(s) emitida(s)`);
    await openFiscal('list');
  }

  function verifyFiscal() {
    const result = Fiscal.verify(state.invoices, state.fiscalNotes);
    if (result.ok) {
      toast(`Cadena íntegra: ${state.invoices.length} factura(s) y ${state.fiscalNotes.length} nota(s)`);
      return;
    }
    toast(result.problems[0] || 'Se encontraron problemas de integridad');
  }

  async function printInvoice(id) {
    const invoice = state.invoices.find((row) => row.id === id) || await DB.get('invoices', id);
    if (!invoice) {
      toast('Factura no encontrada');
      return;
    }
    const notes = invoiceNotes(invoice.id);
    if (!Fiscal.print(invoice, notes, state.issuer && state.issuer.logo)) {
      toast('Permite las ventanas emergentes para imprimir');
    }
  }

  function contingencyFormHtml() {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    return `
      <form id="contingency-form" class="fiscal-form" autocomplete="off">
        <div class="fiscal-warning">
          <strong>Factura emitida a mano durante una falla</strong>
          <p>Registra aquí la factura del talonario físico para dejar la copia digital al día. Se guardará con una serie de contingencia (serie normal + C) y su propio consecutivo, y podrás imprimirla o guardarla en PDF para enviarla al SENIAT o a tu imprenta.</p>
        </div>
        <div class="form-grid">
          <label>Fecha y hora<input name="fecha" type="datetime-local" value="${local}" required /></label>
          <label>N° de talonario / control<input name="talonario" maxlength="40" placeholder="000123 / 00-000456" /></label>
          <label>Cliente<input name="nombre" maxlength="120" placeholder="Consumidor final" /></label>
          <label>C.I. / RIF<input name="documento" maxlength="15" placeholder="V-12345678" autocapitalize="characters" /></label>
          <label class="span-2">Dirección<input name="direccion" maxlength="180" placeholder="Opcional" /></label>
          <label class="span-2">Descripción de lo facturado<input name="descripcion" maxlength="160" required placeholder="Ej.: compra de víveres" /></label>
          <label>Monto total (Bs)<input name="monto" type="number" min="0.01" step="0.01" required /></label>
          <label>IVA
            <select name="iva">
              <option value="general">General ${money(state.issuer ? state.issuer.iva_rate : 16)}%</option>
              <option value="exento">Exento / no gravado (E)</option>
            </select>
          </label>
          <label class="span-2">Tasa BCV aplicada (Bs / USD)<input name="tasa" type="number" min="0" step="0.0001" value="${Number(state.rate) || 0}" /></label>
        </div>
        <div class="form-actions">
          <button class="btn primary" type="submit">Registrar factura de contingencia</button>
          <button class="btn ghost" type="button" data-open-fiscal>Cancelar</button>
        </div>
      </form>`;
  }

  async function saveContingency(form) {
    const fechaRaw = form.elements.fecha.value;
    const fecha = fechaRaw ? new Date(fechaRaw).getTime() : Date.now();
    try {
      const invoice = await Fiscal.issueManualInvoice({
        fecha,
        cliente: {
          nombre: form.elements.nombre.value,
          documento: form.elements.documento.value,
          direccion: form.elements.direccion.value
        },
        descripcion: form.elements.descripcion.value,
        monto: Number(form.elements.monto.value),
        ivaTipo: form.elements.iva.value,
        talonario: form.elements.talonario.value,
        tasa: Number(form.elements.tasa.value)
      });
      toast(`Factura de contingencia ${invoice.numero_completo} registrada`);
      await openFiscal('list');
    } catch (error) {
      toast(error && error.message ? error.message : 'No se pudo registrar');
    }
  }

  async function openReports() {
    const [sales, items] = await Promise.all([
      DB.getAll('sales'),
      DB.getAll('sale_items')
    ]);
    state.reportSales = sales;
    state.reportItems = items;
    if (!state.reportMonth) state.reportMonth = monthKey(new Date());
    openModal(`Ganancias por producto · ${capitalize(monthRange(state.reportMonth).label)}`, reportHtml(state.reportMonth), { wide: true });
  }

  function shiftReportMonth(delta) {
    const range = monthRange(state.reportMonth || monthKey(new Date()));
    const base = new Date(range.start);
    base.setMonth(base.getMonth() + Number(delta));
    const next = monthKey(base);
    if (next > monthKey(new Date())) return;
    state.reportMonth = next;
    openReports();
  }

  // ---------- UI helpers ----------
  let toastTimer = null;
  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2800);
  }

  function openModal(title, html, options = {}) {
    state.modalLocked = options.locked === true;
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = html;
    $('#modal').hidden = false;
    const close = $('#modal-close');
    if (close) close.hidden = state.modalLocked;
    const card = document.querySelector('.modal-card');
    if (card) {
      card.classList.toggle('wide', Boolean(options.wide));
      card.scrollTop = 0;
    }
  }

  function closeModal(force) {
    if (state.modalLocked && !force) return;
    state.modalLocked = false;
    $('#modal-close').hidden = false;
    $('#modal').hidden = true;
  }

  function showReceipt({ sale, items, payments, fiado, fiadoMoneda, customer, invoice, change }) {
    const rows = items.map((item) => {
      const product = productById(item.product_id);
      const weighted = isWeighted(product);
      return `<tr>
        <td>${esc(product ? product.nombre : 'Producto')}${weighted ? `<div class="muted small">Bs ${money(item.precio_unitario)} / kg</div>` : ''}</td>
        <td class="num">${esc(product ? quantityText(product, item.cantidad) : qtyText(item.cantidad))}</td>
        <td class="num">Bs ${money(item.subtotal)}</td>
      </tr>`;
    }).join('');

    const payRows = payments.map((payment) => `
      <tr>
        <td>${esc(METHOD_LABELS[payment.metodo] || payment.metodo)}${payment.referencia ? ' · ' + esc(payment.referencia) : ''}</td>
        <td class="num">${payment.moneda === 'USD' ? 'USD ' : 'Bs '}${money(payment.monto)}</td>
      </tr>`).join('');

    const fiadoValue = fiadoMoneda === 'USD' ? fiado / (sale.tasa_usd || state.rate) : fiado;
    const fiadoRow = fiado > 0.005
      ? `<div class="receipt-total"><span>Fiado${customer ? ' · ' + esc(customerName(customer)) : ''}</span><span>${currencyLabel(fiadoMoneda)} ${money(fiadoValue)}${fiadoMoneda === 'USD' ? ` <span class="muted small">(Bs ${money(fiado)})</span>` : ''}</span></div>`
      : '';

    openModal('Venta registrada', `
      <table>
        <thead><tr><th>Producto</th><th class="num">Cant.</th><th class="num">Subtotal</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <div class="receipt-total"><span>Total</span><span>Bs ${money(sale.total)}</span></div>
      <table>
        <thead><tr><th>Pago</th><th class="num">Monto</th></tr></thead>
        <tbody>${payRows || '<tr><td colspan="2" class="muted">Sin pagos registrados.</td></tr>'}</tbody>
      </table>
      ${fiadoRow}
      <div class="receipt-total"><span>Cambio</span><span>Bs ${money(change)}</span></div>
      <p class="muted">Ref. USD: $${money(sale.total / state.rate)} · Tasa Bs ${rateText(state.rate)}</p>
      ${invoice ? `
        <div class="receipt-total"><span>Factura</span><span>${esc(invoice.numero_completo)}</span></div>
        <div class="receipt-actions">
          <button class="btn" type="button" data-view-invoice="${esc(invoice.id)}">Ver factura</button>
          <button class="btn ghost" type="button" data-print-invoice="${esc(invoice.id)}">Imprimir / PDF</button>
        </div>` : `
        <p class="muted small">Factura pendiente: completa los datos fiscales del negocio en <strong>Facturas</strong>.</p>
        <button class="btn ghost" type="button" data-open-fiscal>Configurar facturación</button>`}
      <p class="muted">Venta en cola local; se sincroniza al recuperar la red.</p>
      <button class="btn primary big" type="button" data-close-modal>Nueva venta</button>
    `);
  }

  // ---------- Eventos ----------
  function handleModalClick(event) {
    if (event.target.closest('[data-close-modal]')) {
      closeModal();
      return;
    }
    const fiscalTab = event.target.closest('[data-fiscal-tab]');
    if (fiscalTab) {
      state.fiscalTab = fiscalTab.dataset.fiscalTab;
      applyFiscalTab();
      return;
    }
    if (event.target.closest('[data-fiscal-contingency]')) {
      openModal('Factura de contingencia', contingencyFormHtml());
      return;
    }
    const viewInvoice = event.target.closest('[data-view-invoice]');
    if (viewInvoice) {
      showInvoice(viewInvoice.dataset.viewInvoice);
      return;
    }
    const printBtn = event.target.closest('[data-print-invoice]');
    if (printBtn) {
      printInvoice(printBtn.dataset.printInvoice);
      return;
    }
    if (event.target.closest('[data-open-fiscal]')) {
      state.fiscalTab = 'list';
      openFiscal('list');
      return;
    }
    const noteNew = event.target.closest('[data-note-new]');
    if (noteNew) {
      const invoice = state.invoices.find((row) => row.id === noteNew.dataset.invoiceId);
      if (!invoice) {
        toast('Factura no encontrada');
        return;
      }
      const tipo = noteNew.dataset.noteNew === 'debito' ? 'debito' : 'credito';
      openModal(`${tipo === 'debito' ? 'Nota de débito' : 'Nota de crédito'} · ${invoice.numero_completo}`, noteFormHtml(invoice, tipo));
      return;
    }
    if (event.target.closest('[data-fiscal-verify]')) {
      verifyFiscal();
      return;
    }
    if (event.target.closest('[data-fiscal-pending]')) {
      generatePendingInvoices().catch((error) => {
        toast(error && error.message ? error.message : 'No se pudieron emitir las facturas');
      });
      return;
    }
    const syncAction = event.target.closest('[data-sync-action]');
    if (syncAction) {
      handleSyncAction(syncAction.dataset.syncAction).catch((error) => {
        toast(error && error.message ? error.message : 'No se pudo sincronizar');
      });
      return;
    }
    const chatChip = event.target.closest('[data-chat-q]');
    if (chatChip) {
      sendChat(chatChip.dataset.chatQ);
      return;
    }
    if (event.target.closest('[data-chat-clear]')) {
      state.chat = [{ role: 'bot', text: chatWelcome() }];
      renderChat();
      return;
    }
    if (event.target.closest('[data-ai-config]')) {
      openAiConfig().catch(() => toast('No se pudo abrir la configuración de IA'));
      return;
    }
    if (event.target.closest('[data-ai-test]')) {
      testAiConnection();
      return;
    }
    if (event.target.closest('#product-image-pick')) {
      const input = $('#product-image-input');
      if (input) input.click();
      return;
    }
    if (event.target.closest('#issuer-logo-pick')) {
      const input = $('#issuer-logo-input');
      if (input) input.click();
      return;
    }
    if (event.target.closest('[data-logo-remove]')) {
      setIssuerLogo('');
      return;
    }
    if (event.target.closest('#product-image-remove')) {
      setProductImage('');
      return;
    }
    const tabButton = event.target.closest('[data-tab]');
    if (tabButton) {
      state.productTab = tabButton.dataset.tab;
      applyProductTab();
      return;
    }
    const tabGo = event.target.closest('[data-tab-go]');
    if (tabGo) {
      state.productTab = tabGo.dataset.tabGo;
      if (state.productTab === 'form') resetProductForm();
      applyProductTab();
      const first = $('#product-form [name="nombre"]');
      if (first && state.productTab === 'form') first.focus();
      return;
    }
    const shift = event.target.closest('[data-report-shift]');
    if (shift) {
      shiftReportMonth(shift.dataset.reportShift);
      return;
    }
    const quickWeight = event.target.closest('[data-weight]');
    if (quickWeight) {
      const form = $('#weight-form');
      if (form) {
        form.elements.peso.value = quickWeight.dataset.weight;
        updateWeightPreview();
        form.elements.peso.focus();
        form.elements.peso.select();
      }
      return;
    }
    if (event.target.closest('[data-weight-cancel]')) {
      closeModal();
      return;
    }
    const edit = event.target.closest('[data-edit]');
    if (edit) {
      fillProductForm(edit.dataset.edit);
      return;
    }
    const adjust = event.target.closest('[data-adjust]');
    if (adjust) {
      const form = $('#stock-form');
      if (!form) return;
      form.elements.product_id.value = adjust.dataset.adjust;
      state.productTab = 'stock';
      applyProductTab();
      updateStockPreview(true);
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      form.elements.cantidad.focus();
      form.elements.cantidad.select();
      return;
    }
    if (event.target.id === 'product-new') {
      resetProductForm();
      return;
    }
    const abonar = event.target.closest('[data-abonar]');
    if (abonar) {
      const form = $('#abono-form');
      if (!form) return;
      form.elements.receivable_id.value = abonar.dataset.abonar;
      const receivable = state.receivables.find((row) => row.id === abonar.dataset.abonar);
      if (receivable) {
        form.elements.monto.value = Number(receivable.saldo) || '';
        form.elements.moneda.value = receivable.moneda === 'USD' ? 'USD' : 'VES';
      }
      updateAbonoPreview();
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      form.elements.monto.focus();
      return;
    }
    if (event.target.closest('[data-open-clientes]')) {
      openClientes();
      return;
    }
    const editCustomerButton = event.target.closest('[data-edit-customer]');
    if (editCustomerButton) {
      editCustomer(editCustomerButton.dataset.editCustomer);
      return;
    }
    const toggleCustomerButton = event.target.closest('[data-toggle-customer]');
    if (toggleCustomerButton) {
      toggleCustomer(toggleCustomerButton.dataset.toggleCustomer);
      return;
    }
    if (event.target.closest('[data-cancel-customer]')) {
      state.customerEditingId = null;
      openClientes();
    }
  }

  function handleModalSubmit(event) {
    const form = event.target.closest('form');
    if (!form) return;
    // Ojo: un input llamado "id" puede tapar form.id; usamos el atributo.
    const formId = form.getAttribute('id');

    if (formId === 'product-form') {
      event.preventDefault();
      saveProduct(form);
    } else if (formId === 'chat-form') {
      event.preventDefault();
      sendChat();
    } else if (formId === 'stock-form') {
      event.preventDefault();
      registerStockAdjustment(form);
    } else if (formId === 'merma-form') {
      event.preventDefault();
      registerMerma(form);
    } else if (formId === 'abono-form') {
      event.preventDefault();
      registerAbono(form);
    } else if (formId === 'customer-form') {
      event.preventDefault();
      saveCustomer(form);
    } else if (formId === 'weight-form') {
      event.preventDefault();
      applyWeight(form);
    } else if (formId === 'fiscal-form') {
      event.preventDefault();
      saveFiscalConfig(form);
    } else if (formId === 'business-form') {
      event.preventDefault();
      saveBusinessSetup(form);
    } else if (formId === 'ai-config-form') {
      event.preventDefault();
      saveAiConfig(form);
    } else if (formId === 'fiscal-note-form') {
      event.preventDefault();
      saveFiscalNote(form);
    } else if (formId === 'contingency-form') {
      event.preventDefault();
      saveContingency(form);
    }
  }

  function bind() {
    $('#search').addEventListener('input', (event) => {
      state.search = event.target.value;
      renderProducts();
    });

    $('#search').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      const first = document.querySelector('#products .card');
      if (!first) return;
      const product = productById(first.dataset.id);
      if (product) addToCart(product);
    });

    $('#products').addEventListener('click', (event) => {
      const card = event.target.closest('.card');
      if (!card) return;
      const product = productById(card.dataset.id);
      if (product) addToCart(product);
    });

    $('#cart-lines').addEventListener('click', (event) => {
      const button = event.target.closest('[data-act]');
      if (!button) return;
      const line = button.closest('.line');
      if (!line) return;
      const productId = line.dataset.id;
      const act = button.dataset.act;
      const current = state.cart.get(productId);

      if (act === 'inc' && current) {
        if (isWeighted(current.product)) setQty(productId, current.qty + 0.1);
        else addToCart(current.product);
      }
      if (act === 'dec' && current) {
        if (isWeighted(current.product)) {
          const next = roundKg(current.qty - 0.1);
          if (next < 0.01) removeLine(productId);
          else setQty(productId, next);
        } else if (current.qty <= 1) {
          removeLine(productId);
        } else {
          setQty(productId, current.qty - 1);
        }
      }
      if (act === 'del') removeLine(productId);
    });

    $('#cart-lines').addEventListener('change', (event) => {
      if (!event.target.classList.contains('qty')) return;
      const line = event.target.closest('.line');
      if (!line) return;
      const current = state.cart.get(line.dataset.id);
      if (!current) return;
      const raw = Number(event.target.value) || 0;
      setQty(line.dataset.id, isWeighted(current.product) ? raw / 1000 : raw);
    });

    $('#cliente-select').addEventListener('change', (event) => {
      state.selectedCustomerId = event.target.value || '';
      if (!state.selectedCustomerId && state.fiado > 0) {
        state.fiado = 0;
        toast('Se quitó el fiado: no hay cliente seleccionado');
      }
      renderAll();
    });

    $('#fiado-currency').addEventListener('change', (event) => {
      state.fiadoCurrency = event.target.value === 'USD' ? 'USD' : 'VES';
      renderAll();
    });

    $('#btn-add-pay').addEventListener('click', addPayment);
    $('#pay-method').addEventListener('change', (event) => {
      const currency = METHOD_CURRENCY[event.target.value];
      if (currency) $('#pay-currency').value = currency;
    });
    $('#pay-amount').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); addPayment(); }
    });

    $('#pay-list').addEventListener('click', (event) => {
      const button = event.target.closest('.rm');
      if (button) removePayment(Number(button.dataset.index));
    });

    $('#btn-fiado').addEventListener('click', toggleFiado);
    $('#btn-checkout').addEventListener('click', checkout);
    $('#btn-close-cash').addEventListener('click', closeCash);
    $('#btn-products').addEventListener('click', () => openProducts('catalog'));
    $('#stock-alert').addEventListener('click', () => openProducts('catalog'));
    $('#btn-clientes').addEventListener('click', openClientes);
    $('#btn-fiados').addEventListener('click', openFiados);
    $('#btn-fiscal').addEventListener('click', () => openFiscal('list'));
    $('#btn-business').addEventListener('click', () => openBusinessSetup());
    $('#btn-reports').addEventListener('click', openReports);
    $('#btn-assistant').addEventListener('click', openAssistant);
    $('#btn-sync').addEventListener('click', openSync);
    $('#btn-bcv').addEventListener('click', () => fetchBcvRate({ silent: false }));
    $('#btn-theme').addEventListener('click', toggleTheme);

    $('#btn-rate-edit').addEventListener('click', () => {
      const input = $('#rate-input');
      input.readOnly = false;
      input.classList.add('editing');
      input.focus();
      input.select();
    });
    $('#rate-input').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') event.target.blur();
    });
    $('#rate-input').addEventListener('blur', (event) => {
      event.target.readOnly = true;
      event.target.classList.remove('editing');
    });

    $('#btn-menu').addEventListener('click', () => {
      const nav = $('#nav-actions');
      const open = nav.classList.toggle('open');
      $('#btn-menu').setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    $('#nav-actions').addEventListener('click', (event) => {
      if (!event.target.closest('button')) return;
      $('#nav-actions').classList.remove('open');
      $('#btn-menu').setAttribute('aria-expanded', 'false');
    });

    $('#mini-cart').addEventListener('click', () => {
      document.querySelector('.cart').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    $('#modal-close').addEventListener('click', () => closeModal());
    $('#modal').addEventListener('click', (event) => {
      if (event.target.id === 'modal') closeModal();
    });

    const modalBody = $('#modal-body');
    modalBody.addEventListener('click', handleModalClick);
    modalBody.addEventListener('submit', handleModalSubmit);
    modalBody.addEventListener('input', (event) => {
      if (event.target.closest('#product-form')) updatePricePreview();
      if (event.target.closest('#stock-form')) updateStockPreview();
      if (event.target.closest('#weight-form')) updateWeightPreview();
      if (event.target.closest('#merma-form')) updateMermaPreview();
      if (event.target.closest('#abono-form')) updateAbonoPreview();
      if (event.target.closest('#business-form') && event.target.name === 'razon_social') {
        const logoField = document.querySelector('#business-form [name="logo"]');
        if (logoField && !logoField.value) setIssuerLogo('');
      }
      if (event.target.id === 'customer-search') {
        const rows = $('#customer-rows');
        if (rows) rows.innerHTML = customerRowsHtml(event.target.value);
      }
      if (event.target.id === 'invoice-search') {
        const rows = $('#invoice-rows');
        if (rows) rows.innerHTML = invoiceRowsHtml(event.target.value);
      }
    });
    modalBody.addEventListener('change', (event) => {
      if (event.target.id === 'product-image-input') {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        handleProductImage(file);
        return;
      }
      if (event.target.id === 'issuer-logo-input') {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        handleIssuerLogo(file);
        return;
      }
      if (event.target.id === 'ai-provider') {
        applyAiPreset(event.target.value);
        return;
      }
      if (event.target.closest('#stock-form') && event.target.name === 'product_id') {
        updateStockPreview(true);
        return;
      }
      if (event.target.id === 'report-month') {
        state.reportMonth = event.target.value || monthKey(new Date());
        openReports();
        return;
      }
      if (event.target.id === 'report-sort') {
        state.reportSort = event.target.value;
        openReports();
        return;
      }
      if (event.target.closest('#product-form')) {
        if (event.target.name === 'por_peso' && event.target.checked) {
          const form = event.target.form;
          if (form) form.elements.unidad.value = 'kg';
        }
        updatePricePreview();
      }
      if (event.target.closest('#weight-form')) updateWeightPreview();
      if (event.target.closest('#abono-form')) {
        if (event.target.name === 'receivable_id') {
          const form = $('#abono-form');
          const receivable = state.receivables.find((row) => row.id === event.target.value);
          if (form && receivable) {
            form.elements.moneda.value = receivable.moneda === 'USD' ? 'USD' : 'VES';
          }
        }
        if (event.target.name === 'metodo' && METHOD_CURRENCY[event.target.value]) {
          const form = $('#abono-form');
          if (form) form.elements.moneda.value = METHOD_CURRENCY[event.target.value];
        }
        updateAbonoPreview();
      }
    });

    $('#rate-input').addEventListener('change', async (event) => {
      const ok = await setManualRate(event.target.value);
      if (!ok) {
        event.target.value = state.rate;
        toast('Tasa inválida');
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeModal();
    });
  }

  // ---------- Arranque ----------
  async function init() {
    await DB.seedIfEmpty();
    await loadCachedRate();
    await refreshState();

    $('#rate-input').value = state.rate;
    updateRateUi();

    bind();
    applyTheme(currentTheme(), false);
    renderAll();
    if (!state.issuer) openBusinessSetup({ firstRun: true });
    Sync.onApplied = async () => {
      await loadCachedRate();
      updateRateUi();
      await refreshState();
      renderAll();
      closeSetupIfSynced();
      window.dispatchEvent(new CustomEvent('bodegas:changed'));
    };
    Sync.onReset = async () => {
      state.cart.clear();
      state.fiado = 0;
      await refreshState();
      renderAll();
      closeSetupIfSynced();
      window.dispatchEvent(new CustomEvent('bodegas:changed'));
    };
    Sync.init({ url: CONFIG.supabaseUrl, key: CONFIG.supabaseKey });
    Sync.autoConnect().catch(() => {});

    // Si el usuario no eligió un tema, sigue el cambio del sistema en vivo.
    const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    if (media) {
      const followSystem = (event) => {
        let saved = null;
        try {
          saved = localStorage.getItem(THEME_KEY);
        } catch (error) {
          // Sin acceso a localStorage: se mantiene el tema actual.
        }
        if (saved !== 'light' && saved !== 'dark') {
          applyTheme(event.matches ? 'dark' : 'light', false);
        }
      };
      if (media.addEventListener) media.addEventListener('change', followSystem);
      else if (media.addListener) media.addListener(followSystem);
    }

    // Tasa BCV al abrir, si hay red y aún no se consultó hoy.
    const fetchedAt = state.rateInfo && state.rateInfo.fetchedAt ? state.rateInfo.fetchedAt : 0;
    const stale = Date.now() - fetchedAt > 6 * 60 * 60 * 1000;
    if (navigator.onLine && stale) fetchBcvRate({ silent: true });

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('service-worker.js').catch(() => {});
    }

    window.dispatchEvent(new CustomEvent('bodegas:ready'));
  }

  // Pruebas manuales desde la consola:
  // window.POS.stock() -> stock calculado; window.POS.reset() -> borra la base local.
  window.POS = {
    stock: () => Object.fromEntries(state.stock),
    rate: () => state.rate,
    theme: () => currentTheme(),
    state,
    assistant(question) {
      openAssistant();
      if (question) sendChat(question);
    },
    async reset() {
      indexedDB.deleteDatabase('bodegas-pos');
      location.reload();
    }
  };

  document.addEventListener('DOMContentLoaded', init);
})();
