import {
  clearPendingVaultChanges,
  isOfflineError,
  loadPendingVaultChanges,
  mergePendingVaultRecords,
  savePendingVaultChanges
} from './vault-offline.mjs';

(function () {
  'use strict';

  const TABS = ['Valija', 'Compras', 'Gastos'];
  const ACTOR_KEY = 'travelapp.vault.actor.v1';
  let viewState = null;

  function escapeHtml(value = '') {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function createId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return `vault-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function emptyState() {
    return {
      container: null,
      tab: 'Valija',
      records: { Valija: [], Compras: [], Gastos: [] },
      baselines: {},
      conflicts: [],
      actor: window.TravelFirebase.auth.currentUser?.displayName || window.TravelFirebase.auth.currentUser?.email || '',
      authorized: Boolean(window.TravelFirebase.auth.currentUser),
      dirty: false,
      hasPendingOffline: false,
      busy: false,
      status: '',
      statusKind: 'info',
      balanceUSD: localStorage.getItem('travelapp.balance.usd') || '0',
      montoInicial: localStorage.getItem('travelapp.monto.inicial') || '0',
      montoInicialMoneda: localStorage.getItem('travelapp.monto.inicial.moneda') || 'USD',
      expandedGastoId: null,
      filterCategoria: '',
      filterMoneda: '',
      editingGastoId: null,
      editingRecord: null
    };
  }

  function setStatus(message, kind = 'info') {
    viewState.status = message;
    viewState.statusKind = kind;
  }

  function parseRecord(tab, record) {
    if (tab === 'Valija' || tab === 'Compras') {
      return { ...record, cantidad: record.cantidad || '1' };
    }
    return {
      ...record,
      importe_minor_units: record.importe_minor_units || '0',
      moneda: record.moneda || 'EUR',
      participantes: record.participantes || ''
    };
  }

  async function loadCurrentTab() {
    viewState.busy = true;
    const tab = viewState.tab;
    const pending = loadPendingVaultChanges(tab);
    setStatus(`Descargando ${tab}…`);
    draw();

    try {
      const remoteRecords = await window.TravelFirestore.loadVaultRecords(tab);
      viewState.baselines[tab] = new Map(remoteRecords.map(record => [record.id, { ...record }]));
      const merged = mergePendingVaultRecords(remoteRecords, pending);
      viewState.records[tab] = merged.records.map(parseRecord.bind(null, tab));
      viewState.conflicts = viewState.conflicts.filter(conflict => conflict.tab !== tab);
      viewState.hasPendingOffline = merged.hasPending;
      viewState.dirty = merged.hasPending;
      viewState.lastSync = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      if (merged.hasPending) {
        viewState.busy = false;
        await saveAll({ fromAutoRetry: true });
        return;
      }

      setStatus(`${tab} actualizado desde Firestore ${viewState.lastSync}.`, 'success');
    } catch (error) {
      if (pending && Array.isArray(pending.records)) {
        viewState.records[tab] = pending.records.map(parseRecord.bind(null, tab));
        viewState.hasPendingOffline = true;
        viewState.dirty = true;
        setStatus('Sin conexión. Mostrando cambios guardados en el teléfono; tocá Reintentar cuando tengas internet.', 'warning');
      } else {
        setStatus(error.message || `No se pudo descargar ${tab}.`, 'error');
      }
    } finally {
      viewState.busy = false;
      draw();
    }
  }

  async function saveAll({ fromAutoRetry = false } = {}) {
    if (!viewState.authorized) {
      setStatus('Iniciá sesión con una cuenta habilitada.', 'error');
      draw();
      return;
    }

    const tab = viewState.tab;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      const savedLocally = savePendingVaultChanges(tab, viewState.records[tab]);
      viewState.hasPendingOffline = savedLocally;
      setStatus(
        savedLocally
          ? 'Sin conexión a internet. Cambios guardados en el teléfono; se publicarán en Firebase al volver a abrir la app o tocar Reintentar.'
          : 'Sin conexión a internet y no se pudo guardar localmente.',
        savedLocally ? 'warning' : 'error'
      );
      draw();
      return;
    }

    viewState.busy = true;
    setStatus(fromAutoRetry ? 'Sincronizando cambios guardados en el teléfono…' : 'Publicando cambios en Firebase…');
    draw();

    try {
      const result = await window.TravelFirestore.saveVaultRecords(
        tab,
        viewState.records[tab],
        viewState.baselines[tab] || new Map(),
        window.TravelFirebase.auth.currentUser
      );

      if (result.conflicts.length) {
        viewState.conflicts = result.conflicts.map(conflict => ({ ...conflict, tab }));
        setStatus('Otra persona cambió algunas de estas filas. Elegí qué versión conservar antes de guardar.', 'warning');
        return;
      }

      clearPendingVaultChanges(tab);
      viewState.hasPendingOffline = false;
      viewState.dirty = false;
      await loadCurrentTab();
      setStatus(result.saved ? 'Cambios guardados y listas actualizadas en Firebase.' : 'No había cambios pendientes.', 'success');
    } catch (error) {
      if (isOfflineError(error)) {
        const savedLocally = savePendingVaultChanges(tab, viewState.records[tab]);
        viewState.hasPendingOffline = savedLocally;
        setStatus(
          savedLocally
            ? 'No se detectó conexión estable. Cambios guardados en el teléfono hasta el próximo intento.'
            : (error.message || 'No se pudieron guardar los cambios.'),
          savedLocally ? 'warning' : 'error'
        );
      } else {
        setStatus(error.message || 'No se pudieron guardar los cambios.', 'error');
      }
    } finally {
      viewState.busy = false;
      draw();
    }
  }

  function resolveConflict(conflictIndex, choice) {
    const conflict = viewState.conflicts[conflictIndex];
    if (!conflict) return;
    const tab = conflict.tab;
    const localIndex = viewState.records[tab].findIndex(record => record.id === conflict.id);
    const remoteRecord = conflict.remoteRecord;

    if (choice === 'remote') {
      if (localIndex >= 0) {
        if (remoteRecord) viewState.records[tab][localIndex] = { ...remoteRecord };
        else viewState.records[tab].splice(localIndex, 1);
      } else if (remoteRecord) {
        viewState.records[tab].push({ ...remoteRecord });
      }
    }

    const baseline = viewState.baselines[tab] || new Map();
    if (remoteRecord) baseline.set(conflict.id, { ...remoteRecord });
    else baseline.delete(conflict.id);
    viewState.baselines[tab] = baseline;
    viewState.conflicts.splice(conflictIndex, 1);
    viewState.dirty = true;
    setStatus(viewState.conflicts.length
      ? 'Resolvé los demás conflictos para continuar.'
      : 'Conflictos resueltos. Revisá los listados y tocá Guardar nuevamente.', 'warning');
    draw();
  }

  function formatExpense(record) {
    const minorUnits = Number(record.importe_minor_units || 0);
    const currency = record.moneda || 'EUR';
    try {
      return new Intl.NumberFormat('es', { style: 'currency', currency }).format(minorUnits / 100);
    } catch {
      return `${(minorUnits / 100).toFixed(2)} ${currency}`;
    }
  }

  const EXCHANGE_RATES = {
    USD: 1,
    EUR: 1.08,
    ARS: 0.0095
  };

  function toUSD(amount, currency = 'USD') {
    const rate = EXCHANGE_RATES[currency] || 1;
    return (amount / rate);
  }

  function calculateTotalSpent() {
    if (viewState.tab !== 'Gastos') return 0;
    return viewState.records.Gastos
      .filter(r => r.estado === 'activo')
      .reduce((sum, record) => {
        const amount = Number(record.importe_minor_units || 0) / 100;
        const currency = record.moneda || 'USD';
        return sum + toUSD(amount, currency);
      }, 0);
  }

  function calculateRemainingBalance() {
    const initialAmount = parseFloat(viewState.montoInicial) || 0;
    const initialUSD = toUSD(initialAmount, viewState.montoInicialMoneda);
    const spent = calculateTotalSpent();
    return initialUSD - spent;
  }

  function renderListRows(tab) {
    const records = viewState.records[tab].filter(record => record.estado !== 'archivado' && record.estado !== 'anulado');
    
    if (tab === 'Gastos') {
      let filtered = records;
      if (viewState.filterCategoria) {
        filtered = filtered.filter(r => r.categoria === viewState.filterCategoria);
      }
      if (viewState.filterMoneda) {
        filtered = filtered.filter(r => r.moneda === viewState.filterMoneda);
      }
      
      if (!filtered.length) {
        return '<p class="py-8 text-center text-sm text-slate-400">Todavía no hay elementos que coincidan con los filtros.</p>';
      }

      const categories = [...new Set(records.map(r => r.categoria).filter(Boolean))].sort();
      const currencies = [...new Set(records.map(r => r.moneda))].sort();
      
      let html = `
        <div class="mb-4 space-y-2 pb-4 border-b border-slate-700">
          <div class="flex gap-2 flex-wrap">
            <select id="filter-categoria" class="text-xs rounded-lg border border-slate-600 bg-slate-900 px-2 py-1 text-white">
              <option value="">Todas las categorías</option>
              ${categories.map(cat => `<option value="${escapeHtml(cat)}" ${viewState.filterCategoria === cat ? 'selected' : ''}>${escapeHtml(cat)}</option>`).join('')}
            </select>
            <select id="filter-moneda" class="text-xs rounded-lg border border-slate-600 bg-slate-900 px-2 py-1 text-white">
              <option value="">Todas las monedas</option>
              ${currencies.map(curr => `<option value="${escapeHtml(curr)}" ${viewState.filterMoneda === curr ? 'selected' : ''}>${escapeHtml(curr)}</option>`).join('')}
            </select>
          </div>
        </div>
      `;

      html += filtered.map(record => {
        const isExpanded = viewState.expandedGastoId === record.id;
        const participantes = JSON.parse(record.participantes || '[]');
        return `
          <li class="border-b border-slate-700/70 py-3 last:border-0">
            <div class="flex items-start gap-3 cursor-pointer hover:bg-slate-700/30 p-2 rounded" data-gasto-id="${escapeHtml(record.id)}">
              <div class="min-w-0 flex-1">
                <p class="break-words text-sm font-medium text-slate-100">${escapeHtml(record.descripcion || 'Sin descripción')}</p>
                <p class="mt-1 break-words text-xs text-slate-400">
                  ${formatExpense(record)} · ${escapeHtml(record.categoria || 'Sin categoría')} · ${escapeHtml(record.fecha || '')}
                </p>
              </div>
              <div class="text-right">
                <p class="text-sm font-semibold text-emerald-400">${formatExpense(record)}</p>
                <p class="text-xs text-slate-500">${escapeHtml(record.pagado_por || 'Sin pagador')}</p>
              </div>
            </div>
            ${isExpanded ? `
              <div class="ml-3 mt-3 space-y-2 border-l-2 border-blue-500 pl-3 text-xs text-slate-300">
                <p><strong>Pagó:</strong> ${escapeHtml(record.pagado_por || 'N/A')}</p>
                <p><strong>Fecha:</strong> ${escapeHtml(record.fecha || 'N/A')}</p>
                <p><strong>Moneda:</strong> ${escapeHtml(record.moneda || 'N/A')}</p>
                <p><strong>Categoría:</strong> ${escapeHtml(record.categoria || 'Sin categoría')}</p>
                <p><strong>Participantes:</strong> ${participantes.length ? participantes.map(p => escapeHtml(p)).join(', ') : 'N/A'}</p>
                <div class="mt-3 flex gap-2">
                  <button type="button" data-action="edit" data-id="${escapeHtml(record.id)}" class="rounded-md bg-blue-600/20 px-2 py-1 text-xs text-blue-300 hover:bg-blue-600/40">Editar</button>
                  <button type="button" data-action="archive" data-id="${escapeHtml(record.id)}" class="rounded-md bg-red-600/20 px-2 py-1 text-xs text-red-300 hover:bg-red-600/40">Anular</button>
                </div>
              </div>
            ` : ''}
          </li>
        `;
      }).join('');

      return html;
    }

    if (!records.length) {
      return '<p class="py-8 text-center text-sm text-slate-400">Todavía no hay elementos en este listado.</p>';
    }

    return records.map(record => {
      const done = tab === 'Valija' ? record.estado === 'listo' : tab === 'Compras' ? record.estado === 'comprado' : false;
      const title = record.nombre;
      const meta = `${escapeHtml(record.cantidad || '1')} ${escapeHtml(record.nota || '')} ${record.asignado_a ? `· ${escapeHtml(record.asignado_a)}` : ''}`;
      const checkControl = `
        <input type="checkbox" data-action="toggle" data-id="${escapeHtml(record.id)}" ${done ? 'checked' : ''} class="mt-1 h-4 w-4 accent-emerald-500" aria-label="Marcar como ${tab === 'Valija' ? 'listo' : 'comprado'}">`;
      return `
        <li class="flex items-start gap-3 border-b border-slate-700/70 py-3 last:border-0">
          ${checkControl}
          <div class="min-w-0 flex-1">
            <p class="break-words text-sm font-medium ${done ? 'text-slate-500 line-through' : 'text-slate-100'}">${escapeHtml(title || 'Sin descripción')}</p>
            <p class="mt-1 break-words text-xs text-slate-400">${meta}</p>
          </div>
          <button type="button" data-action="archive" data-id="${escapeHtml(record.id)}" class="shrink-0 rounded-md px-2 py-1 text-xs text-slate-400 hover:bg-white/10 hover:text-white" aria-label="Archivar">Archivar</button>
        </li>
      `;
    }).join('');
  }

  function renderConflict(conflict, index) {
    return `
      <li class="rounded-lg border border-amber-500/40 bg-amber-950/30 p-3">
        <p class="text-sm font-semibold text-amber-100">${escapeHtml(conflict.localRecord.nombre || conflict.localRecord.descripcion || conflict.id)}</p>
        <p class="mt-1 text-xs text-amber-100/75">Otra persona guardó una versión distinta en Firebase. Elegí cuál conservar:</p>
        <div class="mt-3 flex gap-2">
          <button type="button" data-conflict="mine" data-index="${index}" class="rounded-md bg-amber-100 px-3 py-1.5 text-xs font-semibold text-amber-950">Conservar mi versión</button>
          <button type="button" data-conflict="remote" data-index="${index}" class="rounded-md border border-amber-100/40 px-3 py-1.5 text-xs font-semibold text-amber-50">Usar la compartida</button>
        </div>
      </li>
    `;
  }

  function renderForm(tab) {
    if (tab === 'Gastos') {
      return `
        <form id="vault-add-form" class="grid grid-cols-2 gap-2">
          <label class="col-span-2 text-xs text-slate-300">Descripción<input name="descripcion" required maxlength="120" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="text-xs text-slate-300">Importe<input name="importe" required inputmode="decimal" type="number" min="0.01" step="0.01" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="text-xs text-slate-300">Moneda<select name="moneda" required class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm uppercase text-white"><option value="EUR">EUR</option><option value="ARS">ARS</option><option value="USD">USD</option></select></label>
          <label class="text-xs text-slate-300">Fecha<input name="fecha" type="date" value="${new Date().toISOString().slice(0, 10)}" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="text-xs text-slate-300">Categoría<select name="categoria" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"><option value="">Selecciona una categoría</option><option value="Transporte">Transporte</option><option value="Teléfono">Teléfono</option><option value="Comida">Comida</option><option value="Ropa">Ropa</option><option value="Cultura">Cultura</option><option value="Tecnología">Tecnología</option><option value="Extra">Extra</option></select></label>
          <label class="col-span-2 text-xs text-slate-300">Pagó<input name="pagado_por" required value="${escapeHtml(viewState.actor)}" maxlength="60" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="col-span-2 text-xs text-slate-300">Participantes (separados por coma)<input name="participantes" placeholder="Los tres" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <button class="col-span-2 rounded-lg bg-slate-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-600" type="submit">Agregar a la lista</button>
        </form>
      `;
    }

    return `
      <form id="vault-add-form" class="grid grid-cols-2 gap-2">
        <label class="col-span-2 text-xs text-slate-300">${tab === 'Valija' ? 'Qué hay que llevar' : 'Qué hay que comprar'}<input name="nombre" required maxlength="120" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
        <label class="text-xs text-slate-300">Cantidad<input name="cantidad" type="number" min="1" step="1" value="1" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
        <label class="text-xs text-slate-300">Para<input name="asignado_a" maxlength="60" placeholder="Opcional" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
        <label class="col-span-2 text-xs text-slate-300">Nota<input name="nota" maxlength="200" placeholder="Opcional" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
        <button class="col-span-2 rounded-lg bg-slate-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-600" type="submit">Agregar a la lista</button>
      </form>
    `;
  }

  function renderEditForm() {
    if (!viewState.editingRecord) return '';
    const record = viewState.editingRecord;
    const participantes = JSON.parse(record.participantes || '[]').join(', ');

    return `
      <div class="rounded-lg border border-purple-700 bg-purple-900/40 p-4 mb-4">
        <h3 class="mb-3 text-sm font-semibold text-white">Editar gasto</h3>
        <form id="vault-edit-form" class="grid grid-cols-2 gap-2">
          <label class="col-span-2 text-xs text-slate-300">Descripción<input name="descripcion" required maxlength="120" value="${escapeHtml(record.descripcion || '')}" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="text-xs text-slate-300">Importe<input name="importe" required inputmode="decimal" type="number" min="0.01" step="0.01" value="${(Number(record.importe_minor_units || 0) / 100).toFixed(2)}" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="text-xs text-slate-300">Moneda<select name="moneda" required class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm uppercase text-white"><option value="EUR" ${record.moneda === 'EUR' ? 'selected' : ''}>EUR</option><option value="ARS" ${record.moneda === 'ARS' ? 'selected' : ''}>ARS</option><option value="USD" ${record.moneda === 'USD' ? 'selected' : ''}>USD</option></select></label>
          <label class="text-xs text-slate-300">Fecha<input name="fecha" type="date" value="${escapeHtml(record.fecha || '')}" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="text-xs text-slate-300">Categoría<select name="categoria" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"><option value="">Selecciona una categoría</option><option value="Transporte" ${record.categoria === 'Transporte' ? 'selected' : ''}>Transporte</option><option value="Teléfono" ${record.categoria === 'Teléfono' ? 'selected' : ''}>Teléfono</option><option value="Comida" ${record.categoria === 'Comida' ? 'selected' : ''}>Comida</option><option value="Ropa" ${record.categoria === 'Ropa' ? 'selected' : ''}>Ropa</option><option value="Cultura" ${record.categoria === 'Cultura' ? 'selected' : ''}>Cultura</option><option value="Tecnología" ${record.categoria === 'Tecnología' ? 'selected' : ''}>Tecnología</option><option value="Extra" ${record.categoria === 'Extra' ? 'selected' : ''}>Extra</option></select></label>
          <label class="col-span-2 text-xs text-slate-300">Pagó<input name="pagado_por" required value="${escapeHtml(record.pagado_por || '')}" maxlength="60" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <label class="col-span-2 text-xs text-slate-300">Participantes (separados por coma)<input name="participantes" value="${escapeHtml(participantes)}" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-white"></label>
          <button class="rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500" type="submit">Guardar cambios</button>
          <button id="cancel-edit" class="rounded-lg bg-slate-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-500" type="button">Cancelar</button>
        </form>
      </div>
    `;
  }

  function renderBalanceSection() {
    if (viewState.tab !== 'Gastos') return '';
    
    const totalSpent = calculateTotalSpent();
    const remaining = calculateRemainingBalance();
    const initialUSD = toUSD(parseFloat(viewState.montoInicial) || 0, viewState.montoInicialMoneda);
    
    const statusColor = remaining < 0 
      ? 'border-red-700 bg-red-900/40' 
      : remaining < 100 
        ? 'border-amber-700 bg-amber-900/40'
        : 'border-emerald-700 bg-emerald-900/40';
    
    const textColor = remaining < 0
      ? 'text-red-200'
      : remaining < 100
        ? 'text-amber-200'
        : 'text-emerald-200';

    return `
      <section class="rounded-lg border border-blue-700 bg-blue-900/40 p-4 space-y-3">
        <div class="grid grid-cols-2 gap-3">
          <div>
            <label class="block text-xs text-blue-200 mb-1">Monto inicial</label>
            <div class="flex gap-1">
              <input id="monto-inicial" type="number" inputmode="decimal" min="0" step="0.01" value="${escapeHtml(viewState.montoInicial)}" placeholder="0.00" class="flex-1 rounded-lg border border-blue-600 bg-blue-950 px-2 py-1 text-sm text-white">
              <select id="monto-inicial-moneda" class="rounded-lg border border-blue-600 bg-blue-950 px-2 py-1 text-sm text-white">
                <option value="USD" ${viewState.montoInicialMoneda === 'USD' ? 'selected' : ''}>USD</option>
                <option value="EUR" ${viewState.montoInicialMoneda === 'EUR' ? 'selected' : ''}>EUR</option>
                <option value="ARS" ${viewState.montoInicialMoneda === 'ARS' ? 'selected' : ''}>ARS</option>
              </select>
            </div>
          </div>
          <div>
            <label class="block text-xs text-blue-200 mb-1">En USD</label>
            <p class="text-sm font-semibold text-blue-100">$${initialUSD.toFixed(2)} USD</p>
          </div>
        </div>

        <div class="border-t border-blue-600 pt-3">
          <div class="grid grid-cols-2 gap-3 text-xs">
            <div class="text-blue-300">
              <p>Total gastado</p>
              <p class="text-sm font-semibold text-red-300">-$${totalSpent.toFixed(2)} USD</p>
            </div>
            <div class="text-blue-300">
              <p>Tasas aprox.: EUR 1.08 | ARS 0.0095</p>
              <p class="text-xs text-blue-400 mt-1">Última actualización</p>
            </div>
          </div>
        </div>

        <div class="rounded-lg border ${statusColor} p-3">
          <p class="text-xs ${textColor} mb-1">Balance restante</p>
          <p class="text-2xl font-bold ${textColor}">$${remaining.toFixed(2)} USD</p>
        </div>

        <button id="save-monto-inicial" type="button" class="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500">Actualizar monto inicial</button>
      </section>
    `;
  }

  function draw() {
    const { container } = viewState;
    if (!container) return;
    const active = Boolean(viewState.authorized);
    const statusClass = viewState.statusKind === 'error'
      ? 'border-red-500/40 bg-red-950/40 text-red-100'
      : viewState.statusKind === 'success'
        ? 'border-emerald-500/40 bg-emerald-950/40 text-emerald-100'
        : viewState.statusKind === 'warning'
          ? 'border-amber-500/40 bg-amber-950/40 text-amber-100'
          : 'border-slate-600 bg-slate-800/80 text-slate-200';

    container.innerHTML = `
      <div class="mx-auto max-w-xl space-y-4">
        <section class="border-b border-slate-700 pb-4">
          <p class="text-[10px] font-bold uppercase tracking-[.16em] text-emerald-400">Espacio compartido</p>
          <h2 class="mt-1 text-xl font-semibold text-white">Vault del viaje</h2>
          <p class="mt-1 text-sm text-slate-400">Listas compartidas en Firestore para las cuentas habilitadas.</p>
        </section>

        <label class="block text-xs text-slate-300">Tu nombre para identificar cambios
          <input id="vault-actor" value="${escapeHtml(viewState.actor)}" maxlength="60" placeholder="Tu nombre" class="mt-1 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2.5 text-sm text-white">
        </label>

        <div class="flex flex-wrap gap-2">
          ${active ? '<button id="vault-refresh" type="button" class="rounded-lg border border-slate-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/10">Actualizar</button>' : ''}
          ${active && viewState.hasPendingOffline ? '<button id="vault-retry" type="button" class="rounded-lg bg-amber-500 px-4 py-2.5 text-sm font-semibold text-slate-950 hover:bg-amber-400">Reintentar envío</button>' : ''}
        </div>

        ${viewState.status ? `<p class="rounded-lg border p-3 text-sm ${statusClass}" role="status">${escapeHtml(viewState.status)}</p>` : ''}

        ${active ? `
          <section class="space-y-4">
            ${renderBalanceSection()}
            ${renderEditForm()}
            <div class="rounded-lg border border-slate-700 bg-slate-800/60 p-4">
              <h3 class="mb-3 text-sm font-semibold text-white">Agregar a ${viewState.tab}</h3>
              ${renderForm(viewState.tab)}
            </div>

            ${viewState.conflicts.length ? `
              <section class="space-y-2" aria-live="assertive">
                <h3 class="text-sm font-semibold text-amber-100">Cambios simultáneos</h3>
                <ul class="space-y-2">${viewState.conflicts.map(renderConflict).join('')}</ul>
              </section>` : ''}

            <section class="rounded-lg border border-slate-700 bg-slate-800/60 px-4">
              <div class="flex items-center justify-between border-b border-slate-700 py-3">
                <div>
                  <h3 class="text-sm font-semibold text-white">${viewState.tab}</h3>
                  ${viewState.hasPendingOffline ? '<p class="text-[11px] text-amber-300">Pendiente en el teléfono</p>' : viewState.dirty ? '<p class="text-[11px] text-emerald-300">Cambios sin guardar</p>' : ''}
                </div>
                <button id="vault-save" type="button" ${viewState.busy || viewState.conflicts.length ? 'disabled' : ''} class="rounded-md bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40">${viewState.hasPendingOffline ? 'Reintentar' : 'Guardar cambios'}</button>
              </div>
              <ul class="divide-y divide-slate-700/70">${renderListRows(viewState.tab)}</ul>
            </section>
            <p class="text-center text-[11px] text-slate-500">Los cambios se comparten al guardar. Última descarga: ${escapeHtml(viewState.lastSync || 'todavía no sincronizado')}.</p>
          </section>` : ''}
      </div>
    `;

    bindControls();
  }

  function bindControls() {
    const actorInput = viewState.container.querySelector('#vault-actor');
    actorInput?.addEventListener('change', () => {
      viewState.actor = actorInput.value.trim();
      localStorage.setItem(ACTOR_KEY, viewState.actor);
    });

    viewState.container.querySelector('#vault-refresh')?.addEventListener('click', async () => {
      if (viewState.dirty && !window.confirm('Actualizar reemplaza los cambios locales no guardados. ¿Continuar?')) return;
      clearPendingVaultChanges(viewState.tab);
      viewState.hasPendingOffline = false;
      await loadCurrentTab();
    });
    viewState.container.querySelector('#vault-retry')?.addEventListener('click', () => saveAll());
    viewState.container.querySelector('#vault-save')?.addEventListener('click', () => saveAll());

    viewState.container.querySelector('#save-balance')?.addEventListener('click', () => {
      const balanceInput = viewState.container.querySelector('#balance-usd');
      if (!balanceInput) return;
      const balance = parseFloat(balanceInput.value) || 0;
      if (balance < 0) {
        setStatus('El balance no puede ser negativo.', 'error');
        draw();
        return;
      }
      viewState.balanceUSD = String(balance);
      localStorage.setItem('travelapp.balance.usd', viewState.balanceUSD);
      setStatus(`Balance actualizado a $${balance.toFixed(2)} USD.`, 'success');
      draw();
    });

    viewState.container.querySelector('#save-monto-inicial')?.addEventListener('click', () => {
      const montoInput = viewState.container.querySelector('#monto-inicial');
      const monedaSelect = viewState.container.querySelector('#monto-inicial-moneda');
      if (!montoInput || !monedaSelect) return;
      
      const monto = parseFloat(montoInput.value) || 0;
      const moneda = monedaSelect.value;
      
      if (monto < 0) {
        setStatus('El monto inicial no puede ser negativo.', 'error');
        draw();
        return;
      }
      
      viewState.montoInicial = String(monto);
      viewState.montoInicialMoneda = moneda;
      localStorage.setItem('travelapp.monto.inicial', viewState.montoInicial);
      localStorage.setItem('travelapp.monto.inicial.moneda', viewState.montoInicialMoneda);
      
      viewState.dirty = true;
      setStatus(`Monto inicial actualizado a ${monto} ${moneda}. Tocá "Guardar cambios" para publicar en Firebase.`, 'success');
      draw();
    });

    viewState.container.querySelector('#vault-add-form')?.addEventListener('submit', event => {
      event.preventDefault();
      const formData = new FormData(event.currentTarget);
      const now = new Date().toISOString();
      let record;
      if (viewState.tab === 'Gastos') {
        const amount = Math.round(Number(formData.get('importe')) * 100);
        if (!Number.isSafeInteger(amount) || amount <= 0) {
          setStatus('Ingresá un importe mayor a cero.', 'error');
          draw();
          return;
        }
        record = {
          id: createId(),
          fecha: String(formData.get('fecha') || ''),
          descripcion: String(formData.get('descripcion') || '').trim(),
          categoria: String(formData.get('categoria') || '').trim(),
          importe_minor_units: String(amount),
          moneda: String(formData.get('moneda') || 'EUR').trim().toUpperCase(),
          pagado_por: String(formData.get('pagado_por') || viewState.actor).trim(),
          participantes: JSON.stringify(String(formData.get('participantes') || '').split(',').map(name => name.trim()).filter(Boolean)),
          estado: 'activo',
          created_at: now,
          updated_at: now,
          updated_by: ''
        };
      } else {
        record = {
          id: createId(),
          nombre: String(formData.get('nombre') || '').trim(),
          cantidad: String(Math.max(1, Number(formData.get('cantidad') || 1))),
          nota: String(formData.get('nota') || '').trim(),
          estado: 'pendiente',
          asignado_a: String(formData.get('asignado_a') || '').trim(),
          created_at: now,
          updated_at: now,
          updated_by: ''
        };
      }
      viewState.records[viewState.tab].push(record);
      viewState.dirty = true;
      setStatus('Elemento agregado a la lista. Tocá "Guardar cambios" para publicarlo en Firebase.', 'success');
      draw();
    });

    viewState.container.querySelectorAll('[data-action="toggle"]').forEach(input => {
      input.addEventListener('change', () => {
        const record = viewState.records[viewState.tab].find(item => item.id === input.dataset.id);
        if (!record) return;
        record.estado = input.checked ? (viewState.tab === 'Valija' ? 'listo' : 'comprado') : 'pendiente';
        viewState.dirty = true;
        draw();
      });
    });
    viewState.container.querySelectorAll('[data-action="archive"]').forEach(button => {
      button.addEventListener('click', () => {
        const record = viewState.records[viewState.tab].find(item => item.id === button.dataset.id);
        if (!record) return;
        record.estado = viewState.tab === 'Gastos' ? 'anulado' : 'archivado';
        viewState.dirty = true;
        draw();
      });
    });

    viewState.container.querySelectorAll('[data-conflict]').forEach(button => {
      button.addEventListener('click', () => resolveConflict(Number(button.dataset.index), button.dataset.conflict));
    });

    viewState.container.querySelector('#filter-categoria')?.addEventListener('change', event => {
      viewState.filterCategoria = event.currentTarget.value;
      draw();
    });

    viewState.container.querySelector('#filter-moneda')?.addEventListener('change', event => {
      viewState.filterMoneda = event.currentTarget.value;
      draw();
    });

    viewState.container.querySelectorAll('[data-gasto-id]').forEach(element => {
      element.addEventListener('click', () => {
        const gastoId = element.dataset.gastoId;
        viewState.expandedGastoId = viewState.expandedGastoId === gastoId ? null : gastoId;
        draw();
      });
    });

    viewState.container.querySelectorAll('[data-action="edit"]').forEach(button => {
      button.addEventListener('click', () => {
        const record = viewState.records[viewState.tab].find(item => item.id === button.dataset.id);
        if (!record) return;
        viewState.editingGastoId = record.id;
        viewState.editingRecord = { ...record };
        viewState.expandedGastoId = null;
        draw();
      });
    });

    viewState.container.querySelector('#cancel-edit')?.addEventListener('click', () => {
      viewState.editingGastoId = null;
      viewState.editingRecord = null;
      draw();
    });

    viewState.container.querySelector('#vault-edit-form')?.addEventListener('submit', event => {
      event.preventDefault();
      if (!viewState.editingRecord) return;
      
      const formData = new FormData(event.currentTarget);
      const amount = Math.round(Number(formData.get('importe')) * 100);
      if (!Number.isSafeInteger(amount) || amount <= 0) {
        setStatus('Ingresá un importe mayor a cero.', 'error');
        draw();
        return;
      }

      const recordIndex = viewState.records[viewState.tab].findIndex(r => r.id === viewState.editingGastoId);
      if (recordIndex === -1) return;

      viewState.records[viewState.tab][recordIndex] = {
        ...viewState.records[viewState.tab][recordIndex],
        descripcion: String(formData.get('descripcion') || '').trim(),
        categoria: String(formData.get('categoria') || '').trim(),
        importe_minor_units: String(amount),
        moneda: String(formData.get('moneda') || 'EUR').trim().toUpperCase(),
        pagado_por: String(formData.get('pagado_por') || viewState.actor).trim(),
        participantes: JSON.stringify(String(formData.get('participantes') || '').split(',').map(name => name.trim()).filter(Boolean)),
        fecha: String(formData.get('fecha') || ''),
        updated_at: new Date().toISOString(),
        updated_by: viewState.actor
      };

      viewState.dirty = true;
      viewState.editingGastoId = null;
      viewState.editingRecord = null;
      setStatus('Elemento modificado. Tocá "Guardar cambios" para publicar los cambios en Firebase.', 'success');
      draw();
    });
  }

  function render(container, tab = 'Valija', onEnabled = () => {}) {
    viewState = emptyState();
    viewState.container = container;
    viewState.tab = TABS.includes(tab) ? tab : 'Valija';
    viewState.onEnabled = onEnabled;
    viewState.authorized = Boolean(window.TravelFirebase.auth.currentUser);
    viewState.lastSync = '';
    draw();
    if (viewState.authorized) loadCurrentTab();
  }

  window.TravelVault = Object.freeze({ render });
})();
