import {
  addDays,
  buildHomeSteps,
  buildSkateSteps,
  dateKeyInZone,
  daysBetween,
  extractYoutubeId,
  formatDateLong,
  formatDateShort,
  formatDuration,
  getPhase,
  getPlanDay,
  getRoundCount,
  getScheduleForDate,
  parseDateKey
} from "./core.js";

const STORE_KEY = "ritmo.patinaje.v1";
const screen = document.querySelector("#screen");
const modalHost = document.querySelector("#modal-host");
const toast = document.querySelector("#toast");
const resumeStrip = document.querySelector("#resume-strip");
const resumeCopy = document.querySelector("#resume-copy");
let plan;
let state;
let view = "today";
let clockHandle;
let lastSavedAt = 0;
let toastHandle;
let audioContext;
let wakeLock = null;
let playerInstance = null;
let playerToken = "";
let playerFallbackHandle;
let playerApiPromise;
let activePrompt = null;
let handlingTick = false;

const pad2 = (value) => String(value).padStart(2, "0");
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[character]));
const capitalize = (value) => value ? value.charAt(0).toUpperCase() + value.slice(1) : "";
const isPlainObject = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value));

function defaultState() {
  return {
    version: 1,
    settings: {
      startDate: plan.config.fechaInicio,
      phase: 1,
      criteria: Object.fromEntries(plan.fases.map((phase) => [String(phase.numero), phase.criterios.map(() => false)])),
      sound: true,
      vibration: true,
      videoOverrides: {},
      phasePromptDismissedDate: ""
    },
    history: {},
    activeSession: null
  };
}

function loadState() {
  const defaults = defaultState();
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    if (!isPlainObject(saved)) return defaults;
    const settings = isPlainObject(saved.settings) ? saved.settings : {};
    const criteria = { ...defaults.settings.criteria, ...(isPlainObject(settings.criteria) ? settings.criteria : {}) };
    for (const phase of plan.fases) {
      const key = String(phase.numero);
      const values = criteria[key];
      criteria[key] = phase.criterios.map((_, index) => Boolean(Array.isArray(values) ? values[index] : false));
    }
    return {
      ...defaults,
      ...saved,
      settings: {
        ...defaults.settings,
        ...settings,
        startDate: parseDateKey(settings.startDate) ? settings.startDate : defaults.settings.startDate,
        phase: Math.min(plan.fases.length, Math.max(1, Number(settings.phase) || 1)),
        criteria,
        sound: settings.sound !== false,
        vibration: settings.vibration !== false,
        videoOverrides: isPlainObject(settings.videoOverrides) ? settings.videoOverrides : {}
      },
      history: isPlainObject(saved.history) ? saved.history : {},
      activeSession: isPlainObject(saved.activeSession) ? saved.activeSession : null
    };
  } catch {
    return defaults;
  }
}

function persist(force = false) {
  if (!state) return;
  const now = Date.now();
  if (!force && now - lastSavedAt < 900) return;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
    lastSavedAt = now;
  } catch {
    showToast("No se pudo guardar el progreso en este dispositivo.");
  }
}

function todayKey() {
  const forced = new URLSearchParams(window.location.search).get("fecha");
  if (forced && parseDateKey(forced)) return forced;
  return dateKeyInZone(new Date(), plan.config.zonaHoraria);
}

function currentPhase() {
  return getPhase(plan, state.settings.phase) ?? plan.fases[0];
}

function scheduleLabel(schedule) {
  if (schedule.type === "rest") return "Descanso";
  if (schedule.type === "home") return plan.sesionesCasa[schedule.code]?.nombre ?? "Sesión en casa";
  return `Clase de patín · énfasis en ${schedule.emphasis}`;
}

function getDefinition(schedule, phaseNumber = state.settings.phase) {
  if (schedule.type === "home") {
    const session = plan.sesionesCasa[schedule.code];
    return {
      code: schedule.code,
      title: session.nombre,
      place: "Casa",
      targetMinutes: session.duracionObjetivoMin,
      steps: buildHomeSteps(plan, schedule.code)
    };
  }
  if (schedule.type === "skate") {
    return {
      code: `patin:${schedule.emphasis}`,
      title: `Clase de patín · énfasis en ${schedule.emphasis}`,
      place: "Pista",
      emphasis: schedule.emphasis,
      targetMinutes: plan.clasePatin.duracionObjetivoMin,
      steps: buildSkateSteps(plan, schedule.emphasis, phaseNumber)
    };
  }
  return null;
}

function formatTarget(minutes) {
  const value = Number(minutes) || 0;
  return value >= 60 ? `${Math.floor(value / 60)} h${value % 60 ? ` ${value % 60} min` : ""}` : `${value} min`;
}

function sessionBlockSummary(definition) {
  if (!definition) return [];
  if (definition.code.startsWith("patin:")) {
    return definition.steps.map((step) => ({
      title: step.title,
      detail: `${step.items.length} actividades`,
      time: `${step.minutes} min`,
      items: step.items.map((item) => ({ title: item.title, amount: item.amount }))
    }));
  }
  const groups = new Map();
  for (const step of definition.steps) {
    if (step.kind !== "exercise") continue;
    const current = groups.get(step.partName) ?? { title: step.partName, items: new Map() };
    const key = step.code ?? step.title;
    if (!current.items.has(key)) {
      let amount = step.metricType === "reps" ? `${step.reps} repeticiones` : `${step.seconds} s`;
      if (step.metricType === "tiempo" && step.seconds >= 60 && step.seconds % 60 === 0) amount = `${step.seconds / 60} min`;
      if (step.sideLabel) amount += " por lado";
      current.items.set(key, { title: step.title, amount });
    }
    groups.set(step.partName, current);
  }
  return [...groups.values()].map((group) => ({
    title: group.title,
    detail: `${group.items.size} ejercicios`,
    items: [...group.items.values()],
    time: group.title.toLowerCase().includes("circuito") ? "por rondas" : ""
  }));
}

function weekDots(dayInfo) {
  const offset = ((dayInfo.day - 1) % 7) + 1;
  return Array.from({ length: 7 }, (_, index) => {
    const number = index + 1;
    const classes = number < offset ? "is-past" : number === offset ? "is-today" : "";
    return `<span class="${classes}" aria-hidden="true"></span>`;
  }).join("");
}

function renderHero(dateKey, dayInfo, phase, schedule, title, targetMinutes = 0) {
  const dayLabel = `Día ${dayInfo.day} de ${plan.config.totalDias} · Semana ${dayInfo.week} · Fase ${phase.numero}`;
  return `
    <section class="today-hero">
      <div class="hero-topline">
        <span class="hero-date">${escapeHtml(formatDateLong(dateKey))}</span>
        <span class="phase-pill">Fase ${phase.numero} · ${escapeHtml(phase.nombre)}</span>
      </div>
      <div class="hero-grid">
        <div>
          <p class="hero-kicker">${escapeHtml(dayLabel)}</p>
          <h1>${escapeHtml(title)}</h1>
          ${schedule.type === "rest" ? "" : `<div class="hero-session"><strong>${schedule.type === "skate" ? "Pista" : "Casa"}</strong><span class="separator">·</span><span>${schedule.type === "skate" ? `Énfasis en ${escapeHtml(schedule.emphasis)}` : "Sesión guiada"}</span><span class="separator">·</span><span>${escapeHtml(formatTarget(targetMinutes))}</span></div>`}
        </div>
        <div class="week-progress" aria-label="Progreso de la semana ${dayInfo.week}">
          <div class="week-progress-heading"><span>Tu semana</span><strong>${pad2(dayInfo.day)}<span style="font-size:10px;color:rgba(255,255,255,.62)"> / ${plan.config.totalDias}</span></strong></div>
          <div class="week-dots">${weekDots(dayInfo)}</div>
          <div class="week-number">Semana ${dayInfo.week} de ${Math.ceil(plan.config.totalDias / 7)} · sigue a tu ritmo</div>
        </div>
      </div>
    </section>`;
}

function renderResumeCard(session) {
  if (!session) return "";
  const isSummary = session.status === "summary";
  const step = session.steps?.[session.stepIndex];
  const subtitle = isSummary ? "Tu resumen está listo para guardar." : step ? `Vas en ${step.title}${step.sideLabel ? ` · ${step.sideLabel}` : ""}.` : "Tu sesión está en curso.";
  return `
    <section class="resume-card">
      <div><strong>${isSummary ? "Sesión lista para guardar" : "Tienes una sesión en curso"}</strong><p>${escapeHtml(subtitle)}</p></div>
      <button class="button button-small" type="button" data-action="resume">${isSummary ? "Ver resumen" : "Continuar"}</button>
    </section>`;
}

