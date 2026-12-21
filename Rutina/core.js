const WEEKDAY_NAMES = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
const SIDES = ["derecho", "izquierdo"];

export function dateKeyInZone(date = new Date(), timeZone = "America/Bogota") {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function parseDateKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key));
  if (!match) return null;
  const [, year, month, day] = match;
  const value = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (value.getUTCFullYear() !== Number(year) || value.getUTCMonth() !== Number(month) - 1 || value.getUTCDate() !== Number(day)) return null;
  return value;
}

export function addDays(dateKey, amount) {
  const date = parseDateKey(dateKey);
  if (!date) return "";
  date.setUTCDate(date.getUTCDate() + Number(amount));
  return date.toISOString().slice(0, 10);
}

export function daysBetween(startKey, endKey) {
  const start = parseDateKey(startKey);
  const end = parseDateKey(endKey);
  if (!start || !end) return NaN;
  return Math.round((end.getTime() - start.getTime()) / 86_400_000);
}

export function formatDateLong(dateKey, locale = "es-CO") {
  const date = parseDateKey(dateKey);
  if (!date) return String(dateKey ?? "");
  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC"
  }).format(date);
}

export function formatDateShort(dateKey, locale = "es-CO") {
  const date = parseDateKey(dateKey);
  if (!date) return String(dateKey ?? "");
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    timeZone: "UTC"
  }).format(date).replace(".", "");
}

export function getPlanDay(dateKey, startKey, totalDays) {
  const offset = daysBetween(startKey, dateKey);
  if (!Number.isFinite(offset)) return { status: "invalid", day: 0, week: 0 };
  const day = offset + 1;
  if (day < 1) return { status: "upcoming", day, week: 0 };
  if (day > totalDays) return { status: "finished", day, week: Math.ceil(day / 7) };
  return { status: "active", day, week: Math.ceil(day / 7) };
}

export function getWeekdayKey(dateKey) {
  const date = parseDateKey(dateKey);
  return date ? WEEKDAY_NAMES[date.getUTCDay()] : "";
}

export function getScheduleForDate(plan, dateKey) {
  const weekday = getWeekdayKey(dateKey);
  const scheduled = plan?.config?.semana?.[weekday];
  if (!scheduled || scheduled === "descanso") return { type: "rest", weekday };
  if (scheduled.startsWith("patin:")) {
    return { type: "skate", emphasis: scheduled.split(":")[1], weekday };
  }
  return { type: "home", code: scheduled, weekday };
}

export function getPhase(plan, number) {
  return plan?.fases?.find((phase) => phase.numero === Number(number)) ?? plan?.fases?.[0] ?? null;
}

function resolveParts(plan, code) {
  const session = plan.sesionesCasa[code];
  return session.partes.map((part) => {
    if (!part.usar) return part;
    const [sourceCode, sourcePartName] = part.usar.split(".");
    const source = plan.sesionesCasa[sourceCode]?.partes?.find((item) => item.nombre === sourcePartName);
    return source ? { ...source, nombre: part.nombre } : { ...part, ejercicios: [] };
  });
}

function makeExercise(plan, exercise, details) {
  const definition = plan.ejercicios[exercise.codigo] ?? {};
  return {
    ...details,
    kind: "exercise",
    metricType: exercise.tipo,
    code: exercise.codigo,
    title: definition.nombre ?? exercise.codigo,
    instruction: definition.instruccion ?? "Sigue la indicación del ejercicio.",
    alternative: definition.alternativa ?? "",
    seconds: exercise.segundos ?? 0,
    reps: exercise.reps ?? 0
  };
}

function makeRest(id, seconds, title, nextLabel, details = {}) {
  return {
    id,
    kind: "rest",
    metricType: "tiempo",
    title,
    instruction: "Respira y prepárate para el siguiente paso.",
    seconds,
    nextLabel: nextLabel ?? "Continuar",
    ...details
  };
}

