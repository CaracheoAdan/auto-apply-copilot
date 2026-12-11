let currentState = null;
let hasLoadedOnce = false;
let platformFilter = 'all';
let statusFilter = 'planeada';
let searchQuery = '';
let lastPromptId = null;
let consoleCollapsed = false;

const PLATFORM_LABELS = {
  linkedin: 'LinkedIn',
  indeed: 'Indeed México',
  computrabajo: 'Computrabajo México',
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
    .replace(/"/g, '&quot;');
}

function renderSkeletons() {
  const jobsList = document.getElementById('jobsList');
  if (!jobsList) return;
  jobsList.innerHTML = [1, 2, 3]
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

async function fetchState() {
  if (!hasLoadedOnce) {
    renderSkeletons();
  }
  try {
    const res = await fetch('/api/state');
    if (!res.ok) return;
    currentState = await res.json();
    hasLoadedOnce = true;
    render();
  } catch {
    // Si hay una desconexión breve del servidor, se reintenta en el siguiente intervalo.
  }
}

function render() {
  if (!currentState) return;
  const { cv, sessions, config, statsByPlatform, totals, applications, activeTask } = currentState;

  const salaryExpected = Number(config.expectedSalary || 18000).toLocaleString('es-MX');
  const salaryMin = Number(config.minVisibleSalary || 15000).toLocaleString('es-MX');
  const locationsText = (config.searchLocations || []).join(' · ');
  document.getElementById('candidateSummary').textContent =
    `${config.candidateName} · Esperado $${salaryExpected} MXN (desde $${salaryMin}) · ${locationsText}`;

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
  } else if (activeTask.status === 'error') {
    taskBadge.className = 'pill-badge err';
    taskBadge.innerHTML = `<span class="pulse-dot"></span><span>Error en tarea</span>`;
  } else {
    taskBadge.className = 'pill-badge ok';
    taskBadge.innerHTML = `<span class="pulse-dot"></span><span>Completada</span>`;
  }

  document.getElementById('btnPreview').disabled = isRunning;
  document.getElementById('btnApplyPlanned').disabled = isRunning;

  // KPI Strip & Tab counts
  document.getElementById('kpiPlanned').textContent = String(totals.planeadas ?? 0);
  document.getElementById('kpiValidate').textContent = String(totals.listasParaValidar ?? 0);
  document.getElementById('kpiSent').textContent = String(totals.enviadas ?? 0);
  document.getElementById('kpiDiscarded').textContent = String(totals.descartadas ?? 0);

  document.getElementById('countPlaneada').textContent = String(totals.planeadas ?? 0);
  document.getElementById('countValidar').textContent = String(totals.listasParaValidar ?? 0);
  document.getElementById('countEnviada').textContent = String(totals.enviadas ?? 0);
  document.getElementById('countDescartada').textContent = String(totals.descartadas ?? 0);

  // Error Banner
  const errorBanner = document.getElementById('errorBanner');
  if (activeTask && activeTask.status === 'error' && activeTask.error) {
    errorBanner.classList.add('visible');
    document.getElementById('errorBannerTitle').textContent = `Error: ${activeTask.label}`;
    document.getElementById('errorBannerMessage').textContent = activeTask.error;
  } else {
    errorBanner.classList.remove('visible');
  }

  // Prompt Banner (solo reconstruye botones cuando cambia pendingPrompt.id para no perder foco)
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
          return `<button type="button" class="btn ${btnStyle}" onclick='sendPromptResponse(${JSON.stringify(c.value)})'>${escapeHtml(c.label)}</button>`;
        })
        .join('');
    }
  } else {
    lastPromptId = null;
    promptBanner.classList.remove('visible');
  }

  // CV Status & Modal Text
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
  document.getElementById('cvPathInfo').textContent = cv.filePath;

  // Sesiones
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
            ${sess ? `Último acceso: ${escapeHtml(sess.last_login_at)}` : 'Inicia sesión manual para conservar cookies.'}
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
          <button class="btn btn-secondary btn-sm" type="button" ${isRunning ? 'disabled' : ''} onclick="startLogin('${plat}')">
            Iniciar sesión manual
          </button>
        </article>
      `;
    })
    .join('');

  // Resumen & Lista de Vacantes
  document.getElementById('totalsSummary').textContent =
    `${totals.total} vacantes registradas en total · ${totals.planeadas} planeadas · ${totals.enviadas} enviadas`;

  const q = searchQuery.trim().toLowerCase();
  const filtered = applications.filter((a) => {
    if (platformFilter !== 'all' && a.platform !== platformFilter) return false;
    if (statusFilter !== 'all' && a.status !== statusFilter) return false;
    if (q) {
      const hay = `${a.title} ${a.company} ${a.location || ''} ${a.role_detected || ''} ${a.reason || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const jobsList = document.getElementById('jobsList');
  if (filtered.length === 0) {
    jobsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
            <rect x="2" y="7" width="20" height="14" rx="2" ry="2" />
            <path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16" />
          </svg>
        </div>
        <h3 class="empty-title">No hay vacantes en esta vista</h3>
        <p class="empty-desc">
          ${q ? 'No hubo coincidencias con tu búsqueda. Prueba otro término o limpia el filtro.' : 'Ejecuta "Buscar y Previsualizar con Gemini" arriba para analizar ofertas reales en Celaya, León y Querétaro.'}
        </p>
      </div>
    `;
  } else {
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
        const isMidSalaryRange = (job.reason || '').includes('[Sueldo $15k-$18k]');
        const cleanReason = (job.reason || '').replace('[Sueldo $15k-$18k] ', '');

        return `
          <article class="job-card">
            <div class="job-top">
              <div>
                <h3 class="job-title">${escapeHtml(job.title)}</h3>
                <div class="job-sub">
                  <span>${escapeHtml(job.company)}</span>
                  <span>·</span>
                  <span>${escapeHtml(job.location || 'Sin ubicación')}</span>
                </div>
              </div>
              <div class="job-badges">
                <span class="pill-badge">
                  <span class="platform-dot ${escapeHtml(job.platform)}"></span>
                  ${escapeHtml(PLATFORM_LABELS[job.platform] || job.platform)}
                </span>
                ${isMidSalaryRange ? '<span class="pill-badge warn">Rango $15k–$18k</span>' : ''}
                <span class="score-meter tabular" title="Compatibilidad evaluada por Gemini">
                  <span class="score-bar"><span class="score-fill" style="width: ${score}%;"></span></span>
                  <span>${score}/100</span>
                </span>
                <span class="pill-badge ${statusClass}">${escapeHtml(job.status.replace(/_/g, ' ').toUpperCase())}</span>
              </div>
            </div>

            ${
              job.role_detected || cleanReason || job.description_snippet
                ? `<div class="job-analysis">
                    ${job.role_detected ? `<div><strong>Rol detectado:</strong> ${escapeHtml(job.role_detected)}</div>` : ''}
                    ${cleanReason ? `<div><strong>Análisis Gemini:</strong> ${escapeHtml(cleanReason)}</div>` : ''}
                    ${job.description_snippet ? `<div class="job-snippet">${escapeHtml(job.description_snippet)}...</div>` : ''}
                  </div>`
                : ''
            }

            <div class="job-actions">
              <button class="btn btn-primary btn-sm" type="button" ${isRunning ? 'disabled' : ''} onclick="applySingleJob(${job.id})">
                Abrir y llenar (Human-in-the-loop)
              </button>
              <button class="btn btn-success btn-sm" type="button" onclick="updateJobStatus(${job.id}, 'enviada')">
                Marcar Enviada
              </button>
              <button class="btn btn-danger btn-sm" type="button" onclick="updateJobStatus(${job.id}, 'descartada')">
                Descartar
              </button>
              <a class="job-link" href="${escapeHtml(job.url)}" target="_blank" rel="noopener noreferrer">
                Abrir oferta
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                  <polyline points="15 3 21 3 21 9" />
                  <line x1="10" y1="14" x2="21" y2="3" />
                </svg>
              </a>
            </div>
          </article>
        `;
      })
      .join('');
  }

  // Logs en vivo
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
  render();
}

function setStatusFilter(val, btn) {
  statusFilter = val;
  document.querySelectorAll('#statusTabs .seg-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  render();
}

function onSearchInput(val) {
  searchQuery = val || '';
  render();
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
  const res = await fetch('/api/cv', {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: file,
  });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'Error subiendo CV', 'err');
    return;
  }
  showToast(`CV cargado correctamente (${data.charCount} caracteres).`, 'ok');
  await fetchState();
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
  const res = await fetch('/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform }),
  });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'No se pudo iniciar login', 'err');
    return;
  }
  showToast(`Abriendo navegador para login en ${PLATFORM_LABELS[platform]}...`);
  await fetchState();
}

async function startPreview() {
  const platforms = Array.from(
    document.querySelectorAll('input[name="previewPlatform"]:checked'),
  ).map((el) => el.value);
  const locations = Array.from(
    document.querySelectorAll('input[name="previewLocation"]:checked'),
  ).map((el) => el.value);
  const maxPerPlatform = Number(document.getElementById('maxPerPlatform').value) || 5;

  const res = await fetch('/api/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platforms, locations, maxPerPlatform }),
  });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'No se pudo iniciar la vista previa', 'err');
    return;
  }
  showToast('Vista previa iniciada. Los resultados aparecerán en tiempo real.', 'ok');
  await fetchState();
}

async function applySingleJob(id) {
  const res = await fetch(`/api/apply/${id}`, { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'No se pudo abrir la postulación', 'err');
    return;
  }
  showToast('Abriendo vacante con freno Human-in-the-loop...');
  await fetchState();
}

async function applyAllPlanned() {
  const res = await fetch('/api/apply-planned', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: platformFilter }),
  });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'No se pudo iniciar la postulación en lote', 'err');
    return;
  }
  showToast('Iniciando postulación asistida sobre vacantes planeadas...', 'ok');
  await fetchState();
}

async function updateJobStatus(id, status) {
  const res = await fetch(`/api/applications/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
  if (res.ok) {
    showToast(`Estado actualizado a ${status.replace(/_/g, ' ')}`, 'ok');
    await fetchState();
  }
}

async function sendPromptResponse(value) {
  const res = await fetch('/api/prompt/respond', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ response: value ?? '' }),
  });
  const data = await res.json();
  if (!res.ok) {
    showToast(data.error || 'Error enviando respuesta', 'err');
    return;
  }
  const input = document.getElementById('promptCustomInput');
  if (input) input.value = '';
  await fetchState();
}

function openCvModal() {
  document.getElementById('cvModalBackdrop').classList.add('open');
}

function closeCvModal() {
  document.getElementById('cvModalBackdrop').classList.remove('open');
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

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeCvModal();
  }
});

const dropzone = document.getElementById('dropzone');
dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('drag');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('drag');
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) {
    document.getElementById('cvFileChosenLabel').textContent = file.name;
    void uploadCvFile(file);
  }
});

void fetchState();
setInterval(() => {
  void fetchState();
}, 1300);