function renderToday() {
  const dateKey = todayKey();
  const phase = currentPhase();
  const dayInfo = getPlanDay(dateKey, state.settings.startDate, plan.config.totalDias);
  const schedule = getScheduleForDate(plan, dateKey);
  const active = state.activeSession;

  if (dayInfo.status === "upcoming") {
    screen.innerHTML = `
      <section class="rest-card">
        <div class="rest-art" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M7 4h10M12 4v8l5 3M5 20h14M7 4c-1 5 0 8 5 11 5-3 6-6 5-11"/></svg></div>
        <p class="eyebrow" style="color:#c9c1e8;margin-top:18px">Tu plan personal · ${Math.ceil(plan.config.totalDias / 7)} semanas</p>
        <h1>El plan empieza el ${escapeHtml(formatDateLong(state.settings.startDate).replace(/^[^,]+,\s*/, ""))}</h1>
        <p>Ya está todo listo. La primera sesión será el día 1; tus ejercicios, temporizadores y progreso quedarán guardados en este dispositivo.</p>
        <button class="button button-coral" type="button" data-action="navigate" data-view="progress">Ver plan y ajustes</button>
      </section>`;
    return;
  }

  if (dayInfo.status === "finished") {
    const records = Object.values(state.history);
    const done = records.filter((record) => record.status === "done").length;
    const partial = records.filter((record) => record.status === "partial").length;
    screen.innerHTML = `
      <div class="page-heading"><div><div class="eyebrow"><span class="eyebrow-dot"></span> Cierre de ciclo</div><h1>¡Plan terminado!</h1><p>84 días de constancia, técnica y nuevas vueltas.</p></div></div>
      <section class="summary-hero">
        <div class="summary-check" aria-hidden="true">✓</div>
        <h1>Tu siguiente pista empieza aquí.</h1>
        <p>Revisa lo que completaste y, cuando quieras, inicia un nuevo ciclo con otra fecha.</p>
        <div class="button-row" style="margin-top:20px"><button class="button button-coral" type="button" data-action="navigate" data-view="progress">Reiniciar con nueva fecha</button><button class="button button-light" type="button" data-action="navigate" data-view="calendar">Ver calendario</button></div>
      </section>
      <div class="summary-metrics"><div class="metric-card"><strong>${done}</strong><span>sesiones completas</span></div><div class="metric-card"><strong>${partial}</strong><span>sesiones parciales</span></div><div class="metric-card"><strong>${records.length}</strong><span>días registrados</span></div></div>`;
    return;
  }

  const info = dayInfo.status === "active" ? `Día ${dayInfo.day} de ${plan.config.totalDias} · Semana ${dayInfo.week} · Fase ${phase.numero}` : "Plan de entrenamiento";
  if (schedule.type === "rest") {
    screen.innerHTML = `${active ? renderResumeCard(active) : ""}
      <section class="rest-card">
        <div class="rest-art" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M7 4h10M12 4v8l5 3M5 20h14M7 4c-1 5 0 8 5 11 5-3 6-6 5-11"/></svg></div>
        <p class="eyebrow" style="color:#c9c1e8;margin-top:18px">${escapeHtml(formatDateLong(dateKey))} · Día ${dayInfo.day} de ${plan.config.totalDias} · Semana ${dayInfo.week} · Fase ${phase.numero}</p>
        <h1>Hoy es descanso</h1>
      </section>`;
    return;
  }

  const definition = getDefinition(schedule, phase.numero);
  const blocks = sessionBlockSummary(definition);
  const resumed = active?.sessionDate === dateKey;
  const hasPendingSession = Boolean(active);
  screen.innerHTML = `
    ${active && !resumed ? renderResumeCard(active) : ""}
    ${renderHero(dateKey, dayInfo, phase, schedule, scheduleLabel(schedule), definition.targetMinutes)}
    ${resumed ? renderResumeCard(active) : ""}
    <div class="today-layout">
      <section class="section-card">
        <div class="section-title-row"><div><h2>Lo que te espera</h2><p>${schedule.type === "skate" ? `${blocks.length} bloques · fase ${phase.numero}` : `${blocks.length} partes · a tu propio ritmo`}</p></div><span class="small-label">${schedule.type === "skate" ? "EN PISTA" : "EN CASA"}</span></div>
        <div class="block-list">${blocks.map((block, index) => `
          <div class="block-row"><span class="block-number">${pad2(index + 1)}</span><span class="block-row-copy"><strong>${escapeHtml(block.title)}</strong><small>${escapeHtml(block.detail)}</small><small class="block-exercise-list">${block.items.map((item) => `${escapeHtml(item.title)}${item.amount ? ` · ${escapeHtml(item.amount)}` : ""}`).join("  /  ")}</small></span><span class="block-time">${escapeHtml(block.time)}</span></div>`).join("")}</div>
      </section>
      <aside class="start-card">
        <span class="small-label">${escapeHtml(info)}</span>
        <h2>${hasPendingSession ? "Tienes una sesión pendiente" : "¿Lista para rodar?"}</h2>
        <p>${hasPendingSession ? "Guarda su resumen o continúa donde ibas antes de empezar otra sesión." : "Tu sesión, los dos temporizadores y el progreso se guardan en este teléfono."}</p>
        <div class="target-box"><span>Tiempo objetivo</span><strong>${escapeHtml(formatTarget(definition.targetMinutes))}</strong></div>
        <button class="button button-primary ${hasPendingSession ? "button-coral" : ""}" type="button" data-action="${hasPendingSession ? "resume" : "start-session"}">
          ${hasPendingSession ? (active.status === "summary" ? "Guardar resumen" : "Continuar sesión") : "Empezar entrenamiento"}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
        </button>
      </aside>
    </div>`;
}