export function buildHomeSteps(plan, code) {
  const session = plan.sesionesCasa[code];
  if (!session) return [];
  const steps = [];
  const parts = resolveParts(plan, code);

  parts.forEach((part, partIndex) => {
    const rounds = Math.max(1, Number(part.rondas ?? 1));
    const exercises = part.ejercicios ?? [];
    for (let round = 1; round <= rounds; round += 1) {
      exercises.forEach((exercise, exerciseIndex) => {
        const baseId = `${partIndex}-${round}-${exerciseIndex}`;
        const sides = exercise.porLado ? SIDES : [null];
        sides.forEach((side, sideIndex) => {
          const sideLabel = side ? `Lado ${side}` : "";
          const nextSide = sides[sideIndex + 1];
          steps.push(makeExercise(plan, exercise, {
            id: `${baseId}${side ? `-${side}` : ""}`,
            partName: part.nombre,
            partIndex,
            round,
            roundTotal: rounds,
            roundKey: `${partIndex}-${round}`,
            side,
            sideLabel
          }));
          if (nextSide) {
            steps.push(makeRest(
              `${baseId}-cambio-${sideIndex}`,
              plan.config.segundosCambioLado,
              "Cambio de lado",
              `Lado ${nextSide}`,
              { partName: part.nombre, partIndex, round, roundTotal: rounds, roundKey: `${partIndex}-${round}`, nextCode: exercise.codigo }
            ));
          }
        });

        if (exerciseIndex < exercises.length - 1 && Number(part.descansoEntreEjerciciosS ?? 0) > 0) {
          const nextExercise = exercises[exerciseIndex + 1];
          const nextName = plan.ejercicios[nextExercise.codigo]?.nombre ?? nextExercise.codigo;
          steps.push(makeRest(
            `${baseId}-descanso`,
            Number(part.descansoEntreEjerciciosS),
            "Descanso",
            nextName,
            { partName: part.nombre, partIndex, round, roundTotal: rounds, roundKey: `${partIndex}-${round}`, nextCode: nextExercise.codigo }
          ));
        }
      });
      if (round < rounds && Number(part.descansoEntreRondasS ?? 0) > 0) {
        steps.push(makeRest(
          `${partIndex}-${round}-descanso-ronda`,
          Number(part.descansoEntreRondasS),
          "Descanso entre rondas",
          `Ronda ${round + 1}`,
          { partName: part.nombre, partIndex, round, roundTotal: rounds, roundKey: `${partIndex}-${round}`, nextCode: exercises[0]?.codigo ?? null }
        ));
      }
    }
  });
  return steps;
}

