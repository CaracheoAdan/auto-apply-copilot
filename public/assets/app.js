let currentState = null;
let hasLoadedOnce = false;
let platformFilter = 'all';
let statusFilter = 'planeada';
let viewMode = 'cards';
let searchQuery = '';
let lastPromptId = null;
let consoleCollapsed = false;
let lastLocationsKey = '';
let lastStateEtag = null;
let isFetchingState = false;
let isMutatingModal = false;
let consecutiveFetchErrors = 0;
const expandedJobIds = new Set();

const CSRF_TOKEN =
  document.querySelector('meta[name="copilot-csrf"]')?.getAttribute('content') || '';

let draftSettings = {
  queries: [],
  locations: [],
  excluded: [],
};

const PLATFORM_LABELS = {
  linkedin: 'LinkedIn',
  indeed: 'Indeed MX',
  computrabajo: 'Computrabajo',
};

function showToast(msg, variant = 'info') {
  const container = document.getElementById('toastContainer');
  if (!container) return;

  const toast = document.createElement('div');
  toast.className = `toast ${variant === 'ok' ? 'ok' : variant === 'err' ? 'err' : ''}`;
  toast.textContent = msg;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(6px)';
    toast.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => toast.remove(), 200);
  }, 3600);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

async function apiFetch(url, options = {}) {
  const { timeoutMs = 15000, headers: customHeaders = {}, ...rest } = options;
  const method = String(rest.method || 'GET').toUpperCase();
  const headers = { ...customHeaders };

  if (method !== 'GET' && method !== 'HEAD' && CSRF_TOKEN) {
    headers['X-Copilot-Token'] = CSRF_TOKEN;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      ...rest,
      method,
      headers,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { error: text };
      }
    }
    return { ok: res.ok, status: res.status, data };
  } catch (error) {
    const isAbort = error && error.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      data: {
        error: isAbort
          ? 'La petición agotó el tiempo de espera.'
          : 'No se pudo conectar con el servidor local.',
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

function companyInitials(company) {
  const cleaned = String(company || 'EM')
    .replace(/[^a-zA-ZÀ-ÿ0-9\s]/g, ' ')
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'EM';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0] || ''}${words[1][0] || ''}`.toUpperCase();
}

function cleanLocationLabel(location) {
  const raw = String(location || '').trim();
  if (!raw) return 'Sin ubicación';
  const primary = raw.split('·')[0].trim();
  return primary || raw;
}

function formatDisplayDate(raw) {
  if (!raw) return '';
  const text = String(raw).trim();
  if (!text) return '';
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
    ? text.replace(' ', 'T')
    : text;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    return text;
  }
  return parsed.toLocaleString('es-MX', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function renderScoreRing(score) {
  const safe = Math.max(0, Math.min(100, Number(score || 0)));
  const radius = 19;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (safe / 100) * circumference;
  const tier = safe >= 80 ? 'high' : safe >= 55 ? 'mid' : 'low';

  return `
    <div class="score-ring-wrap" title="Compatibilidad evaluada por Gemini: ${safe}/100">
      <svg width="46" height="46" viewBox="0 0 46 46" aria-hidden="true">
        <circle class="score-ring-bg" cx="23" cy="23" r="${radius}"></circle>
        <circle
          class="score-ring-fg ${tier}"
          cx="23"
          cy="23"
          r="${radius}"
          stroke-dasharray="${circumference.toFixed(2)}"
          stroke-dashoffset="${offset.toFixed(2)}"
        ></circle>
      </svg>
      <span class="score-ring-num tabular">${safe}</span>
    </div>
  `;
}

function renderSkeletons() {
  const jobsList = document.getElementById('jobsList');
  if (!jobsList) return;
  jobsList.className = 'jobs-grid';
  jobsList.innerHTML = [1, 2, 3, 4]
    .map(
      () => `
      <div class="skeleton-card" aria-hidden="true">
        <div class="skel-line skel-w-40"></div>
        <div class="skel-line skel-w-65"></div>
        <div class="skel-line skel-w-90"></div>
      </div>
    `,
    )
    .join('');
}

async function fetchState(force = false) {
  if (isFetchingState) {
    return;
  }
  if (!hasLoadedOnce) {
    renderSkeletons();
  }

  isFetchingState = true;
  try {
    const headers = {};
    if (!force && lastStateEtag) {
      headers['If-None-Match'] = lastStateEtag;
    }

    const res = await fetch('/api/state', { headers });
    const wasDisconnected = consecutiveFetchErrors >= 2;
    consecutiveFetchErrors = 0;
    if (res.status === 304) {
      if (wasDisconnected) {
        render();
      }
      return;
    }
    if (!res.ok) {
      return;
    }
    const nextEtag = res.headers.get('ETag');
    if (nextEtag) {
      lastStateEtag = nextEtag;
    }
    currentState = await res.json();
    hasLoadedOnce = true;
    render();
  } catch {
    consecutiveFetchErrors += 1;
    if (consecutiveFetchErrors >= 2) {
      const taskBadge = document.getElementById('taskBadge');
      if (taskBadge) {
        taskBadge.className = 'pill-badge err';
        taskBadge.innerHTML = '<span class="pulse-dot"></span><span>Servidor desconectado</span>';
      }
    }
  } finally {
    isFetchingState = false;
  }
}

function renderPreviewLocations(locations) {
  const container = document.getElementById('previewLocationsRow');
  if (!container) return;

  const list = Array.isArray(locations) && locations.length > 0 ? locations : ['Celaya, Guanajuato'];
  const nextKey = JSON.stringify(list);
  if (nextKey === lastLocationsKey && container.children.length > 0) {
    return;
  }

  const prevSelected = new Set(
    Array.from(container.querySelectorAll('input[name="previewLocation"]:checked')).map(
      (el) => el.value,
    ),
  );
  const keepPreviousSelection = lastLocationsKey !== '';
  lastLocationsKey = nextKey;

  container.innerHTML = list
    .map((loc) => {
      const checked = !keepPreviousSelection || prevSelected.has(loc) ? 'checked' : '';
      const shortLabel = loc.split(',')[0].trim() || loc;
      return `
        <label class="toggle-pill" title="${escapeHtml(loc)}">
          <input type="checkbox" name="previewLocation" value="${escapeHtml(loc)}" ${checked} />
          <span><i class="toggle-dot"></i>${escapeHtml(shortLabel)}</span>
        </label>
      `;
    })
    .join('');
}

function renderJobsCards(filtered, isRunning) {
  const jobsList = document.getElementById('jobsList');
  jobsList.className = 'jobs-grid';

  jobsList.innerHTML = filtered
    .map((job) => {
      const statusClass =
        job.status === 'enviada'
          ? 'ok'
          : job.status === 'planeada'
            ? 'info'
            : job.status === 'lista_para_validar'
              ? 'warn'
              : 'err';
      const score = Math.max(0, Math.min(100, Number(job.score || 0)));
      const rawReason = job.reason || '';
      const salaryMatch = rawReason.match(/\[(Sueldo [^\]]+)\]/);
      const noDescBadge = rawReason.includes('[Sin descripción completa]');
      const cleanReason = rawReason
        .replace(/\[Sueldo [^\]]+\]\s*/g, '')
        .replace('[Sin descripción completa] ', '')
        .trim();

      const cleanLoc = cleanLocationLabel(job.location);
      const isExpanded = expandedJobIds.has(job.id);
      const appliedStamp = job.applied_at
        ? `<span class="applied-stamp tabular">· Postulado ${escapeHtml(formatDisplayDate(job.applied_at))}</span>`
        : '';
      const safeUrl = sanitizeExternalUrl(job.url);
      const jobLinkHtml = safeUrl
        ? `<a class="job-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">
            Oferta
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              <polyline points="15 3 21 3 21 9" />
              <line x1="10" y1="14" x2="21" y2="3" />
            </svg>
          </a>`
        : '';

      return `
        <article class="job-card">
          <div class="job-card-head">
            <div class="job-identity">
              <div class="company-avatar ${escapeHtml(job.platform)}" aria-hidden="true">
                ${escapeHtml(companyInitials(job.company))}
              </div>
              <div class="job-head-text">
                <h3 class="job-title" title="${escapeHtml(job.title)}">${escapeHtml(job.title)}</h3>
                <div class="job-company-line">
                  <strong style="color: var(--text-primary); font-weight: 500;">${escapeHtml(job.company)}</strong>
                  <span class="job-loc-pill">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                      <circle cx="12" cy="10" r="3" />
                    </svg>
                    ${escapeHtml(cleanLoc)}
                  </span>
                  ${appliedStamp}
                </div>
              </div>
            </div>
            ${renderScoreRing(score)}
          </div>

          <div class="job-badges">
            <span class="pill-badge">
              <span class="platform-dot ${escapeHtml(job.platform)}"></span>
              ${escapeHtml(PLATFORM_LABELS[job.platform] || job.platform)}
            </span>
            <span class="pill-badge ${statusClass}">${escapeHtml(job.status.replace(/_/g, ' ').toUpperCase())}</span>
            ${job.role_detected ? `<span class="pill-badge indigo">${escapeHtml(job.role_detected)}</span>` : ''}
            ${salaryMatch ? `<span class="pill-badge warn">${escapeHtml(salaryMatch[1])}</span>` : ''}
            ${noDescBadge ? '<span class="pill-badge info">Sin descripción</span>' : ''}
          </div>

          ${
            cleanReason
              ? `<p class="job-insight" title="${escapeHtml(cleanReason)}">${escapeHtml(cleanReason)}</p>`
              : ''
          }

          ${
            job.notes && !isExpanded
              ? `<div class="note-preview-pill">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
                  </svg>
                  <span>${escapeHtml(job.notes)}</span>
                </div>`
              : ''
          }

          ${
            isExpanded
              ? `<div class="job-details-drawer">
                  ${cleanReason ? `<div style="font-size: 0.81rem; color: var(--text-secondary);"><strong style="color: var(--text-primary);">Evaluación completa:</strong> ${escapeHtml(cleanReason)}</div>` : ''}
                  ${job.description_snippet ? `<div class="job-snippet">${escapeHtml(job.description_snippet)}...</div>` : '<div class="job-snippet">Sin extracto de descripción guardado.</div>'}
                  <div class="notes-row">
                    <input
                      id="noteInput-${Number(job.id)}"
                      class="input"
                      type="text"
                      value="${escapeHtml(job.notes || '')}"
                      placeholder="Nota personal (entrevista, contacto RH, sueldo)..."
                    />
                    <button class="btn btn-secondary btn-sm" type="button" data-job-action="save-note" data-job-id="${Number(job.id)}">Guardar nota</button>
                  </div>
                </div>`
              : ''
          }

          <div class="job-actions">
            <button class="btn btn-primary btn-sm" type="button" ${isRunning ? 'disabled' : ''} data-job-action="apply" data-job-id="${Number(job.id)}">
              Postular
            </button>
            <button class="btn btn-success btn-sm" type="button" data-job-action="status" data-job-id="${Number(job.id)}" data-next-status="enviada">
              Enviada
            </button>
            ${
              job.status === 'descartada'
                ? `<button class="btn btn-danger btn-sm" type="button" data-job-action="delete" data-job-id="${Number(job.id)}" title="Eliminar definitivamente de la base de datos">
                    Eliminar
                  </button>`
                : `<button class="btn btn-danger btn-sm" type="button" data-job-action="status" data-job-id="${Number(job.id)}" data-next-status="descartada">
                    Descartar
                  </button>`
            }
            <button class="btn btn-ghost btn-sm" type="button" data-job-action="details" data-job-id="${Number(job.id)}">
              ${isExpanded ? 'Ocultar' : 'Detalles / Nota'}
            </button>
            ${jobLinkHtml}
          </div>
        </article>
      `;
    })
    .join('');
}

function renderJobsTable(filtered, isRunning) {
  const jobsList = document.getElementById('jobsList');
  jobsList.className = '';

  jobsList.innerHTML = `
    <div class="jobs-table-wrap">
      <table class="jobs-table">
        <thead>
          <tr>
            <th>Puesto y Empresa</th>
            <th>Plataforma</th>
            <th>Ubicación</th>
            <th>Ajuste</th>
            <th>Estado / Fecha</th>
            <th>Nota</th>
            <th>Acciones</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map((job) => {
              const statusClass =
                job.status === 'enviada'
                  ? 'ok'
                  : job.status === 'planeada'
                    ? 'info'
                    : job.status === 'lista_para_validar'
                      ? 'warn'
                      : 'err';
              const cleanLoc = cleanLocationLabel(job.location);
              const safeUrl = sanitizeExternalUrl(job.url);
              const linkHtml = safeUrl
                ? `<a class="job-link" style="margin-left: 0;" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">↗</a>`
                : '';
              return `
                <tr>
                  <td>
                    <div style="font-weight: 600; color: var(--text-primary);">${escapeHtml(job.title)}</div>
                    <div style="font-size: 0.76rem; color: var(--text-tertiary);">${escapeHtml(job.company)}</div>
                  </td>
                  <td>
                    <span class="pill-badge">
                      <span class="platform-dot ${escapeHtml(job.platform)}"></span>
                      ${escapeHtml(PLATFORM_LABELS[job.platform] || job.platform)}
                    </span>
                  </td>
                  <td>${escapeHtml(cleanLoc)}</td>
                  <td class="tabular" style="font-weight: 600; color: var(--text-primary);">${Number(job.score || 0)}/100</td>
                  <td>
                    <span class="pill-badge ${statusClass}">${escapeHtml(job.status.replace(/_/g, ' ').toUpperCase())}</span>
                    ${job.applied_at ? `<div class="tabular" style="font-size: 0.72rem; color: #6ee7b7; margin-top: 3px;">${escapeHtml(formatDisplayDate(job.applied_at))}</div>` : ''}
                  </td>
                  <td style="max-width: 220px;">
                    <div style="display: flex; gap: 4px; align-items: center;">
                      <input
                        id="noteInput-${Number(job.id)}"
                        class="input"
                        style="height: 28px; font-size: 0.76rem; min-width: 120px;"
                        type="text"
                        value="${escapeHtml(job.notes || '')}"
                        placeholder="Agregar nota..."
                      />
                      <button class="btn btn-secondary btn-sm" style="height: 28px; padding: 0 8px;" type="button" data-job-action="save-note" data-job-id="${Number(job.id)}">OK</button>
                    </div>
                  </td>
                  <td>
                    <div style="display: flex; gap: 6px; align-items: center; white-space: nowrap;">
                      <button class="btn btn-primary btn-sm" type="button" ${isRunning ? 'disabled' : ''} data-job-action="apply" data-job-id="${Number(job.id)}">Postular</button>
                      <button class="btn btn-success btn-sm" type="button" data-job-action="status" data-job-id="${Number(job.id)}" data-next-status="enviada">Enviada</button>
                      ${
                        job.status === 'descartada'
                          ? `<button class="btn btn-danger btn-sm" type="button" data-job-action="delete" data-job-id="${Number(job.id)}">Eliminar</button>`
                          : `<button class="btn btn-danger btn-sm" type="button" data-job-action="status" data-job-id="${Number(job.id)}" data-next-status="descartada">Descartar</button>`
                      }
                      ${linkHtml}
                    </div>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

function render(forceJobsRender = false) {
  if (!currentState) return;
  const { cv, sessions, config, statsByPlatform, totals, applications, activeTask } = currentState;

  const salaryExpected = Number(config.expectedSalary || 18000).toLocaleString('es-MX');
  const salaryMin = Number(config.minVisibleSalary || 15000).toLocaleString('es-MX');
  const yearsExp = config.yearsOfExperience ?? 2;
  const locationsText = (config.searchLocations || []).join(' · ');
  document.getElementById('candidateSummary').textContent =
    `${config.candidateName} · Exp: ${yearsExp} año(s) · Esperado $${salaryExpected} MXN (desde $${salaryMin}) · ${locationsText}`;

  renderPreviewLocations(config.searchLocations);
  document.getElementById('previewRolesSummary').textContent =
    `Puestos activos (${(config.searchQueries || []).length}): ${(config.searchQueries || []).join(', ')}${config.allowRemote ? ' · + Remoto' : ''}`;

  const gemBadge = document.getElementById('geminiBadge');
  gemBadge.textContent = config.geminiConfigured
    ? `Gemini · ${config.geminiModel}`
    : 'Falta GEMINI_API_KEY en .env';
  gemBadge.className = `pill-badge ${config.geminiConfigured ? 'ok' : 'err'}`;

  const isRunning = Boolean(activeTask && activeTask.status === 'running');
  const taskBadge = document.getElementById('taskBadge');
  if (!activeTask) {
    taskBadge.className = 'pill-badge';
    taskBadge.innerHTML = '<span class="pulse-dot"></span><span>Sin tareas activas</span>';
  } else if (activeTask.status === 'running') {
    taskBadge.className = 'pill-badge warn';
    taskBadge.innerHTML = `<span class="pulse-dot running"></span><span>${escapeHtml(activeTask.label)}</span>`;
  } else if (activeTask.status === 'cancelled') {
    taskBadge.className = 'pill-badge warn';
    taskBadge.innerHTML = '<span class="pulse-dot"></span><span>Detenida</span>';
  } else if (activeTask.status === 'error') {
    taskBadge.className = 'pill-badge err';
    taskBadge.innerHTML = '<span class="pulse-dot"></span><span>Error en tarea</span>';
  } else {
    taskBadge.className = 'pill-badge ok';
    taskBadge.innerHTML = '<span class="pulse-dot"></span><span>Completada</span>';
  }

  document.getElementById('btnPreview').disabled = isRunning;
  document.getElementById('btnApplyPlanned').disabled = isRunning;
  const btnOpenClear = document.getElementById('btnOpenClearModal');
  if (btnOpenClear) btnOpenClear.disabled = isRunning;
  document.getElementById('btnStopTaskTop').style.display = isRunning ? 'inline-flex' : 'none';
  document.getElementById('btnStopTaskCmd').style.display = isRunning ? 'inline-flex' : 'none';

  document.getElementById('kpiPlanned').textContent = String(totals.planeadas ?? 0);
  document.getElementById('kpiValidate').textContent = String(totals.listasParaValidar ?? 0);
  document.getElementById('kpiSent').textContent = String(totals.enviadas ?? 0);
  document.getElementById('kpiDiscarded').textContent = String(totals.descartadas ?? 0);

  document.getElementById('countPlaneada').textContent = String(totals.planeadas ?? 0);
  document.getElementById('countValidar').textContent = String(totals.listasParaValidar ?? 0);
  document.getElementById('countEnviada').textContent = String(totals.enviadas ?? 0);
  document.getElementById('countDescartada').textContent = String(totals.descartadas ?? 0);

  const errorBanner = document.getElementById('errorBanner');
  if (activeTask && activeTask.status === 'error' && activeTask.error) {
    errorBanner.classList.add('visible');
    document.getElementById('errorBannerTitle').textContent = `Error: ${activeTask.label}`;
    document.getElementById('errorBannerMessage').textContent = activeTask.error;
  } else {
    errorBanner.classList.remove('visible');
  }

  const promptBanner = document.getElementById('promptBanner');
  const pending = activeTask && activeTask.pendingPrompt ? activeTask.pendingPrompt : null;
  if (pending) {
    promptBanner.classList.add('visible');
    if (lastPromptId !== pending.id) {
      lastPromptId = pending.id;
      document.getElementById('promptMessage').textContent = pending.message;
      const buttonsEl = document.getElementById('promptButtons');
      const choices =
        pending.choices && pending.choices.length > 0
          ? pending.choices
          : [{ label: 'Continuar (ENTER)', value: '', style: 'primary' }];

      buttonsEl.innerHTML = choices
        .map((c) => {
          const btnStyle =
            c.style === 'success'
              ? 'btn-success'
              : c.style === 'danger'
                ? 'btn-danger'
                : c.style === 'secondary'
                  ? 'btn-secondary'
                  : 'btn-primary';
          return `<button type="button" class="btn ${btnStyle}" data-prompt-value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</button>`;
        })
        .join('');
    }
  } else {
    lastPromptId = null;
    promptBanner.classList.remove('visible');
  }

  const cvBadge = document.getElementById('cvStatusBadge');
  const btnOpenModal = document.getElementById('btnOpenCvModal');
  if (cv.exists && !cv.error) {
    cvBadge.textContent = `Cargado · ${Number(cv.charCount).toLocaleString('es-MX')} chars`;
    cvBadge.className = 'pill-badge ok';
    btnOpenModal.style.display = 'inline-flex';
    document.getElementById('cvModalText').textContent = cv.previewText || '';
  } else if (cv.error) {
    cvBadge.textContent = 'Error al leer PDF';
    cvBadge.className = 'pill-badge err';
    btnOpenModal.style.display = 'none';
  } else {
    cvBadge.textContent = 'Falta subir cv.pdf';
    cvBadge.className = 'pill-badge err';
    btnOpenModal.style.display = 'none';
  }
  document.getElementById('cvPathInfo').textContent = cv.fileName ? `Archivo activo: ${cv.fileName}` : 'cv.pdf';

  const sessionMap = new Map(sessions.map((s) => [s.platform, s]));
  document.getElementById('sessionsGrid').innerHTML = ['linkedin', 'indeed', 'computrabajo']
    .map((plat) => {
      const sess = sessionMap.get(plat);
      const st = statsByPlatform[plat] || {
        planeadas: 0,
        enviadas: 0,
        listasParaValidar: 0,
        descartadas: 0,
      };
      return `
        <article class="session-card">
          <div class="session-head">
            <span class="platform-id">
              <span class="platform-dot ${plat}"></span>
              ${escapeHtml(PLATFORM_LABELS[plat])}
            </span>
            <span class="pill-badge ${sess ? 'ok' : 'warn'}">${sess ? 'Sesión activa' : 'Sin login'}</span>
          </div>
          <div style="font-size: 0.78rem; color: var(--text-tertiary);" class="tabular">
            ${sess ? `Último acceso: ${escapeHtml(formatDisplayDate(sess.last_login_at))}` : 'Inicia sesión manual para conservar cookies.'}
          </div>
          <div class="session-stats tabular">
            <div class="session-stat-item">
              <span class="session-stat-num">${st.planeadas}</span>
              <span class="session-stat-lbl">Planeadas</span>
            </div>
            <div class="session-stat-item">
              <span class="session-stat-num">${st.listasParaValidar}</span>
              <span class="session-stat-lbl">Validar</span>
            </div>
            <div class="session-stat-item">
              <span class="session-stat-num">${st.enviadas}</span>
              <span class="session-stat-lbl">Enviadas</span>
            </div>
          </div>
          <button class="btn btn-secondary btn-sm" type="button" ${isRunning ? 'disabled' : ''} data-login-platform="${escapeHtml(plat)}">
            Iniciar sesión manual
          </button>
        </article>
      `;
    })
    .join('');

  document.getElementById('totalsSummary').textContent =
    `${totals.total} vacantes registradas · ${totals.planeadas} planeadas · ${totals.enviadas} enviadas`;

  const jobsList = document.getElementById('jobsList');
  const activeEl = document.activeElement;
  const isEditingInputInsideJobs = Boolean(
    !forceJobsRender &&
      jobsList &&
      activeEl &&
      jobsList.contains(activeEl) &&
      (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA'),
  );
  if (isEditingInputInsideJobs) {
    updateLiveLogsOnly(activeTask);
    return;
  }

  const q = searchQuery.trim().toLowerCase();
  const filtered = applications.filter((a) => {
    if (platformFilter !== 'all' && a.platform !== platformFilter) return false;
    if (statusFilter === 'all') {
      if (a.status === 'descartada') return false;
    } else if (a.status !== statusFilter) {
      return false;
    }
    if (q) {
      const hay = `${a.title} ${a.company} ${a.location || ''} ${a.role_detected || ''} ${a.reason || ''} ${a.notes || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    jobsList.className = 'jobs-grid';
    jobsList.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <div class="empty-icon" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="7" width="20" height="14" rx="2" ry="2" />
            <path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
          </svg>
        </div>
        <h3 class="empty-title">No hay vacantes en esta vista</h3>
        <p class="empty-desc">
          ${q ? 'No hubo coincidencias con tu búsqueda. Prueba otro término o limpia el filtro.' : 'Ejecuta "Buscar y Previsualizar con Gemini" arriba para analizar ofertas con tus puestos y ciudades configuradas.'}
        </p>
      </div>
    `;
  } else if (viewMode === 'table') {
    renderJobsTable(filtered, isRunning);
  } else {
    renderJobsCards(filtered, isRunning);
  }

  updateLiveLogsOnly(activeTask);
}

function updateLiveLogsOnly(activeTask) {
  const logsEl = document.getElementById('liveLogs');
  if (activeTask && activeTask.logs.length > 0) {
    const shouldScroll = logsEl.scrollTop + logsEl.clientHeight >= logsEl.scrollHeight - 30;
    logsEl.textContent = activeTask.logs.join('\n');
    if (shouldScroll) {
      logsEl.scrollTop = logsEl.scrollHeight;
    }
  }
}

function setPlatformFilter(val, btn) {
  platformFilter = val;
  document.querySelectorAll('#platformTabs .seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  render(true);
}

function setStatusFilter(val, btn) {
  statusFilter = val;
  document.querySelectorAll('#statusTabs .seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  render(true);
}

function setViewMode(mode, btn) {
  viewMode = mode;
  document.querySelectorAll('#viewModeToggle .seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  render(true);
}

function toggleJobDetails(id) {
  if (expandedJobIds.has(id)) {
    expandedJobIds.delete(id);
  } else {
    expandedJobIds.add(id);
  }
  render(true);
}

function onFilePicked(input) {
  const lbl = document.getElementById('cvFileChosenLabel');
  if (input.files && input.files[0]) {
    lbl.textContent = input.files[0].name;
  } else {
    lbl.textContent = 'Elegir archivo PDF';
  }
}

async function uploadCvFile(file) {
  if (!file) return;
  const { ok, data } = await apiFetch('/api/cv', {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: file,
    timeoutMs: 30000,
  });
  if (!ok) {
    showToast(data?.error || 'Error subiendo CV', 'err');
    return;
  }
  showToast(`CV cargado correctamente (${data.charCount} caracteres).`, 'ok');
  await fetchState(true);
}

function uploadSelectedCv() {
  const input = document.getElementById('cvFileInput');
  if (!input.files || !input.files[0]) {
    showToast('Selecciona primero un archivo PDF.', 'err');
    return;
  }
  void uploadCvFile(input.files[0]);
}

async function startLogin(platform) {
  const { ok, data } = await apiFetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform }),
  });
  if (!ok) {
    showToast(data?.error || 'No se pudo iniciar login', 'err');
    return;
  }
  showToast(`Abriendo navegador para login en ${PLATFORM_LABELS[platform]}...`);
  await fetchState(true);
}

async function startPreview() {
  const platforms = Array.from(
    document.querySelectorAll('input[name="previewPlatform"]:checked'),
  ).map((el) => el.value);
  const locations = Array.from(
    document.querySelectorAll('input[name="previewLocation"]:checked'),
  ).map((el) => el.value);
  const maxPerPlatform = Number(document.getElementById('maxPerPlatform').value) || 5;

  const { ok, data } = await apiFetch('/api/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platforms, locations, maxPerPlatform }),
  });
  if (!ok) {
    showToast(data?.error || 'No se pudo iniciar la vista previa', 'err');
    return;
  }
  showToast('Vista previa iniciada. Los resultados aparecerán en tiempo real.', 'ok');
  await fetchState(true);
}

async function stopActiveTask() {
  const { ok, data } = await apiFetch('/api/task/stop', { method: 'POST' });
  if (!ok) {
    showToast(data?.error || 'No hay una tarea activa para detener', 'err');
    return;
  }
  showToast('Búsqueda detenida inmediatamente.', 'ok');
  await fetchState(true);
}

async function applySingleJob(id) {
  const { ok, data } = await apiFetch(`/api/apply/${id}`, { method: 'POST' });
  if (!ok) {
    showToast(data?.error || 'No se pudo abrir la postulación', 'err');
    return;
  }
  showToast('Abriendo vacante con freno Human-in-the-loop...');
  await fetchState(true);
}

async function applyAllPlanned() {
  const { ok, data } = await apiFetch('/api/apply-planned', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: platformFilter }),
  });
  if (!ok) {
    showToast(data?.error || 'No se pudo iniciar la postulación en lote', 'err');
    return;
  }
  showToast('Iniciando postulación asistida sobre vacantes planeadas...', 'ok');
  await fetchState(true);
}

function adjustTotalsForStatusChange(prevStatus, nextStatus) {
  if (!currentState || !currentState.totals || prevStatus === nextStatus) return;
  const keyMap = {
    planeada: 'planeadas',
    descartada: 'descartadas',
    lista_para_validar: 'listasParaValidar',
    enviada: 'enviadas',
  };
  const prevKey = keyMap[prevStatus];
  const nextKey = keyMap[nextStatus];
  if (prevKey && typeof currentState.totals[prevKey] === 'number') {
    currentState.totals[prevKey] = Math.max(0, currentState.totals[prevKey] - 1);
  }
  if (nextKey && typeof currentState.totals[nextKey] === 'number') {
    currentState.totals[nextKey] += 1;
  } else if (!nextKey && typeof currentState.totals.total === 'number') {
    currentState.totals.total = Math.max(0, currentState.totals.total - 1);
  }
}

async function updateJobStatus(id, status) {
  if (document.activeElement instanceof HTMLElement) {
    const jobsList = document.getElementById('jobsList');
    if (jobsList && jobsList.contains(document.activeElement)) {
      document.activeElement.blur();
    }
  }

  if (currentState && Array.isArray(currentState.applications)) {
    const item = currentState.applications.find((a) => a.id === id);
    if (item && item.status !== status) {
      const prevStatus = item.status;
      item.status = status;
      adjustTotalsForStatusChange(prevStatus, status);
      expandedJobIds.delete(id);
      render(true);
    }
  }

  const { ok, data } = await apiFetch(`/api/applications/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  if (!ok) {
    showToast(data?.error || 'No se pudo actualizar el estado.', 'err');
    await fetchState(true);
    return;
  }
  showToast(
    status === 'descartada'
      ? 'Vacante descartada y ocultada de tus activas.'
      : `Estado actualizado a ${status.replace(/_/g, ' ')}`,
    'ok',
  );
  await fetchState(true);
}

async function deleteSingleJob(id) {
  if (currentState && Array.isArray(currentState.applications)) {
    const idx = currentState.applications.findIndex((a) => a.id === id);
    if (idx >= 0) {
      const [removed] = currentState.applications.splice(idx, 1);
      adjustTotalsForStatusChange(removed.status, null);
      expandedJobIds.delete(id);
      render(true);
    }
  }

  const { ok, data } = await apiFetch(`/api/applications/${id}`, {
    method: 'DELETE',
  });
  if (!ok) {
    showToast(data?.error || 'No se pudo eliminar la vacante.', 'err');
    await fetchState(true);
    return;
  }
  showToast('Vacante eliminada de la lista.', 'ok');
  await fetchState(true);
}

async function saveJobNotes(id) {
  const input = document.getElementById(`noteInput-${id}`);
  if (!input) return;
  const notes = input.value.trim();
  const { ok, data } = await apiFetch(`/api/applications/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes }),
  });
  if (ok) {
    input.blur();
    showToast('Nota guardada en SQLite.', 'ok');
    await fetchState(true);
  } else {
    showToast(data?.error || 'No se pudo guardar la nota.', 'err');
  }
}

function exportCsv(status) {
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  window.location.href = `/api/applications/export.csv${query}`;
}

async function sendPromptResponse(value) {
  const { ok, data } = await apiFetch('/api/prompt/respond', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ response: value ?? '' }),
  });
  if (!ok) {
    showToast(data?.error || 'Error enviando respuesta', 'err');
    return;
  }
  const input = document.getElementById('promptCustomInput');
  if (input) input.value = '';
  await fetchState(true);
}

function openSettingsModal() {
  if (!currentState) return;
  const cfg = currentState.config;
  draftSettings = {
    queries: [...(cfg.searchQueries || [])],
    locations: [...(cfg.searchLocations || [])],
    excluded: [...(cfg.excludedRoles || [])],
  };

  document.getElementById('cfgCandidateName').value = cfg.candidateName || '';
  document.getElementById('cfgYearsOfExperience').value =
    cfg.yearsOfExperience !== undefined ? cfg.yearsOfExperience : 2;
  document.getElementById('cfgExpectedSalary').value = cfg.expectedSalary || 18000;
  document.getElementById('cfgMinSalary').value = cfg.minVisibleSalary || 15000;
  document.getElementById('cfgAllowRemote').checked = cfg.allowRemote !== false;
  document.getElementById('cfgCustomNotes').value = cfg.customProfileNotes || '';

  renderChipLists();
  document.getElementById('settingsModalBackdrop').classList.add('open');
}

function closeSettingsModal() {
  document.getElementById('settingsModalBackdrop').classList.remove('open');
}

function renderChipLists() {
  const map = [
    { key: 'queries', id: 'chipsQueries' },
    { key: 'locations', id: 'chipsLocations' },
    { key: 'excluded', id: 'chipsExcluded' },
  ];

  for (const item of map) {
    const el = document.getElementById(item.id);
    if (!el) continue;
    const arr = draftSettings[item.key];
    if (arr.length === 0) {
      el.innerHTML = '<span class="field-hint">Sin elementos agregados.</span>';
      continue;
    }
    el.innerHTML = arr
      .map(
        (val, idx) => `
          <span class="chip-item">
            <span>${escapeHtml(val)}</span>
            <button class="chip-remove" type="button" aria-label="Eliminar" data-remove-chip="${item.key}" data-chip-index="${idx}">&times;</button>
          </span>
        `,
      )
      .join('');
  }
}

function addChip(key) {
  const inputId =
    key === 'queries'
      ? 'inputNewQuery'
      : key === 'locations'
        ? 'inputNewLocation'
        : 'inputNewExcluded';
  const input = document.getElementById(inputId);
  if (!input) return;
  const val = input.value.trim();
  if (!val) return;

  if (!draftSettings[key].includes(val)) {
    draftSettings[key].push(val);
  }
  input.value = '';
  renderChipLists();
}

function removeChip(key, index) {
  if (!Array.isArray(draftSettings[key])) return;
  draftSettings[key].splice(index, 1);
  renderChipLists();
}

function setModalButtonsDisabled(backdropId, disabled) {
  const modal = document.getElementById(backdropId);
  if (!modal) return;
  modal.querySelectorAll('button').forEach((btn) => {
    btn.disabled = disabled;
  });
}

async function saveSettings() {
  if (isMutatingModal) return;
  isMutatingModal = true;
  setModalButtonsDisabled('settingsModalBackdrop', true);

  try {
    const rawYears = Number(document.getElementById('cfgYearsOfExperience').value);
    const yearsOfExperience =
      Number.isFinite(rawYears) && rawYears >= 0 ? Math.min(40, Math.round(rawYears)) : 2;

    const payload = {
      candidateName: document.getElementById('cfgCandidateName').value.trim(),
      yearsOfExperience,
      expectedSalary: Number(document.getElementById('cfgExpectedSalary').value) || 18000,
      minVisibleSalary: Number(document.getElementById('cfgMinSalary').value) || 15000,
      allowRemote: document.getElementById('cfgAllowRemote').checked,
      searchQueries: draftSettings.queries,
      searchLocations: draftSettings.locations,
      excludedRoles: draftSettings.excluded,
      customProfileNotes: document.getElementById('cfgCustomNotes').value.trim(),
    };

    const { ok, data } = await apiFetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!ok) {
      showToast(data?.error || 'Error guardando configuración', 'err');
      return;
    }

    closeSettingsModal();
    showToast('Configuración guardada. Las nuevas búsquedas usarán estos puestos y lugares.', 'ok');
    await fetchState(true);
  } finally {
    isMutatingModal = false;
    setModalButtonsDisabled('settingsModalBackdrop', false);
  }
}

async function resetSettings() {
  if (isMutatingModal) return;
  isMutatingModal = true;
  setModalButtonsDisabled('settingsModalBackdrop', true);

  try {
    const { ok, data } = await apiFetch('/api/settings', { method: 'DELETE' });
    if (!ok) {
      showToast(data?.error || 'No se pudo restablecer la configuración.', 'err');
      return;
    }
    closeSettingsModal();
    showToast('Configuración restablecida a valores base (.env).', 'ok');
    await fetchState(true);
  } finally {
    isMutatingModal = false;
    setModalButtonsDisabled('settingsModalBackdrop', false);
  }
}

function openCvModal() {
  document.getElementById('cvModalBackdrop').classList.add('open');
}

function closeCvModal() {
  document.getElementById('cvModalBackdrop').classList.remove('open');
}

function openClearModal() {
  if (!currentState) return;
  const totals = currentState.totals || {};
  const nonSentCount =
    Number(totals.planeadas ?? 0) +
    Number(totals.listasParaValidar ?? 0) +
    Number(totals.descartadas ?? 0);
  const sentCount = Number(totals.enviadas ?? 0);
  const totalCount = Number(totals.total ?? 0);

  const platLabel = platformFilter === 'all' ? 'Todas las plataformas' : (PLATFORM_LABELS[platformFilter] || platformFilter);
  const statusLabels = {
    planeada: 'Planeadas',
    lista_para_validar: 'Por validar',
    enviada: 'Enviadas',
    descartada: 'Descartadas',
    all: 'Todos los estados',
  };
  const statusLabel = statusLabels[statusFilter] || statusFilter;

  document.getElementById('clearEvaluatedSummary').textContent =
    `Se eliminarán ${nonSentCount} vacante(s) planeadas, por validar o descartadas. Tus ${sentCount} postulación(es) enviadas se conservarán intactas.`;
  document.getElementById('clearFilteredSummary').textContent =
    `Filtro activo: ${platLabel} · ${statusLabel}. Solo se limpiarán los registros que coinciden con estos dos selectores.`;
  document.getElementById('clearAllSummary').textContent =
    `Eliminará las ${totalCount} vacante(s) registradas en SQLite para empezar completamente desde cero.`;

  document.getElementById('clearModalBackdrop').classList.add('open');
}

function closeClearModal() {
  document.getElementById('clearModalBackdrop').classList.remove('open');
}

async function executeClearApplications(scope) {
  if (isMutatingModal) return;
  isMutatingModal = true;
  setModalButtonsDisabled('clearModalBackdrop', true);

  try {
    const payload = { scope };
    if (scope === 'filtered') {
      if (platformFilter !== 'all') payload.platform = platformFilter;
      if (statusFilter !== 'all') payload.status = statusFilter;
    }

    const { ok, data } = await apiFetch('/api/applications', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!ok) {
      showToast(data?.error || 'No se pudieron limpiar las vacantes.', 'err');
      return;
    }

    expandedJobIds.clear();
    closeClearModal();
    const count = Number(data?.deletedCount ?? 0);
    showToast(
      count > 0
        ? `Listo: se limpiaron ${count} vacante(s).`
        : 'No había vacantes para limpiar en esa selección.',
      'ok',
    );
    await fetchState(true);
  } finally {
    isMutatingModal = false;
    setModalButtonsDisabled('clearModalBackdrop', false);
  }
}

function toggleConsole() {
  consoleCollapsed = !consoleCollapsed;
  const body = document.getElementById('consoleBody');
  const btn = document.getElementById('btnToggleConsole');
  body.classList.toggle('collapsed', consoleCollapsed);
  btn.textContent = consoleCollapsed ? 'Mostrar' : 'Ocultar';
}

function scrollToConsole() {
  if (consoleCollapsed) {
    toggleConsole();
  }
  document.getElementById('consoleSection').scrollIntoView({ behavior: 'smooth' });
}

async function copyConsoleLogs() {
  const text = document.getElementById('liveLogs').textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    showToast('Logs copiados al portapapeles.', 'ok');
  } catch {
    showToast('No se pudo acceder al portapapeles.', 'err');
  }
}

/* ==========================================================================
   Event Listeners y Delegación (100% compatible con CSP script-src 'self')
   ========================================================================== */
document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  const actionBtn = target.closest('[data-action]');
  if (actionBtn) {
    const action = actionBtn.getAttribute('data-action');
    switch (action) {
      case 'stop-task':
        void stopActiveTask();
        break;
      case 'open-settings':
        openSettingsModal();
        break;
      case 'close-settings':
        closeSettingsModal();
        break;
      case 'save-settings':
        void saveSettings();
        break;
      case 'reset-settings':
        void resetSettings();
        break;
      case 'open-cv':
        openCvModal();
        break;
      case 'close-cv':
        closeCvModal();
        break;
      case 'open-clear-modal':
        openClearModal();
        break;
      case 'close-clear-modal':
        closeClearModal();
        break;
      case 'scroll-console':
        scrollToConsole();
        break;
      case 'toggle-console':
        toggleConsole();
        break;
      case 'copy-logs':
        void copyConsoleLogs();
        break;
      case 'upload-cv':
        uploadSelectedCv();
        break;
      case 'start-preview':
        void startPreview();
        break;
      case 'apply-planned':
        void applyAllPlanned();
        break;
      case 'send-custom-prompt': {
        const input = document.getElementById('promptCustomInput');
        void sendPromptResponse(input ? input.value : '');
        break;
      }
      case 'export-csv':
        exportCsv(actionBtn.getAttribute('data-csv-status') || '');
        break;
      default:
        break;
    }
    return;
  }

  const promptBtn = target.closest('[data-prompt-value]');
  if (promptBtn) {
    void sendPromptResponse(promptBtn.getAttribute('data-prompt-value') || '');
    return;
  }

  const loginBtn = target.closest('[data-login-platform]');
  if (loginBtn) {
    const plat = loginBtn.getAttribute('data-login-platform');
    if (plat) void startLogin(plat);
    return;
  }

  const viewBtn = target.closest('[data-view-mode]');
  if (viewBtn) {
    const mode = viewBtn.getAttribute('data-view-mode');
    if (mode) setViewMode(mode, viewBtn);
    return;
  }

  const platTab = target.closest('[data-platform-filter]');
  if (platTab) {
    const plat = platTab.getAttribute('data-platform-filter');
    if (plat) setPlatformFilter(plat, platTab);
    return;
  }

  const statusTab = target.closest('[data-status-filter]');
  if (statusTab) {
    const st = statusTab.getAttribute('data-status-filter');
    if (st) setStatusFilter(st, statusTab);
    return;
  }

  const clearBtn = target.closest('[data-clear-scope]');
  if (clearBtn) {
    const scope = clearBtn.getAttribute('data-clear-scope');
    if (scope) void executeClearApplications(scope);
    return;
  }

  const addChipBtn = target.closest('[data-add-chip]');
  if (addChipBtn) {
    const key = addChipBtn.getAttribute('data-add-chip');
    if (key) addChip(key);
    return;
  }

  const removeChipBtn = target.closest('[data-remove-chip]');
  if (removeChipBtn) {
    const key = removeChipBtn.getAttribute('data-remove-chip');
    const idx = Number(removeChipBtn.getAttribute('data-chip-index'));
    if (key && Number.isInteger(idx)) {
      removeChip(key, idx);
    }
    return;
  }

  const jobActionBtn = target.closest('[data-job-action]');
  if (jobActionBtn) {
    const jobAction = jobActionBtn.getAttribute('data-job-action');
    const jobId = Number(jobActionBtn.getAttribute('data-job-id'));
    if (!Number.isInteger(jobId)) return;
    if (jobAction === 'apply') {
      void applySingleJob(jobId);
    } else if (jobAction === 'status') {
      const nextStatus = jobActionBtn.getAttribute('data-next-status');
      if (nextStatus) void updateJobStatus(jobId, nextStatus);
    } else if (jobAction === 'delete') {
      void deleteSingleJob(jobId);
    } else if (jobAction === 'details') {
      toggleJobDetails(jobId);
    } else if (jobAction === 'save-note') {
      void saveJobNotes(jobId);
    }
  }
});

document.getElementById('cvFileInput')?.addEventListener('change', (e) => {
  onFilePicked(e.target);
});

document.getElementById('jobSearchInput')?.addEventListener('input', (e) => {
  searchQuery = e.target.value || '';
  render(true);
});

[
  { id: 'inputNewQuery', key: 'queries' },
  { id: 'inputNewLocation', key: 'locations' },
  { id: 'inputNewExcluded', key: 'excluded' },
].forEach(({ id, key }) => {
  document.getElementById(id)?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addChip(key);
    }
  });
});

document.getElementById('settingsModalBackdrop')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeSettingsModal();
});

document.getElementById('cvModalBackdrop')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeCvModal();
});

document.getElementById('clearModalBackdrop')?.addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeClearModal();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeCvModal();
    closeSettingsModal();
    closeClearModal();
  }
});

const dropzone = document.getElementById('dropzone');
dropzone?.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('drag');
});
dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
dropzone?.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('drag');
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) {
    document.getElementById('cvFileChosenLabel').textContent = file.name;
    void uploadCvFile(file);
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    void fetchState(true);
  }
});

void fetchState(true);
setInterval(() => {
  if (!document.hidden) {
    void fetchState(false);
  }
}, 1300);