function renderSession() {
  const session = state.activeSession;
  if (!session || session.status !== "running") {
    view = session?.status === "summary" ? "summary" : "today";
    render();
    return;
  }
  const step = session.steps[session.stepIndex];
  if (!step) {
    finishSession(true);
    return;
  }
  const paused = session.pausedAt != null;
  const nextStep = session.steps[session.stepIndex + 1];
  const stepTotalLabel = `Paso ${session.stepIndex + 1} de ${session.steps.length}`;
  const isBlock = step.kind === "block";
  const isRest = step.kind === "rest";
  const isReps = step.kind === "exercise" && step.metricType === "reps";
  const isCountdown = session.stepState === "countdown";
  const title = isRest ? step.title : step.title;
  let measurementLabel = "";
  if (isRest) measurementLabel = `Siguiente: ${step.nextLabel}`;
  else if (isBlock) measurementLabel = `${step.minutes} minutos · ${step.items.length} actividades`;
  else if (isReps) measurementLabel = `${step.reps} repeticiones${step.sideLabel ? ` · ${step.sideLabel.toLowerCase()}` : ""}`;
  else measurementLabel = `${step.seconds} segundos`;

  let selectedBlockItem = null;
  let displayCode = step.code ?? null;
  let displayTitle = title;
  let displayInstruction = step.instruction ?? "";
  if (isRest && step.nextCode) {
    const nextExercise = plan.ejercicios[step.nextCode];
    displayCode = step.nextCode;
    displayTitle = nextExercise?.nombre ?? step.nextLabel;
    displayInstruction = nextExercise?.instruccion ?? step.instruction;
  }
  if (isBlock) {
    const videoIndex = Number.isInteger(session.selectedItemIndex) ? session.selectedItemIndex : step.items.findIndex((item) => item.hasVideo);
    selectedBlockItem = videoIndex >= 0 ? step.items[videoIndex] : step.items[0];
    displayCode = selectedBlockItem?.code ?? null;
    displayTitle = selectedBlockItem?.title ?? step.title;
    displayInstruction = selectedBlockItem?.instruction ?? step.instruction;
  }

  const video = displayCode ? getVideoForApp(displayCode) : null;
  const stepStatus = isCountdown ? `Comenzamos en ${Math.max(1, Math.ceil((session.countdownEndAt - Date.now()) / 1000))}` : paused ? "En pausa" : isReps ? "Cronómetro ascendente" : isBlock ? "Tiempo del bloque" : isRest ? "Recuperación" : "Tiempo restante";
  const roundText = step.round ? `Ronda ${step.round}${step.roundTotal ? ` de ${step.roundTotal}` : ""}` : isBlock ? `Bloque ${step.blockNumber} de ${session.steps.length}` : "";
  const stepClasses = `step-timer${isCountdown ? " is-counting" : ""}`;
  const stepMeasure = isCountdown ? Math.max(1, Math.ceil((session.countdownEndAt - Date.now()) / 1000)) : "--:--";

  screen.innerHTML = `
    <div class="session-heading">
      <div><div class="eyebrow"><span class="eyebrow-dot"></span> ${escapeHtml(formatDateLong(session.sessionDate))}</div><h1>${escapeHtml(session.title)}</h1><p>${escapeHtml(session.place)} · Fase ${session.trainingPhase}</p></div>
      <span class="live-badge">${paused ? "Pausada" : "En curso"}</span>
    </div>
    <section class="total-timer-card" aria-label="Temporizador total de la sesión">
      <div class="total-timer-top"><span>Tiempo total · objetivo ${escapeHtml(formatTarget(session.targetMinutes))}</span><strong id="total-time">00:00 / ${formatDuration(session.targetSeconds)}</strong></div>
      <div class="total-progress"><span id="total-progress-fill"></span></div>
      <div id="goal-message" class="goal-message" ${session.goalReachedAt ? "" : "hidden"}>Llegaste a los ${escapeHtml(formatTarget(session.targetMinutes))}. Puedes terminar aquí o seguir.</div>
    </section>
    <div class="step-layout">
      <section class="current-step-card">
        <div class="step-topline"><span class="step-number">${escapeHtml(stepTotalLabel)} · ${escapeHtml(step.partName ?? "Clase de patín")}</span>${roundText ? `<span class="round-chip">${escapeHtml(roundText)}</span>` : ""}</div>
        <h2>${escapeHtml(title)}</h2>
        ${step.sideLabel ? `<span class="step-side">${escapeHtml(step.sideLabel)}</span>` : ""}
        <p class="step-instruction">${escapeHtml(step.instruction ?? "")}</p>
        ${step.alternative ? `<div class="step-alt"><strong>Si no se puede:</strong> ${escapeHtml(step.alternative)}</div>` : ""}
        <div class="step-measure"><span id="step-timer" class="${stepClasses}">${escapeHtml(String(stepMeasure))}</span><span id="step-timer-label" class="step-timer-label"><strong>${escapeHtml(measurementLabel)}</strong>${escapeHtml(stepStatus)}</span></div>
        ${isBlock ? renderBlockChecklist(step, session, selectedBlockItem) : ""}
        ${nextStep ? `<div class="next-step">A continuación<strong>${escapeHtml(nextStep.title)}${nextStep.sideLabel ? ` · ${escapeHtml(nextStep.sideLabel)}` : ""}</strong></div>` : `<div class="next-step">Último paso<strong>Al terminar verás el resumen de tu sesión</strong></div>`}
        <div class="step-controls">
          <button class="button button-primary" type="button" data-action="step-done" ${paused || isCountdown ? "disabled" : ""}>Hecho <span aria-hidden="true">✓</span></button>
          <button class="button button-light" type="button" data-action="step-skip" ${paused ? "disabled" : ""}>Saltar</button>
          <button class="button button-light" type="button" data-action="step-previous" ${paused || session.stepIndex === 0 ? "disabled" : ""}>Anterior</button>
        </div>
      </section>
      <aside class="video-column">
        <section class="video-card"><div id="video-frame" class="video-frame">${renderVideoFrame(displayCode, video, displayTitle, displayInstruction)}</div><div class="video-caption">${video ? `Video de ${escapeHtml(displayTitle)}${video.inicio ? ` · empieza en ${video.inicio} s` : ""}` : "Guía del ejercicio"}</div></section>
        ${isBlock ? `<div class="video-hint"><strong>Tip de bloque</strong>Marca cada actividad cuando la completes. El temporizador corresponde al bloque completo.</div>` : `<div class="video-hint"><strong>Recuerda</strong>${escapeHtml(displayInstruction || "Avanza con control y escucha a tu cuerpo.")}</div>`}
      </aside>
    </div>
    <div class="session-footer">
      <button class="button button-ghost" type="button" data-action="end-session">Terminar sesión</button>
      <div class="button-row"><button class="button ${paused ? "button-coral" : "button-light"}" type="button" data-action="toggle-pause">${paused ? "Seguir" : "Pausar"}</button></div>
    </div>`;
  mountVideo(displayCode, video, displayTitle, displayInstruction, `${session.id}:${step.id}:${session.selectedItemIndex ?? ""}:${paused ? "paused" : "playing"}`, paused);
  updateSessionDisplay();
}

function getVideoForApp(code) {
  const exercise = plan.ejercicios[code];
  if (!exercise?.video) return null;
  const override = state.settings.videoOverrides[code];
  const customId = typeof override === "string" ? override : override?.id;
  return {
    id: customId || exercise.video.id,
    inicio: Number.isFinite(Number(override?.inicio)) ? Number(override.inicio) : Number(exercise.video.inicio ?? 0)
  };
}

function renderVideoFrame(code, video, title, instruction) {
  if (!video) {
    return `<div class="video-empty"><div class="video-empty-content"><span class="video-play-mark" aria-hidden="true">✦</span><strong>${escapeHtml(title || "Sigue la indicación")}</strong><p>${escapeHtml(instruction || "No hay video asignado para esta actividad; sigue la lista del bloque.")}</p></div></div>`;
  }
  if (!navigator.onLine) return videoFallbackMarkup(video, title, instruction);
  return `<div id="yt-player" aria-label="Video de ${escapeHtml(title)}"></div>`;
}

function videoFallbackMarkup(video, title, instruction) {
  const link = `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}${video.inicio ? `&t=${encodeURIComponent(video.inicio)}s` : ""}`;
  return `<div class="video-empty"><div class="video-empty-content"><span class="video-play-mark" aria-hidden="true">↗</span><strong>${escapeHtml(title || "Video no disponible")}</strong><p>${escapeHtml(instruction || "El video no está disponible sin conexión.")}</p><a class="video-fallback-link" href="${link}" target="_blank" rel="noopener noreferrer">Abrir en YouTube ↗</a></div></div>`;
}

function renderBlockChecklist(step, session, selected) {
  const selectedCode = selected?.code;
  return `<div class="block-checklist">${step.items.map((item, index) => {
    const checkboxId = `block-check-${session.stepIndex}-${index}`;
    return `
      <div class="block-check${item.checked ? " is-checked" : ""}">
        <input id="${checkboxId}" type="checkbox" data-action="toggle-block-item" data-item-index="${index}" ${item.checked ? "checked" : ""} ${session.pausedAt != null ? "disabled" : ""} aria-label="Marcar ${escapeHtml(item.title)}">
        <label class="block-check-copy" for="${checkboxId}"><strong>${escapeHtml(item.title)}</strong><small>${escapeHtml(item.instruction)}</small></label>
        <span class="block-check-amount">${escapeHtml(item.amount)}</span>
        ${item.hasVideo && item.code ? `<button class="button button-small ${selectedCode === item.code ? "button-coral" : "button-light"}" type="button" data-action="select-block-video" data-item-index="${index}" aria-label="Ver video: ${escapeHtml(item.title)}">▶</button>` : ""}
      </div>`;
  }).join("")}</div>`;
}

function sessionElapsedMs(session, now = Date.now()) {
  const clock = session.pausedAt ?? now;
  return Math.max(0, clock - session.startedAt - (session.pausedMs ?? 0));
}

function stepElapsedMs(session, now = Date.now()) {
  const clock = session.pausedAt ?? now;
  return session.stepStartedAt == null ? 0 : Math.max(0, clock - session.stepStartedAt);
}