function formatExerciseAmount(exercise) {
  const side = exercise.porLado ? " por lado" : "";
  if (exercise.tipo === "reps") return `${exercise.reps} repeticiones${side}`;
  const seconds = Number(exercise.segundos ?? 0);
  const amount = seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} s`;
  return `${amount}${side}`;
}

function enrichBlockItem(plan, item) {
  const exercise = item.codigo ? plan.ejercicios[item.codigo] : null;
  return {
    code: item.codigo ?? null,
    title: item.texto ?? exercise?.nombre ?? "Actividad",
    amount: item.cantidad ?? "",
    instruction: exercise?.instruccion ?? item.texto ?? "Sigue la lista del bloque.",
    hasVideo: Boolean(item.codigo && exercise?.video),
    checked: false
  };
}

function warmupItems(plan) {
  const warmup = plan.sesionesCasa.A.partes.find((part) => part.nombre === "Calentamiento");
  return (warmup?.ejercicios ?? []).map((exercise) => ({
    codigo: exercise.codigo,
    texto: plan.ejercicios[exercise.codigo]?.nombre ?? exercise.codigo,
    cantidad: formatExerciseAmount(exercise)
  }));
}

export function buildSkateSteps(plan, emphasis, phaseNumber) {
  const phase = plan.clasePatin.fases[String(phaseNumber)] ?? plan.clasePatin.fases["1"];
  return plan.clasePatin.bloques.map((block) => {
    let sourceItems = block.items ?? [];
    if (block.contenido === "A.Calentamiento") sourceItems = warmupItems(plan);
    if (block.contenido === "porFase") sourceItems = phase[`bloque${block.numero}`] ?? [];
    if (block.contenido === "porFaseYEnfasis") sourceItems = phase.bloque4?.[emphasis] ?? [];
    const minutes = Number(block.minutosPorFase?.[String(phaseNumber)] ?? block.minutos ?? 0);
    return {
      id: `bloque-${block.numero}`,
      kind: "block",
      metricType: "bloque",
      blockNumber: block.numero,
      title: block.nombre,
      minutes,
      seconds: minutes * 60,
      instruction: "Marca cada ejercicio a medida que lo completas.",
      items: sourceItems.map((item) => enrichBlockItem(plan, item))
    };
  });
}

export function getSessionDefinition(plan, schedule) {
  if (schedule.type === "home") {
    const session = plan.sesionesCasa[schedule.code];
    return {
      code: schedule.code,
      title: session?.nombre ?? "Sesión en casa",
      place: "Casa",
      targetMinutes: session?.duracionObjetivoMin ?? 0,
      steps: buildHomeSteps(plan, schedule.code)
    };
  }
  if (schedule.type === "skate") {
    return {
      code: `patin:${schedule.emphasis}`,
      title: `Clase de patín · énfasis en ${schedule.emphasis}`,
      place: "Pista",
      targetMinutes: plan.clasePatin.duracionObjetivoMin,
      emphasis: schedule.emphasis,
      steps: buildSkateSteps(plan, schedule.emphasis, 1)
    };
  }
  return null;
}

export function getVideo(plan, code, overrides = {}) {
  if (!code) return null;
  const original = plan.ejercicios[code]?.video;
  if (!original) return null;
  const override = overrides?.[code];
  const video = typeof override === "string" ? { id: override } : override;
  return {
    id: video?.id ?? original.id,
    inicio: Number.isFinite(Number(video?.inicio)) ? Number(video?.inicio) : Number(original.inicio ?? 0)
  };
}

export function extractYoutubeId(value) {
  const text = String(value ?? "").trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(text)) return text;
  let url;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  let candidate = "";
  if (host === "youtu.be") candidate = url.pathname.split("/").filter(Boolean)[0] ?? "";
  else if (["youtube.com", "m.youtube.com", "youtube-nocookie.com"].includes(host)) {
    candidate = url.searchParams.get("v") ?? "";
    if (!candidate) candidate = url.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/)?.[1] ?? "";
  }
  return /^[a-zA-Z0-9_-]{11}$/.test(candidate) ? candidate : null;
}

export function formatDuration(totalSeconds, { padHours = false } = {}) {
  const safeSeconds = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const hours = Math.floor(safeSeconds / 3600);
  const minutes = Math.floor((safeSeconds % 3600) / 60);
  const seconds = safeSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0 || padHours) return `${String(hours).padStart(2, "0")}:${mm}:${ss}`;
  return `${mm}:${ss}`;
}

export function getRoundCount(steps, completedIds) {
  const completed = new Set(completedIds ?? []);
  const rounds = new Map();
  for (const step of steps ?? []) {
    if (step.kind !== "exercise" || !step.roundKey) continue;
    if (!rounds.has(step.roundKey)) rounds.set(step.roundKey, []);
    rounds.get(step.roundKey).push(step.id);
  }
  return [...rounds.values()].filter((ids) => ids.length > 0 && ids.every((id) => completed.has(id))).length;
}

export function getWeekStartForDate(dateKey, startKey) {
  const day = daysBetween(startKey, dateKey);
  if (!Number.isFinite(day)) return "";
  return addDays(startKey, Math.floor(day / 7) * 7);
}
