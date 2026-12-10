/* Admin vehicle list — search, filter, paginate, toggle, delete. */
(function () {
  'use strict';
  var esc = function (v) { return (v === null || v === undefined) ? '' : String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); };
  var aed = function (n) { return 'AED ' + (Number(n) || 0).toLocaleString('en-US'); };
  var km = function (n) { return (Number(n) || 0).toLocaleString('en-US') + ' km'; };
  // created_at/sold_at come back as SQLite's naive "YYYY-MM-DD HH:MM:SS" in UTC —
  // inject "T" + "Z" so Date parses it as UTC and formats in the viewer's local time.
  var fmtDateTime = function (s) {
    if (!s) return '';
    var d = new Date(String(s).replace(' ', 'T') + 'Z');
    if (isNaN(d)) return s;
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) +
      ', ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };

  var tbody = document.getElementById('vehiclesTbody');
  var pager = document.getElementById('adminPagination');
  var search = document.getElementById('adminSearch');
  var statusSel = document.getElementById('statusFilter');
  var sortSel = document.getElementById('sortSelect');
  var pageSizeSel = document.getElementById('pageSizeSelect');

  // Remembered per-browser so the admin doesn't have to reselect it every visit.
  var PAGE_SIZE_KEY = 'dxa-vehicles-page-size';
  var savedLimit = 12;
  try {
    var raw = parseInt(localStorage.getItem(PAGE_SIZE_KEY), 10);
    if ([12, 24, 50].indexOf(raw) !== -1) savedLimit = raw;
  } catch (e) { /* localStorage unavailable — fall back to default */ }
  if (pageSizeSel) pageSizeSel.value = String(savedLimit);

  // Dedicated pages (Sold Vehicles / Available Vehicles) lock the status filter
  // to that value and hide the dropdown, since the whole page is that view.
  var LOCKED_STATUS = location.pathname === '/admin/vehicles/sold' ? 'sold'
    : location.pathname === '/admin/vehicles/available' ? 'available'
    : location.pathname === '/admin/vehicles/reserved' ? 'reserved'
    : location.pathname === '/admin/vehicles/coming-soon' ? 'coming_soon' : '';

  var state = { page: 1, q: '', status: LOCKED_STATUS, sort: 'newest', limit: savedLimit, make: '', model: '', year: '', color: '', price_min: '', price_max: '', mileage_max: '' };
  var headingEl = document.getElementById('vehiclesHeading');
  var countEl = document.getElementById('vehiclesCount');
  if (headingEl && LOCKED_STATUS === 'sold') headingEl.textContent = 'Sold Vehicles';
  else if (headingEl && LOCKED_STATUS === 'available') headingEl.textContent = 'Available Vehicles';
  else if (headingEl && LOCKED_STATUS === 'reserved') headingEl.textContent = 'Reserved Vehicles';
  else if (headingEl && LOCKED_STATUS === 'coming_soon') headingEl.textContent = 'Coming Soon Vehicles';

  var VIEW = '<svg viewBox="0 0 24 24"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
  var EDIT = '<svg viewBox="0 0 24 24"><path d="M4 20h4l10-10-4-4L4 16v4zM14 6l4 4"/></svg>';
  var AD = '<svg viewBox="0 0 24 24"><path d="M3 11v2a1 1 0 001 1h2l5 4V6L6 10H4a1 1 0 00-1 1zm13-3a5 5 0 010 8m3-11a9 9 0 010 14"/></svg>';
  var DEL = '<svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3m-8 0l1 13h8l1-13"/></svg>';
  var DUP = '<svg viewBox="0 0 24 24"><path d="M8 8V5a2 2 0 012-2h9a2 2 0 012 2v9a2 2 0 01-2 2h-3M8 8H5a2 2 0 00-2 2v9a2 2 0 002 2h9a2 2 0 002-2v-3M8 8h5a2 2 0 012 2v5"/></svg>';

  var toggle = document.getElementById('advFilterToggle');
  var panel = document.getElementById('advFilterPanel');
  var makeSel = document.getElementById('af-make');
  var modelSel = document.getElementById('af-model');
  var yearSel = document.getElementById('af-year');
  var colorSel = document.getElementById('af-color');
  var priceMin = document.getElementById('af-price-min');
  var priceMax = document.getElementById('af-price-max');
  var mileageMax = document.getElementById('af-mileage');
  var modelsByMake = {};

  function fillSelect(sel, values) {
    var first = sel.options[0] ? sel.options[0].outerHTML : '<option value="">All</option>';
    sel.innerHTML = first + values.map(function (v) {
      return '<option value="' + esc(v) + '">' + esc(v) + '</option>';
    }).join('');
  }

  function populateModels(make) {
    var models = modelsByMake[make] || [];
    if (!make || !models.length) {
      modelSel.innerHTML = '<option value="">All models</option>';
      modelSel.disabled = true; return;
    }
    modelSel.disabled = false;
    fillSelect(modelSel, models);
  }

  async function loadFilterMeta() {
    try {
      var f = await DXA.api.get('/admin/api/vehicles/filters');
      modelsByMake = f.modelsByMake || {};
      fillSelect(makeSel, f.makes || []);
      fillSelect(yearSel, f.years || []);
      fillSelect(colorSel, f.colors || []);
    } catch (e) { /* keep defaults */ }
  }

  var loadSeq = 0;
  async function load() {
    // Keep the current rows on screen (dimmed) while the new results load,
    // and ignore answers that arrive after a newer search was started.
    var seq = ++loadSeq;
    if (tbody.querySelector('tr[data-id]')) tbody.style.opacity = '0.5';
    else tbody.innerHTML = '<tr><td colspan="11" class="muted ta-center">Loading…</td></tr>';
    var p = new URLSearchParams();
    if (state.q) p.set('q', state.q);
    if (state.status) p.set('status', state.status);
    if (state.sort) p.set('sort', state.sort);
    ['make', 'model', 'year', 'color', 'price_min', 'price_max', 'mileage_max'].forEach(function (k) {
      if (state[k]) p.set(k, state[k]);
    });
    p.set('page', state.page); p.set('limit', state.limit);
    try {
      var res = await DXA.api.get('/admin/api/vehicles?' + p.toString());
      if (seq !== loadSeq) return;
      render(res.data, res.pagination);
    } catch (e) {
      if (seq !== loadSeq) return;
      tbody.innerHTML = '<tr><td colspan="11" class="muted ta-center">Failed to load.</td></tr>';
    } finally {
      if (seq === loadSeq) tbody.style.opacity = '';
    }
  }

  function render(rows, pagination) {
    if (countEl) countEl.textContent = (pagination.total || 0) + ' listing' + (pagination.total === 1 ? '' : 's');
    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="11" class="muted ta-center" style="padding:30px">No vehicles found. <a class="link-btn" href="/admin/vehicles/new">Add one →</a></td></tr>';
      pager.innerHTML = ''; return;
    }
    tbody.innerHTML = rows.map(function (v) {
      var img = v.primary_image || '/images/placeholders/car-a.svg';
      return '<tr data-id="' + v.id + '">' +
        '<td><a class="cell-vehicle" href="/admin/vehicles/' + v.id + '/edit"><img src="' + esc(img) + '" alt="' + esc(v.title) + '">' +
          '<div><div class="cv-title">' + esc(v.title) + '</div><div class="cv-sub">' + esc(v.make) + ' ' + esc(v.model) + ' · ' + (v.image_count || 0) + ' photos</div></div></a></td>' +
        '<td>' + esc(v.year) + '</td>' +
        '<td class="price-cell">' + aed(v.price) + '</td>' +
        '<td>' + km(v.mileage) + '</td>' +
        '<td class="muted">' + esc(fmtDateTime(v.created_at)) + '</td>' +
        '<td><label class="switch"><input type="checkbox" data-reserved ' + (v.is_reserved ? 'checked' : '') + '></label></td>' +
        '<td><label class="switch"><input type="checkbox" data-coming-soon ' + (v.is_coming_soon ? 'checked' : '') + '></label></td>' +
        '<td><label class="switch"><input type="checkbox" data-sold ' + (v.is_sold ? 'checked' : '') + '></label></td>' +
        '<td class="muted">' + esc(fmtDateTime(v.sold_at)) + '</td>' +
        '<td><label class="switch"><input type="checkbox" data-published ' + (v.is_published ? 'checked' : '') + '></label></td>' +
        '<td><div class="row-actions">' +
          '<a class="icon-btn" href="/vehicle/' + v.id + '" target="_blank" rel="noopener" title="View on website">' + VIEW + '</a>' +
          '<a class="icon-btn" href="/admin/vehicles/' + v.id + '/edit" title="Edit">' + EDIT + '</a>' +
          '<a class="icon-btn" href="/admin/ad-builder?vehicle=' + v.id + '" title="Make ad" aria-label="Make ad">' + AD + '</a>' +
          '<button class="icon-btn" data-dup="' + v.id + '" title="Duplicate">' + DUP + '</button>' +
          '<button class="icon-btn danger" data-del="' + v.id + '" title="Delete">' + DEL + '</button>' +
        '</div></td></tr>';
    }).join('');
    bindRows();
    renderPager(pagination);
  }

  function bindRows() {
    tbody.querySelectorAll('tr[data-id]').forEach(function (tr) {
      var id = tr.getAttribute('data-id');
      tr.querySelector('[data-reserved]').addEventListener('change', function () {
        patch(id, { is_reserved: this.checked ? 1 : 0 }, this.checked ? 'Marked as reserved' : 'Reservation removed');
      });
      tr.querySelector('[data-coming-soon]').addEventListener('change', function () {
        patch(id, { is_coming_soon: this.checked ? 1 : 0 }, this.checked ? 'Marked as coming soon' : 'Coming soon removed');
      });
      tr.querySelector('[data-sold]').addEventListener('change', function () {
        patch(id, { is_sold: this.checked ? 1 : 0 }, this.checked ? 'Marked as sold' : 'Marked as available');
      });
      tr.querySelector('[data-published]').addEventListener('change', function () {
        patch(id, { is_published: this.checked ? 1 : 0 }, this.checked ? 'Published to inventory' : 'Hidden from inventory');
      });
      tr.querySelector('[data-del]').addEventListener('click', async function () {
        if (!(await DXA.confirm('Delete this vehicle and all its images? This cannot be undone.'))) return;
        try { await DXA.api.send('/admin/api/vehicles/' + id, 'DELETE'); DXA.toast('Vehicle deleted', 'success'); load(); }
        catch (e) { DXA.toast(e.message, 'error'); }
      });
      tr.querySelector('[data-dup]').addEventListener('click', async function () {
        if (!(await DXA.confirm('Duplicate this listing? A new unpublished copy with the same photos will be created.'))) return;
        try {
          var res = await DXA.api.send('/admin/api/vehicles/' + id + '/duplicate', 'POST');
          DXA.toast('Vehicle duplicated', 'success');
          location.href = res.redirect || '/admin/vehicles';
        } catch (e) { DXA.toast(e.message, 'error'); }
      });
    });
  }

  async function patch(id, body, msg) {
    try { await DXA.api.send('/admin/api/vehicles/' + id, 'PATCH', body); DXA.toast(msg, 'success'); }
    catch (e) { DXA.toast(e.message, 'error'); load(); }
  }

  function renderPager(p) {
    if (!p || p.totalPages <= 1) { pager.innerHTML = ''; return; }
    var html = '<button data-page="' + (p.page - 1) + '" ' + (p.page <= 1 ? 'disabled' : '') + '>‹</button>';
    for (var i = 1; i <= p.totalPages; i++) html += '<button data-page="' + i + '" class="' + (i === p.page ? 'active' : '') + '">' + i + '</button>';
    html += '<button data-page="' + (p.page + 1) + '" ' + (p.page >= p.totalPages ? 'disabled' : '') + '>›</button>';
    pager.innerHTML = html;
    pager.querySelectorAll('button[data-page]').forEach(function (b) {
      b.addEventListener('click', function () { if (!b.disabled) { state.page = Number(b.getAttribute('data-page')); load(); } });
    });
  }

  var debounce = function (fn, w) { var t; return function () { var a = arguments, c = this; clearTimeout(t); t = setTimeout(function () { fn.apply(c, a); }, w); }; };
  search.addEventListener('input', debounce(function () { state.q = search.value.trim(); state.page = 1; load(); }, 200));
  statusSel.addEventListener('change', function () { state.status = statusSel.value; state.page = 1; load(); });
  sortSel.addEventListener('change', function () { state.sort = sortSel.value; state.page = 1; load(); });
  if (pageSizeSel) {
    pageSizeSel.addEventListener('change', function () {
      state.limit = parseInt(pageSizeSel.value, 10) || 12;
      state.page = 1;
      try { localStorage.setItem(PAGE_SIZE_KEY, String(state.limit)); } catch (e) { /* ignore */ }
      load();
    });
  }

  var exportBtn = document.getElementById('exportBtn');
  if (exportBtn) {
    exportBtn.addEventListener('click', function () {
      // Same filters as the on-screen list, minus pagination — the export
      // covers every matching row, not just the current page.
      var p = new URLSearchParams();
      if (state.q) p.set('q', state.q);
      if (state.status) p.set('status', state.status);
      if (state.sort) p.set('sort', state.sort);
      ['make', 'model', 'year', 'color', 'price_min', 'price_max', 'mileage_max'].forEach(function (k) {
        if (state[k]) p.set(k, state[k]);
      });
      window.location.href = '/admin/api/vehicles/export?' + p.toString();
    });
  }

  if (toggle && panel) {
    toggle.addEventListener('click', function () { panel.hidden = !panel.hidden; });
  }
  makeSel.addEventListener('change', function () { populateModels(makeSel.value); modelSel.value = ''; });
  var applyBtn = document.getElementById('advFilterApply');
  if (applyBtn) applyBtn.addEventListener('click', function () {
    state.make = makeSel.value;
    state.model = modelSel.value;
    state.year = yearSel.value;
    state.color = colorSel.value;
    state.price_min = priceMin.value;
    state.price_max = priceMax.value;
    state.mileage_max = mileageMax.value;
    state.page = 1;
    load();
  });
  var resetBtn = document.getElementById('advFilterReset');
  if (resetBtn) resetBtn.addEventListener('click', function () {
    makeSel.value = ''; populateModels(''); yearSel.value = ''; colorSel.value = '';
    priceMin.value = ''; priceMax.value = ''; mileageMax.value = '';
    state.make = state.model = state.year = state.color = state.price_min = state.price_max = state.mileage_max = '';
    state.page = 1;
    load();
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  function init() {
    if (LOCKED_STATUS && statusSel) statusSel.hidden = true;
    loadFilterMeta();
    load();
  }
})();