function updateSessionDisplay(now = Date.now()) {
  const session = state?.activeSession;
  if (!session || session.status !== "running" || view !== "session") return;
  const step = session.steps[session.stepIndex];
  if (!step) return;
  const total = Math.floor(sessionElapsedMs(session, now) / 1000);
  const totalEl = document.querySelector("#total-time");
  const progress = document.querySelector("#total-progress-fill");
  const goal = document.querySelector("#goal-message");
  if (totalEl) totalEl.textContent = `${formatDuration(total)} / ${formatDuration(session.targetSeconds)}`;
  if (progress) progress.style.width = `${Math.min(100, session.targetSeconds ? (total / session.targetSeconds) * 100 : 0)}%`;
  if (goal) goal.hidden = !session.goalReachedAt;

  const timer = document.querySelector("#step-timer");
  const label = document.querySelector("#step-timer-label");
  if (!timer || !label) return;
  let timerText = "00:00";
  let statusText = "";
  let strongText = "";
  if (session.stepState === "countdown") {
    const remaining = Math.max(0, Math.ceil((session.countdownEndAt - (session.pausedAt ?? now)) / 1000));
    timerText = String(remaining || 0);
    statusText = session.pausedAt != null ? "En pausa" : "Comenzamos en";
    strongText = "Prepárate";
    timer.classList.add("is-counting");
  } else if (step.kind === "exercise" && step.metricType === "reps") {
    timerText = formatDuration(Math.floor(stepElapsedMs(session, now) / 1000));
    statusText = session.pausedAt != null ? "En pausa" : "Cronómetro ascendente";
    strongText = `${step.reps} repeticiones${step.sideLabel ? ` · ${step.sideLabel.toLowerCase()}` : ""}`;
    timer.classList.remove("is-counting");
  } else {
    const duration = Math.max(0, Number(step.seconds) || 0);
    const remaining = Math.max(0, Math.ceil((duration * 1000 - stepElapsedMs(session, now)) / 1000));
    timerText = formatDuration(remaining);
    statusText = session.pausedAt != null ? "En pausa" : step.kind === "block" ? "Tiempo del bloque" : step.kind === "rest" ? "Recuperación" : "Tiempo restante";
    strongText = step.kind === "rest" ? `Siguiente: ${step.nextLabel}` : step.kind === "block" ? `${step.minutes} minutos · ${step.items.length} actividades` : `${step.seconds} segundos`;
    timer.classList.remove("is-counting");
  }
  timer.textContent = timerText;
  label.innerHTML = `<strong>${escapeHtml(strongText)}</strong>${escapeHtml(statusText)}`;
}

function initStep(session, index, startAt = Date.now(), isFirst = false) {
  const step = session.steps[index];
  if (!step) return;
  session.stepIndex = index;
  session.selectedItemIndex = undefined;
  const countdown = Number(plan.config.cuentaRegresivaS ?? 3);
  const needsCountdown = isFirst || step.kind === "block" || (step.kind === "exercise" && step.metricType === "tiempo");
  session.lastCue = "";
  if (needsCountdown && countdown > 0) {
    session.stepState = "countdown";
    session.countdownEndAt = startAt + countdown * 1000;
    session.stepStartedAt = null;
  } else {
    session.stepState = "running";
    session.countdownEndAt = null;
    session.stepStartedAt = startAt;
  }
}

function startSession() {
  const dateKey = todayKey();
  const dateInfo = getPlanDay(dateKey, state.settings.startDate, plan.config.totalDias);
  const schedule = getScheduleForDate(plan, dateKey);
  if (dateInfo.status !== "active" || schedule.type === "rest") return;
  const definition = getDefinition(schedule, state.settings.phase);
  if (!definition?.steps.length) {
    showToast("No se encontraron pasos para esta sesión.");
    return;
  }
  const startedAt = Date.now();
  const session = {
    id: `${dateKey}-${startedAt}`,
    status: "running",
    sessionDate: dateKey,
    code: definition.code,
    title: definition.title,
    place: definition.place,
    emphasis: definition.emphasis ?? null,
    trainingPhase: state.settings.phase,
    targetMinutes: definition.targetMinutes,
    targetSeconds: definition.targetMinutes * 60,
    startedAt,
    endedAt: null,
    pausedAt: null,
    pausedMs: 0,
    autoPaused: false,
    goalReachedAt: null,
    steps: definition.steps,
    stepIndex: 0,
    completedStepIds: [],
    skippedStepIds: [],
    selectedItemIndex: undefined,
    summaryDurationSeconds: null,
    completedNormally: false
  };
  initStep(session, 0, startedAt, true);
  state.activeSession = session;
  view = "session";
  unlockAudio();
  persist(true);
  requestWakeLock();
  render();
}

function getCurrentStep() {
  const session = state.activeSession;
  return session?.steps?.[session.stepIndex] ?? null;
}

function finishCurrentStep(result = "done", endTime = Date.now()) {
  const session = state.activeSession;
  if (!session || session.status !== "running" || session.pausedAt != null) return;
  const step = getCurrentStep();
  if (!step) return;
  if (result === "skipped") session.skippedStepIds.push(step.id);
  else session.completedStepIds.push(step.id);
  session.lastCue = "";
  if (session.stepIndex >= session.steps.length - 1) {
    finishSession(true);
    return;
  }
  const nextIndex = session.stepIndex + 1;
  initStep(session, nextIndex, endTime, false);
  persist(true);
  if (view === "session") renderSession();
}

function finishSession(reachedEnd = false) {
  const session = state.activeSession;
  if (!session || session.status !== "running") return;
  session.status = "summary";
  session.endedAt = Date.now();
  session.summaryDurationSeconds = Math.floor(sessionElapsedMs(session, session.endedAt) / 1000);
  const blockChecklistsComplete = session.steps.filter((step) => step.kind === "block").every((step) => step.items.every((item) => item.checked));
  session.completedNormally = Boolean(reachedEnd && session.skippedStepIds.length === 0 && session.completedStepIds.length === session.steps.length && blockChecklistsComplete);
  view = "summary";
  releaseWakeLock();
  persist(true);
  render();
}

function togglePause() {
  const session = state.activeSession;
  if (!session || session.status !== "running") return;
  const now = Date.now();
  if (session.pausedAt == null) {
    session.pausedAt = now;
    session.autoPaused = false;
    releaseWakeLock();
  } else {
    const pausedFor = Math.max(0, now - session.pausedAt);
    session.pausedMs += pausedFor;
    if (session.stepState === "countdown" && session.countdownEndAt != null) session.countdownEndAt += pausedFor;
    if (session.stepState === "running" && session.stepStartedAt != null) session.stepStartedAt += pausedFor;
    session.pausedAt = null;
    session.autoPaused = false;
    requestWakeLock();
  }
  persist(true);
  renderSession();
}

function previousStep() {
  const session = state.activeSession;
  if (!session || session.status !== "running" || session.pausedAt != null || session.stepIndex <= 0) return;
  const current = getCurrentStep();
  if (current) {
    session.completedStepIds = session.completedStepIds.filter((id) => id !== current.id);
    session.skippedStepIds = session.skippedStepIds.filter((id) => id !== current.id);
  }
  const previous = session.steps[session.stepIndex - 1];
  session.completedStepIds = session.completedStepIds.filter((id) => id !== previous.id);
  session.skippedStepIds = session.skippedStepIds.filter((id) => id !== previous.id);
  initStep(session, session.stepIndex - 1, Date.now(), false);
  persist(true);
  renderSession();
}

function resumeSession() {
  const session = state.activeSession;
  if (!session) return;
  closeModal();
  if (session.status === "summary") {
    view = "summary";
    render();
    return;
  }
  if (session.pausedAt != null) togglePause();
  view = "session";
  requestWakeLock();
  render();
}

function tick() {
  if (handlingTick || !state?.activeSession) return;
  const session = state.activeSession;
  if (session.status !== "running") return;
  handlingTick = true;
  try {
    const now = Date.now();
    const elapsed = sessionElapsedMs(session, now);
    if (!session.goalReachedAt && session.targetSeconds > 0 && elapsed >= session.targetSeconds * 1000) {
      session.goalReachedAt = new Date(session.startedAt + session.targetSeconds * 1000 + (session.pausedMs ?? 0)).toISOString();
      persist(true);
      showToast(`Llegaste a los ${formatTarget(session.targetMinutes)}. Puedes terminar aquí o seguir.`);
    }

    if (session.pausedAt == null) {
      const step = getCurrentStep();
      if (step && session.stepState === "countdown") {
        const remaining = Math.ceil((session.countdownEndAt - now) / 1000);
        if (remaining > 0 && remaining <= plan.config.cuentaRegresivaS) cueForSecond(session, `inicio:${session.stepIndex}`, remaining);
        if (remaining <= 0) {
          playFinishCue();
          session.stepState = "running";
          session.stepStartedAt = session.countdownEndAt;
          session.countdownEndAt = null;
          session.lastCue = "";
          persist(true);
          if (step.kind === "exercise" || step.kind === "rest" || step.kind === "block") {
            if (Number(step.seconds) > 0 && now - session.stepStartedAt >= step.seconds * 1000) {
              finishCurrentStep("done", session.stepStartedAt + step.seconds * 1000);
            } else if (view === "session") renderSession();
          }
        }
      } else if (step && step.kind !== "exercise-reps" && !(step.kind === "exercise" && step.metricType === "reps")) {
        const duration = Math.max(0, Number(step.seconds) || 0);
        const remaining = Math.ceil((duration * 1000 - stepElapsedMs(session, now)) / 1000);
        if (remaining > 0 && remaining <= 3) cueForSecond(session, `paso:${session.stepIndex}`, remaining);
        if (remaining <= 0) {
          playFinishCue();
          finishCurrentStep("done", (session.stepStartedAt ?? now) + duration * 1000);
        }
      }
    }

    if (view === "session") updateSessionDisplay(now);
    if (Date.now() - lastSavedAt > 4000) persist(true);
  } finally {
    handlingTick = false;
  }
}

