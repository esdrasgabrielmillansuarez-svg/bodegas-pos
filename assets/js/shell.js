/* ============================================================
 * shell.js · navegación del shell Helios
 * Cambia entre Resumen y Venta, marca el ítem activo y deja
 * intactos los botones de módulos que ya maneja pos.js.
 * ============================================================ */
(function () {
  'use strict';

  const VIEW_KEY = 'bodegas-view';

  const VIEWS = {
    dashboard: {
      section: 'view-dashboard',
      title: 'Resumen',
      subtitle: 'Tu bodega, en una mirada'
    },
    venta: {
      section: 'view-venta',
      title: 'Venta',
      subtitle: 'Cobra rápido, sin salir del panel'
    }
  };

  let current = 'dashboard';

  function $(selector, root) {
    return (root || document).querySelector(selector);
  }

  function $$(selector, root) {
    return Array.from((root || document).querySelectorAll(selector));
  }

  function savedView() {
    try {
      const value = localStorage.getItem(VIEW_KEY);
      return value === 'venta' ? 'venta' : 'dashboard';
    } catch (error) {
      return 'dashboard';
    }
  }

  function closeMenu() {
    const nav = $('#nav-actions');
    const menu = $('#btn-menu');
    if (nav) nav.classList.remove('open');
    if (menu) menu.setAttribute('aria-expanded', 'false');
  }

  function markActive(view) {
    $$('#nav-actions [data-nav]').forEach((button) => {
      const active = button.dataset.nav === view;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-current', active ? 'page' : 'false');
    });
  }

  function show(view, options) {
    const next = VIEWS[view] ? view : 'dashboard';
    current = next;

    Object.keys(VIEWS).forEach((key) => {
      const section = document.getElementById(VIEWS[key].section);
      if (section) section.classList.toggle('is-active', key === next);
    });

    const title = $('#page-title');
    const subtitle = $('#page-subtitle');
    if (title) title.textContent = VIEWS[next].title;
    if (subtitle) subtitle.textContent = VIEWS[next].subtitle;

    markActive(next);
    closeMenu();

    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch (error) {
      // Modo privado: la vista dura la sesión.
    }

    if (next === 'venta' && !(options && options.silent)) {
      const search = $('#search');
      if (search) {
        requestAnimationFrame(() => {
          try {
            search.focus({ preventScroll: true });
          } catch (error) {
            search.focus();
          }
        });
      }
    }

    const dashboard = $('#view-dashboard');
    if (dashboard && !dashboard.hidden) {
      // Aviso para que el resumen recalcule al volver.
      window.dispatchEvent(new CustomEvent('bodegas:view', { detail: { view: next } }));
    }
  }

  function syncBusinessName() {
    const brand = $('.brand strong');
    const name = brand && brand.textContent.trim() ? brand.textContent.trim() : 'Bodegas';
    const initial = name.charAt(0).toUpperCase() || 'B';

    const chips = ['#user-business', '#dash-business-name'];
    chips.forEach((selector) => {
      const el = $(selector);
      if (el) el.textContent = name;
    });

    const avatar = $('#user-avatar');
    if (avatar) {
      const logoImg = $('.logo img');
      const logoSrc = logoImg ? logoImg.getAttribute('src') : '';
      avatar.classList.toggle('has-logo', Boolean(logoSrc));
      avatar.innerHTML = logoSrc ? `<img src="${logoSrc}" alt="" />` : initial;
    }
  }

  function bind() {
    $$('#nav-actions [data-nav]').forEach((button) => {
      button.addEventListener('click', () => show(button.dataset.nav));
    });

    // Botones del resumen que reutilizan los módulos ya existentes.
    const openers = {
      '[data-open-assistant]': '#btn-assistant',
      '[data-open-products]': '#btn-products',
      '[data-open-reports]': '#btn-reports',
      '[data-open-fiados]': '#btn-fiados',
      '[data-open-fiscal]': '#btn-fiscal'
    };

    document.addEventListener('click', (event) => {
      const key = Object.keys(openers).find((selector) => event.target.closest(selector));
      if (!key) return;
      event.preventDefault();
      const target = $(openers[key]);
      if (target) target.click();
    });

    // Preguntas rápidas del resumen: abren el asistente con la pregunta lista.
    document.addEventListener('click', (event) => {
      const chip = event.target.closest('[data-ask]');
      if (!chip) return;
      event.preventDefault();
      const question = chip.dataset.ask || '';
      if (window.POS && typeof window.POS.assistant === 'function') {
        window.POS.assistant(question);
      } else {
        const target = $('#btn-assistant');
        if (target) target.click();
      }
    });

    // El mini-carrito debe llevar a la venta antes de desplazarse.
    const mini = $('#mini-cart');
    if (mini) {
      mini.addEventListener('click', () => show('venta', { silent: true }));
    }

    // Cerrar el menú móvil al tocar fuera o con Escape.
    document.addEventListener('click', (event) => {
      const nav = $('#nav-actions');
      const menu = $('#btn-menu');
      if (!nav || !nav.classList.contains('open')) return;
      if (nav.contains(event.target) || (menu && menu.contains(event.target))) return;
      closeMenu();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeMenu();
    });

    // Si el nombre del negocio cambia (alta o sincronización), se refleja en el shell.
    const brand = $('.brand strong');
    if (brand && 'MutationObserver' in window) {
      const observer = new MutationObserver(syncBusinessName);
      observer.observe(brand, { childList: true, characterData: true, subtree: true });
    }
  }

  function init() {
    bind();
    syncBusinessName();
    show(savedView(), { silent: true });

    // Al volver a la pestaña, recalcular el resumen si está visible.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && current === 'dashboard') {
        window.dispatchEvent(new CustomEvent('bodegas:view', { detail: { view: 'dashboard' } }));
      }
    });
  }

  window.BodegasShell = { show, current: () => current };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