function cueForSecond(session, prefix, second) {
  const key = `${prefix}:${second}`;
  if (session.lastCue === key) return;
  session.lastCue = key;
  playShortBeep();
}

function unlockAudio() {
  if (!state?.settings.sound) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    audioContext ??= new AudioContextClass();
    if (audioContext.state === "suspended") audioContext.resume();
  } catch {
    // El entrenamiento sigue funcionando aunque el navegador no permita audio.
  }
}

function playTone(frequency, duration, volume = .08) {
  if (!state?.settings.sound) return;
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    audioContext ??= new AudioContextClass();
    if (audioContext.state === "suspended") audioContext.resume();
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    oscillator.type = "sine";
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(volume, audioContext.currentTime);
    gain.gain.exponentialRampToValueAtTime(.001, audioContext.currentTime + duration);
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.start();
    oscillator.stop(audioContext.currentTime + duration);
  } catch {
    // No todos los dispositivos exponen Web Audio.
  }
}

function playShortBeep() { playTone(880, .12, .075); }
function playFinishCue() {
  playTone(620, .46, .11);
  if (state?.settings.vibration && "vibrate" in navigator) navigator.vibrate([140, 70, 140]);
}

async function requestWakeLock() {
  if (!state?.activeSession || state.activeSession.status !== "running" || state.activeSession.pausedAt != null || !("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch {
    // Wake Lock no existe o fue denegado; el resto de la app sigue funcionando.
  }
}

function releaseWakeLock() {
  if (!wakeLock) return;
  try { wakeLock.release(); } catch { /* el lock pudo liberarse al ocultar la app */ }
  wakeLock = null;
}

function getYoutubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (playerApiPromise) return playerApiPromise;
  playerApiPromise = new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => reject(new Error("YouTube tardó demasiado en responder")), 9000);
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      window.clearTimeout(timeout);
      if (typeof previous === "function") previous();
      resolve(window.YT);
    };
    const existing = document.querySelector('script[data-youtube-api="true"]');
    if (existing) return;
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.dataset.youtubeApi = "true";
    script.onerror = () => {
      window.clearTimeout(timeout);
      reject(new Error("No se pudo cargar YouTube"));
    };
    document.head.append(script);
  }).catch((error) => {
    playerApiPromise = null;
    throw error;
  });
  return playerApiPromise;
}

function destroyPlayer() {
  window.clearTimeout(playerFallbackHandle);
  if (playerInstance && typeof playerInstance.destroy === "function") {
    try { playerInstance.destroy(); } catch { /* el player ya no está montado */ }
  }
  playerInstance = null;
  playerToken = "";
}

function showVideoFallback(token, video, title, instruction) {
  if (token !== playerToken) return;
  const frame = document.querySelector("#video-frame");
  if (frame) frame.innerHTML = videoFallbackMarkup(video, title, instruction);
  if (playerInstance) {
    try { playerInstance.destroy(); } catch { /* ignorar */ }
    playerInstance = null;
  }
}

function mountVideo(code, video, title, instruction, token, paused = false) {
  if (view !== "session") {
    destroyPlayer();
    return;
  }
  if (!video || !navigator.onLine) {
    destroyPlayer();
    return;
  }
  if (playerToken === token && playerInstance) return;
  destroyPlayer();
  playerToken = token;
  playerFallbackHandle = window.setTimeout(() => showVideoFallback(token, video, title, instruction), 10_000);
  getYoutubeApi().then((YT) => {
    if (playerToken !== token) return;
    const target = document.querySelector("#yt-player");
    if (!target) return;
    playerInstance = new YT.Player(target, {
      host: "https://www.youtube-nocookie.com",
      videoId: video.id,
      playerVars: {
        autoplay: paused ? 0 : 1,
        start: Number(video.inicio) || 0,
        playsinline: 1,
        mute: 1,
        loop: 1,
        playlist: video.id,
        controls: 1,
        rel: 0,
        modestbranding: 1,
        enablejsapi: 1,
        origin: window.location.origin
      },
      events: {
        onReady: (event) => {
          if (playerToken !== token) return;
          window.clearTimeout(playerFallbackHandle);
          event.target.mute();
          if (paused) event.target.pauseVideo();
          else event.target.playVideo();
        },
        onError: () => showVideoFallback(token, video, title, instruction)
      }
    });
  }).catch(() => showVideoFallback(token, video, title, instruction));
}

function renderSummary() {
  const session = state.activeSession;
  if (!session || session.status !== "summary") {
    view = "today";
    render();
    return;
  }
  const completed = session.completedStepIds.length;
  const skipped = session.skippedStepIds.length;
  const rounds = getRoundCount(session.steps, session.completedStepIds);
  const elapsed = session.summaryDurationSeconds ?? Math.floor(sessionElapsedMs(session, session.endedAt ?? Date.now()) / 1000);
  const title = session.completedNormally ? "Sesión completada" : "Buen trabajo, Paola";
  const description = session.completedNormally ? "Terminaste todos los pasos. Cada vuelta cuenta." : "El entrenamiento quedó registrado como parcial; puedes anotar cómo te fue.";
  const reached = session.goalReachedAt ? `<p class="goal-message">Alcanzaste el tiempo objetivo de ${escapeHtml(formatTarget(session.targetMinutes))}.</p>` : "";
  screen.innerHTML = `
    <div class="page-heading"><div><div class="eyebrow"><span class="eyebrow-dot"></span> Resumen · ${escapeHtml(formatDateLong(session.sessionDate))}</div><h1>${escapeHtml(session.title)}</h1></div></div>
    <section class="summary-hero"><div class="summary-check" aria-hidden="true">${session.completedNormally ? "✓" : "↗"}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p>${reached}</section>
    <div class="summary-metrics"><div class="metric-card"><strong>${escapeHtml(formatDuration(elapsed))}</strong><span>tiempo total real</span></div><div class="metric-card"><strong>${completed}</strong><span>pasos completados · ${skipped} saltados</span></div><div class="metric-card"><strong>${rounds}</strong><span>rondas completas</span></div></div>
    <section class="section-card summary-note"><div class="section-title-row"><div><h2>¿Cómo te sentiste?</h2><p>Tu nota queda guardada con esta sesión.</p></div></div><textarea id="session-note" class="settings-field" style="width:100%;min-height:105px;padding:13px;border:1px solid var(--line);border-radius:14px;background:#fcfbf9;resize:vertical" placeholder="Escribe una nota para tu yo del futuro…">${escapeHtml(session.note ?? "")}</textarea><div class="summary-save-row"><button class="button button-light" type="button" data-action="discard-summary">Volver a Hoy</button><button class="button button-primary" type="button" data-action="save-summary">Guardar sesión</button></div></section>`;
}

function renderCalendar() {
  const start = state.settings.startDate;
  const today = todayKey();
  const total = plan.config.totalDias;
  const first = parseDateKey(start);
  if (!first) return;
  const weeks = [];
  for (let week = 0; week < Math.ceil(total / 7); week += 1) {
    const dates = Array.from({ length: 7 }, (_, day) => {
      const offset = week * 7 + day;
      return offset < total ? addDays(start, offset) : "";
    });
    weeks.push(dates);
  }
  const headings = ["L", "M", "X", "J", "V", "S", "D"];
  screen.innerHTML = `
    <div class="page-heading"><div><div class="eyebrow"><span class="eyebrow-dot"></span> Tu constancia, de un vistazo</div><h1>Calendario</h1><p>${escapeHtml(formatDateLong(start))} · ${plan.config.totalDias} días del plan</p></div></div>
    <div class="calendar-summary"><span class="legend-pill"><i class="legend-dot done"></i> Hecho</span><span class="legend-pill"><i class="legend-dot partial"></i> Parcial</span><span class="legend-pill"><i class="legend-dot"></i> No hecho</span><span class="legend-pill"><i class="legend-dot today"></i> Hoy</span></div>
    <div class="calendar-weeks">${weeks.map((dates, weekIndex) => {
      const firstDate = dates.find(Boolean);
      const lastDate = [...dates].reverse().find(Boolean);
      return `<section class="calendar-week"><div class="calendar-week-head"><strong>Semana ${weekIndex + 1}</strong><span>${escapeHtml(formatDateShort(firstDate))} — ${escapeHtml(formatDateShort(lastDate))}</span></div><div class="calendar-grid">${headings.map((day) => `<span class="calendar-day-head">${day}</span>`).join("")}${dates.map((dateKey) => {
        if (!dateKey) return `<span class="calendar-day is-empty" aria-hidden="true"></span>`;
        const entry = state.history[dateKey];
        const schedule = getScheduleForDate(plan, dateKey);
        const date = parseDateKey(dateKey);
        let statusClass = "";
        if (dateKey === today) statusClass = "is-today";
        else if (entry?.status === "done") statusClass = "is-done";
        else if (entry?.status === "partial") statusClass = "is-partial";
        else if (daysBetween(today, dateKey) > 0) statusClass = "is-future";
        const code = entry ? "✓" : schedule.type === "rest" ? "—" : schedule.type === "skate" ? "Pista" : schedule.code;
        return `<button class="calendar-day ${statusClass}" type="button" data-action="open-day" data-date="${dateKey}" aria-label="${escapeHtml(formatDateLong(dateKey))}${entry ? `, ${entry.status === "done" ? "completo" : "parcial"}` : ""}"><strong>${date.getUTCDate()}</strong><small>${escapeHtml(code)}</small></button>`;
      }).join("")}</div></section>`;
    }).join("")}</div>`;
}

function renderCriteria() {
  return plan.fases.map((phase) => `
    <div class="phase-title"><span class="phase-number">${phase.numero}</span><span>Fase ${phase.numero} · ${escapeHtml(phase.nombre)}</span></div>
    ${phase.criterios.map((criterion, index) => `
      <label class="criteria-row"><input type="checkbox" data-phase-criteria="${phase.numero}" data-criterion-index="${index}" ${state.settings.criteria[String(phase.numero)]?.[index] ? "checked" : ""}><span>${escapeHtml(criterion)}</span></label>`).join("")}`).join("");
}

function renderVideoEditor() {
  const entries = Object.entries(plan.ejercicios);
  return entries.map(([code, exercise]) => {
    const video = getVideoForApp(code);
    return `<div class="video-editor-row" data-video-row="${escapeHtml(code)}"><span class="video-code">${escapeHtml(code)}</span><div class="video-editor-main"><strong>${escapeHtml(exercise.nombre ?? code)}</strong><input class="video-input" id="video-${escapeHtml(code)}" inputmode="url" placeholder="Pega un enlace de YouTube" value="${state.settings.videoOverrides[code]?.url ? escapeHtml(state.settings.videoOverrides[code].url) : ""}" aria-label="Enlace de YouTube para ${escapeHtml(exercise.nombre ?? code)}"><div class="button-row"><span class="small-label">Actual: ${escapeHtml(video?.id ?? "sin video")}</span><button class="button button-small button-light" type="button" data-action="save-video" data-code="${escapeHtml(code)}">Guardar</button>${state.settings.videoOverrides[code] ? `<button class="button button-small button-ghost" type="button" data-action="reset-video" data-code="${escapeHtml(code)}">Restaurar</button>` : ""}</div></div></div>`;
  }).join("");
}

function renderProgress() {
  const phase = currentPhase();
  const records = Object.values(state.history);
  const done = records.filter((record) => record.status === "done").length;
  const partial = records.filter((record) => record.status === "partial").length;
  const currentDay = getPlanDay(todayKey(), state.settings.startDate, plan.config.totalDias);
  const dayCount = Math.max(0, Math.min(plan.config.totalDias, currentDay.day));
  screen.innerHTML = `
    <div class="page-heading"><div><div class="eyebrow"><span class="eyebrow-dot"></span> Tu ritmo, tu progreso</div><h1>Progreso y ajustes</h1><p>Todo se guarda en este teléfono. No necesitas crear una cuenta.</p></div></div>
    <section class="progress-overview">
      <div class="progress-hero"><span class="small-label" style="color:var(--lime)">FASE ACTUAL · SEMANA ${currentDay.week || 0} DE 12</span><h2>${escapeHtml(phase.nombre)}</h2><p>Empieza el ${escapeHtml(formatDateLong(state.settings.startDate))} · Día ${Math.max(0, dayCount)} de ${plan.config.totalDias}</p><span class="phase-pill">Fase ${phase.numero} · ${escapeHtml(phase.nombre)}</span></div>
      <div class="progress-stat"><strong>${done + partial}</strong><span>sesiones registradas<br>${done} completas · ${partial} parciales</span></div>
    </section>
    <div class="settings-grid">
      <section class="settings-panel"><h2>Criterios de avance</h2><p>Marca lo que ya lograste. Al llegar a la semana sugerida, la app te preguntará si quieres pasar de fase.</p><div class="phase-criteria">${renderCriteria()}</div></section>
      <section class="settings-panel"><h2>Plan y recordatorios</h2><p>Puedes ajustar tu fase y la fecha de inicio. El calendario semanal no se desplaza por días de descanso.</p>
        <div class="settings-field"><label for="phase-select">Fase actual</label><select id="phase-select">${plan.fases.map((item) => `<option value="${item.numero}" ${item.numero === phase.numero ? "selected" : ""}>Fase ${item.numero} · ${escapeHtml(item.nombre)}</option>`).join("")}</select></div>
        <div class="settings-field"><label for="start-date">Fecha de inicio</label><input id="start-date" type="date" value="${escapeHtml(state.settings.startDate)}"></div>
        <div class="button-row"><button class="button button-primary" type="button" data-action="save-plan-settings">Guardar cambios</button></div>
        <div style="height:12px"></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Sonido</strong><small>Pitidos de cuenta regresiva</small></div><label class="toggle"><input type="checkbox" data-setting="sound" ${state.settings.sound ? "checked" : ""} aria-label="Activar sonido"><span class="toggle-track"></span></label></div>
        <div class="toggle-row"><div class="toggle-copy"><strong>Vibración</strong><small>Disponible en dispositivos compatibles</small></div><label class="toggle"><input type="checkbox" data-setting="vibration" ${state.settings.vibration ? "checked" : ""} aria-label="Activar vibración"><span class="toggle-track"></span></label></div>
      </section>
      <section class="settings-panel"><h2>Respaldo de tus datos</h2><p>Exporta historial, notas, ajustes y sesión en curso. El archivo no se envía a ningún servidor.</p><div class="backup-actions"><button class="button button-light button-small" type="button" data-action="export-backup">Exportar JSON</button><button class="button button-light button-small" type="button" data-action="choose-import">Importar JSON</button><input class="hidden-file" id="backup-file" type="file" accept="application/json,.json"></div></section>
      <section class="settings-panel"><h2>Instalar en el teléfono</h2><p>Desde el menú del navegador, elige «Añadir a pantalla de inicio». La app y el plan quedan disponibles sin conexión; los videos de YouTube requieren internet.</p><div class="small-label">DATOS LOCALES · SIN CUENTA · SIN PAGOS</div></section>
    </div>
    <section class="settings-panel" style="margin-top:16px"><details><summary style="cursor:pointer;font-size:17px;font-weight:850;letter-spacing:-.035em">Cambiar enlaces de videos · ${entriesCountLabel()}</summary><p>Pega un enlace de YouTube o su identificador. Se conservará el segundo de inicio configurado para ese ejercicio.</p><label class="settings-field"><span class="field-label">Buscar ejercicio</span><input id="video-search" type="search" placeholder="Código o nombre del ejercicio"></label><div id="video-editor" class="video-editor">${renderVideoEditor()}</div></details></section>`;
}

function entriesCountLabel() { return `${Object.keys(plan.ejercicios).length} ejercicios`; }

function renderSummaryScreen() { renderSummary(); }

function render() {
  if (!plan || !state) return;
  const knownViews = ["today", "session", "summary", "calendar", "progress"];
  if (!knownViews.includes(view)) view = "today";
  if (view === "today") renderToday();
  else if (view === "session") renderSession();
  else if (view === "summary") renderSummaryScreen();
  else if (view === "calendar") renderCalendar();
  else renderProgress();

  document.querySelectorAll(".nav-item").forEach((button) => {
    const selected = button.dataset.view === (view === "session" || view === "summary" ? "today" : view);
    button.classList.toggle("is-active", selected);
    if (selected) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
  const active = state.activeSession;
  resumeStrip.hidden = !active || view === "session" || view === "summary";
  if (active && view !== "session" && view !== "summary") {
    const step = active.steps?.[active.stepIndex];
    resumeCopy.textContent = active.status === "summary" ? "Tu resumen está listo para guardar" : `Sesión en curso${step ? ` · ${step.title}` : ""}`;
  }
  if (view !== "session") destroyPlayer();
  if (view === "today" || view === "progress") maybeAskPhase();
}

function maybeAskPhase() {
  if (modalHost.childElementCount > 0) return;
  const dateKey = todayKey();
  const dayInfo = getPlanDay(dateKey, state.settings.startDate, plan.config.totalDias);
  const nextPhase = getPhase(plan, state.settings.phase + 1);
  if (dayInfo.status !== "active" || !nextPhase || dayInfo.week < nextPhase.semanaSugerida) return;
  if (getScheduleForDate(plan, dateKey).weekday !== "lunes") return;
  if (state.settings.phasePromptDismissedDate === dateKey) return;
  const current = currentPhase();
  activePrompt = { type: "phase", phase: nextPhase, current };
  modalHost.innerHTML = `
    <section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="phase-modal-title">
      <span class="modal-mark" aria-hidden="true">${nextPhase.numero}</span>
      <h2 id="phase-modal-title">¿Lista para la fase ${nextPhase.numero}?</h2>
      <p>Comienza la semana ${nextPhase.semanaSugerida}. ¿Ya cumples los criterios de la fase ${current.numero} · ${escapeHtml(current.nombre)}?</p>
      <div class="modal-criteria">${current.criterios.map((criterion) => `<span>${escapeHtml(criterion)}</span>`).join("")}</div>
      <div class="button-row"><button class="button button-light" type="button" data-action="phase-no">Aún no</button><button class="button button-primary" type="button" data-action="phase-yes">Sí, avanzar</button></div>
    </section>`;
  modalHost.querySelector("button")?.focus();
}

function closeModal() {
  modalHost.innerHTML = "";
  activePrompt = null;
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("is-visible");
  window.clearTimeout(toastHandle);
  toastHandle = window.setTimeout(() => toast.classList.remove("is-visible"), 3400);
}

function showRecoveryPrompt() {
  const session = state.activeSession;
  if (!session) return;
  if (session.status === "summary") {
    activePrompt = { type: "recovery" };
    modalHost.innerHTML = `<section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="recovery-title"><span class="modal-mark" aria-hidden="true">✓</span><h2 id="recovery-title">Tu sesión está lista</h2><p>Completa el resumen y guarda los pasos hechos, los saltados y tu nota.</p><div class="button-row"><button class="button button-light" type="button" data-action="later">Más tarde</button><button class="button button-primary" type="button" data-action="resume">Ver resumen</button></div></section>`;
    return;
  }
  activePrompt = { type: "recovery" };
  const step = session.steps?.[session.stepIndex];
  const stepTitle = step ? `${step.title}${step.sideLabel ? ` · ${step.sideLabel}` : ""}` : "tu sesión";
  modalHost.innerHTML = `<section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="recovery-title"><span class="modal-mark" aria-hidden="true">↗</span><h2 id="recovery-title">Tienes una sesión en curso</h2><p>Tu progreso quedó guardado en <strong>${escapeHtml(stepTitle)}</strong>. ${session.autoPaused ? "La pausamos para cuidar tu avance." : "Puedes seguir justo donde ibas."}</p><div class="button-row"><button class="button button-light" type="button" data-action="later">Seguir después</button><button class="button button-primary" type="button" data-action="resume">Continuar donde ibas</button></div></section>`;
}

function handlePhaseAnswer(advance) {
  if (!activePrompt || activePrompt.type !== "phase") return;
  const { phase, current } = activePrompt;
  if (advance) {
    state.settings.phase = phase.numero;
    state.settings.criteria[String(current.numero)] = current.criterios.map(() => true);
    showToast(`¡Fase ${phase.numero}: ${phase.nombre}!`);
  }
  state.settings.phasePromptDismissedDate = todayKey();
  persist(true);
  closeModal();
  render();
}

function openDaySummary(dateKey) {
  const entry = state.history[dateKey];
  const schedule = getScheduleForDate(plan, dateKey);
  const phase = entry?.phase ? getPhase(plan, entry.phase) : currentPhase();
  const title = entry?.title ?? scheduleLabel(schedule);
  const note = entry?.note ? `<div class="step-alt" style="margin-top:14px"><strong>Tu nota</strong><br>${escapeHtml(entry.note).replace(/\n/g, "<br>")}</div>` : "";
  const body = entry
    ? `<div class="summary-metrics"><div class="metric-card"><strong>${escapeHtml(formatDuration(entry.totalSeconds))}</strong><span>tiempo total</span></div><div class="metric-card"><strong>${entry.completedCount ?? 0}</strong><span>pasos completados</span></div><div class="metric-card"><strong>${entry.roundsCompleted ?? 0}</strong><span>rondas completas</span></div></div><p>${entry.status === "done" ? "Sesión completa" : "Sesión parcial"}${entry.skippedCount ? ` · ${entry.skippedCount} pasos saltados` : ""} · Fase ${entry.phase ?? phase?.numero ?? 1}</p>${note}`
    : `<p>${schedule.type === "rest" ? "Día de descanso." : "No hay una sesión guardada para este día."}${daysBetween(todayKey(), dateKey) > 0 ? " Aún puedes completar la sesión que corresponde a esta fecha." : ""}</p>`;
  activePrompt = { type: "day" };
  modalHost.innerHTML = `<section class="modal-card" role="dialog" aria-modal="true" aria-labelledby="day-modal-title"><span class="small-label">${escapeHtml(formatDateLong(dateKey))}</span><h2 id="day-modal-title">${escapeHtml(title)}</h2>${body}<div class="button-row" style="margin-top:18px"><button class="button button-primary" type="button" data-action="close-modal">Cerrar</button></div></section>`;
}

function createRecord(session, note) {
  const completed = session.completedStepIds.length;
  const skipped = session.skippedStepIds.length;
  const complete = session.completedNormally && skipped === 0 && completed === session.steps.length;
  return {
    date: session.sessionDate,
    sessionCode: session.code,
    title: session.title,
    place: session.place,
    emphasis: session.emphasis ?? null,
    phase: session.trainingPhase,
    startedAt: new Date(session.startedAt).toISOString(),
    endedAt: new Date(session.endedAt ?? Date.now()).toISOString(),
    totalSeconds: Math.max(0, Number(session.summaryDurationSeconds) || 0),
    targetSeconds: session.targetSeconds,
    targetReachedAt: session.goalReachedAt,
    stepsDone: [...session.completedStepIds],
    stepsSkipped: [...session.skippedStepIds],
    blockItems: session.steps.filter((step) => step.kind === "block").flatMap((step) => step.items.map((item) => ({
      blockId: step.id,
      code: item.code,
      title: item.title,
      completed: Boolean(item.checked)
    }))),
    completedCount: completed,
    skippedCount: skipped,
    roundsCompleted: getRoundCount(session.steps, session.completedStepIds),
    note: String(note ?? "").trim(),
    status: complete ? "done" : "partial"
  };
}

function saveSummary() {
  const session = state.activeSession;
  if (!session || session.status !== "summary") return;
  const note = document.querySelector("#session-note")?.value ?? "";
  const record = createRecord(session, note);
  state.history[session.sessionDate] = record;
  state.activeSession = null;
  view = "today";
  persist(true);
  render();
  showToast(record.status === "done" ? "Sesión guardada. ¡Buen trabajo!" : "Resumen parcial guardado.");
}

function exportBackup() {
  const data = { app: "ritmo-patinaje", version: 1, exportedAt: new Date().toISOString(), settings: state.settings, history: state.history, activeSession: state.activeSession };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `ritmo-respaldo-${todayKey()}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  showToast("Respaldo descargado en tu dispositivo.");
}

async function importBackup(file) {
  if (!file) return;
  try {
    const content = JSON.parse(await file.text());
    const backup = content?.settings && content?.history ? content : content?.data;
    if (!isPlainObject(backup) || !isPlainObject(backup.settings) || !isPlainObject(backup.history)) throw new Error("El respaldo no tiene el formato esperado.");
    const defaults = defaultState();
    const settings = { ...defaults.settings, ...backup.settings };
    settings.startDate = parseDateKey(settings.startDate) ? settings.startDate : defaults.settings.startDate;
    settings.phase = Math.min(plan.fases.length, Math.max(1, Number(settings.phase) || 1));
    settings.videoOverrides = isPlainObject(settings.videoOverrides) ? settings.videoOverrides : {};
    settings.criteria = { ...defaults.settings.criteria, ...(isPlainObject(settings.criteria) ? settings.criteria : {}) };
    for (const phase of plan.fases) {
      const key = String(phase.numero);
      settings.criteria[key] = phase.criterios.map((_, index) => Boolean(settings.criteria[key]?.[index]));
    }
    state.settings = settings;
    state.history = isPlainObject(backup.history) ? backup.history : {};
    state.activeSession = isPlainObject(backup.activeSession) ? backup.activeSession : null;
    persist(true);
    view = "today";
    render();
    showToast("Respaldo importado correctamente.");
  } catch (error) {
    showToast(error instanceof Error ? error.message : "No se pudo leer ese respaldo JSON.");
  }
}

function savePlanSettings() {
  const newPhase = Number(document.querySelector("#phase-select")?.value ?? state.settings.phase);
  const newStart = document.querySelector("#start-date")?.value ?? state.settings.startDate;
  if (!parseDateKey(newStart)) {
    showToast("Elige una fecha válida para empezar.");
    return;
  }
  const dateChanged = newStart !== state.settings.startDate;
  if (dateChanged && state.activeSession && !window.confirm("Cambiar la fecha reiniciará la sesión en curso y la fase volverá a 1. ¿Continuar?")) return;
  if (dateChanged) {
    state.settings.startDate = newStart;
    state.settings.phase = 1;
    state.settings.criteria = Object.fromEntries(plan.fases.map((phase) => [String(phase.numero), phase.criterios.map(() => false)]));
    state.settings.phasePromptDismissedDate = "";
    state.activeSession = null;
    releaseWakeLock();
  } else {
    state.settings.phase = Math.min(plan.fases.length, Math.max(1, newPhase));
    state.settings.phasePromptDismissedDate = "";
  }
  persist(true);
  render();
  showToast(dateChanged ? "Nuevo ciclo listo desde la fecha elegida." : "Ajustes guardados.");
}

function saveVideo(code) {
  const input = document.querySelector(`#video-${CSS.escape(code)}`);
  const raw = input?.value.trim();
  if (!raw) {
    showToast("Pega un enlace o identificador de YouTube.");
    return;
  }
  const id = extractYoutubeId(raw);
  if (!id) {
    showToast("Ese enlace no parece ser un video de YouTube válido.");
    input?.focus();
    return;
  }
  const original = plan.ejercicios[code]?.video;
  state.settings.videoOverrides[code] = { id, inicio: Number(original?.inicio ?? 0), url: raw };
  persist(true);
  render();
  showToast(`Video de ${code} actualizado.`);
}

function filterVideos(query) {
  const term = String(query ?? "").trim().toLocaleLowerCase("es-CO");
  document.querySelectorAll("[data-video-row]").forEach((row) => {
    const code = row.dataset.videoRow.toLocaleLowerCase("es-CO");
    const name = row.querySelector("strong")?.textContent.toLocaleLowerCase("es-CO") ?? "";
    row.hidden = Boolean(term && !code.includes(term) && !name.includes(term));
  });
}

function discardActiveSession() {
  if (!state.activeSession) return;
  if (!window.confirm("¿Descartar la sesión en curso? Su progreso sin guardar se perderá.")) return;
  state.activeSession = null;
  releaseWakeLock();
  closeModal();
  view = "today";
  persist(true);
  render();
}

function handleAction(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  if (button.tagName === "A") event.preventDefault();
  const action = button.dataset.action;
  if (action === "navigate") {
    view = button.dataset.view;
    closeModal();
    render();
  } else if (action === "start-session") startSession();
  else if (action === "resume") resumeSession();
  else if (action === "toggle-pause") togglePause();
  else if (action === "step-done") finishCurrentStep("done");
  else if (action === "step-skip") finishCurrentStep("skipped");
  else if (action === "step-previous") previousStep();
  else if (action === "end-session") {
    if (window.confirm("¿Terminar ahora y abrir el resumen de lo que llevas?")) finishSession(false);
  } else if (action === "save-summary") saveSummary();
  else if (action === "discard-summary") { view = "today"; render(); }
  else if (action === "export-backup") exportBackup();
  else if (action === "choose-import") document.querySelector("#backup-file")?.click();
  else if (action === "save-plan-settings") savePlanSettings();
  else if (action === "save-video") saveVideo(button.dataset.code);
  else if (action === "reset-video") {
    delete state.settings.videoOverrides[button.dataset.code];
    persist(true);
    render();
    showToast("Se restauró el enlace original.");
  } else if (action === "phase-yes") handlePhaseAnswer(true);
  else if (action === "phase-no") handlePhaseAnswer(false);
  else if (action === "later") closeModal();
  else if (action === "close-modal") closeModal();
  else if (action === "open-day") openDaySummary(button.dataset.date);
  else if (action === "select-block-video") {
    const session = state.activeSession;
    if (!session || session.pausedAt != null) return;
    session.selectedItemIndex = Number(button.dataset.itemIndex);
    persist(true);
    renderSession();
  } else if (action === "discard-session") discardActiveSession();
}

screen.addEventListener("click", handleAction);
modalHost.addEventListener("click", handleAction);
resumeStrip.addEventListener("click", handleAction);
document.querySelector(".topbar").addEventListener("click", handleAction);
document.querySelector(".bottom-nav").addEventListener("click", handleAction);

document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.matches("[data-action='toggle-block-item']")) {
    const session = state.activeSession;
    const step = getCurrentStep();
    const item = step?.items?.[Number(target.dataset.itemIndex)];
    if (!item) return;
    item.checked = target.checked;
    target.closest(".block-check")?.classList.toggle("is-checked", target.checked);
    persist(true);
  } else if (target.matches("[data-phase-criteria]")) {
    const phase = target.dataset.phaseCriteria;
    const index = Number(target.dataset.criterionIndex);
    state.settings.criteria[phase][index] = target.checked;
    persist(true);
  } else if (target.matches("[data-setting]")) {
    state.settings[target.dataset.setting] = target.checked;
    persist(true);
    if (target.dataset.setting === "sound" && target.checked) unlockAudio();
    showToast(`${target.dataset.setting === "sound" ? "Sonido" : "Vibración"} ${target.checked ? "activado" : "desactivado"}.`);
  } else if (target.id === "backup-file") {
    importBackup(target.files?.[0]);
    target.value = "";
  } else if (target.id === "video-search") filterVideos(target.value);
});

document.addEventListener("input", (event) => {
  if (event.target.id === "video-search") filterVideos(event.target.value);
});

window.addEventListener("online", () => {
  if (view === "session") renderSession();
});
window.addEventListener("offline", () => {
  if (view === "session") renderSession();
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    tick();
    if (state?.activeSession?.status === "running" && state.activeSession.pausedAt == null) requestWakeLock();
    const freshDate = todayKey();
    if (freshDate !== state?.lastRenderedDate) {
      state.lastRenderedDate = freshDate;
      if (view === "today" || view === "calendar") render();
    }
  }
});

window.addEventListener("pagehide", () => {
  const session = state?.activeSession;
  if (session?.status === "running" && session.pausedAt == null) {
    session.pausedAt = Date.now();
    session.autoPaused = true;
  }
  persist(true);
  releaseWakeLock();
});

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  window.deferredInstallPrompt = event;
});

async function init() {
  try {
    const response = await fetch("./plan.json", { cache: "no-cache" });
    if (!response.ok) throw new Error("No se pudo cargar el plan.");
    plan = await response.json();
  } catch {
    screen.innerHTML = `<section class="rest-card"><h1>No se pudo cargar el plan</h1><p>Conéctate a internet una vez para abrir esta app y guardar sus archivos para usarla sin conexión.</p></section>`;
    return;
  }
  state = loadState();
  state.lastRenderedDate = todayKey();
  render();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {});
  if (state.activeSession) showRecoveryPrompt();
  clockHandle = window.setInterval(tick, 250);
}

init();
