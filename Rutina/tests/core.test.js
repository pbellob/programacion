import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  addDays,
  buildHomeSteps,
  buildSkateSteps,
  daysBetween,
  extractYoutubeId,
  formatDuration,
  getPlanDay,
  getRoundCount,
  getScheduleForDate,
  getVideo
} from "../core.js";

const plan = JSON.parse(await readFile(new URL("../plan.json", import.meta.url), "utf8"));

test("el calendario del plan cubre los 84 días y calcula la semana", () => {
  assert.deepEqual(getPlanDay("2026-12-21", plan.config.fechaInicio, plan.config.totalDias), { status: "active", day: 1, week: 1 });
  assert.deepEqual(getPlanDay("2027-01-11", plan.config.fechaInicio, plan.config.totalDias), { status: "active", day: 22, week: 4 });
  assert.deepEqual(getPlanDay("2027-03-14", plan.config.fechaInicio, plan.config.totalDias), { status: "active", day: 84, week: 12 });
  assert.equal(getPlanDay("2026-12-20", plan.config.fechaInicio, plan.config.totalDias).status, "upcoming");
  assert.equal(getPlanDay("2027-03-15", plan.config.fechaInicio, plan.config.totalDias).status, "finished");
});

test("la semana tipo coincide con los días de inicio y descanso", () => {
  assert.deepEqual(getScheduleForDate(plan, "2026-12-21"), { type: "home", code: "A", weekday: "lunes" });
  assert.deepEqual(getScheduleForDate(plan, "2026-12-22"), { type: "skate", emphasis: "giros", weekday: "martes" });
  assert.deepEqual(getScheduleForDate(plan, "2026-12-27"), { type: "rest", weekday: "domingo" });
});

test("la sesión A separa plancha lateral por lado e intercala 5 segundos", () => {
  const steps = buildHomeSteps(plan, "A");
  const lateral = steps.filter((step) => step.code === "A02");
  assert.equal(lateral.length, 6);
  assert.deepEqual(lateral.slice(0, 2).map((step) => [step.sideLabel, step.seconds]), [["Lado derecho", 30], ["Lado izquierdo", 30]]);
  const sideChange = steps.find((step) => step.kind === "rest" && step.title === "Cambio de lado");
  assert.equal(sideChange.seconds, 5);
  assert.equal(sideChange.nextCode, "W01");
  const exerciseRest = steps.find((step) => step.title === "Descanso" && step.partName === "Circuito");
  assert.equal(exerciseRest.nextCode, "A02");
  const roundRest = steps.find((step) => step.title === "Descanso entre rondas");
  assert.equal(roundRest.nextCode, "A01");
});

test("dead bug es de repeticiones y el circuito descansa entre rondas, no después de la última", () => {
  const steps = buildHomeSteps(plan, "A");
  const deadBug = steps.find((step) => step.code === "A03");
  assert.equal(deadBug.metricType, "reps");
  assert.equal(deadBug.reps, 10);
  const circuitRest = steps.filter((step) => step.title === "Descanso entre rondas");
  assert.equal(circuitRest.length, 2);
  assert.ok(circuitRest.every((step) => step.seconds === 90));
  assert.equal(steps.at(-1).title, "Pantorrilla en la pared");
  assert.equal(getRoundCount(steps, steps.filter((step) => step.kind === "exercise").map((step) => step.id)), 5);
});

test("las clases toman listas por fase y énfasis y seis bloques", () => {
  const phaseOneTurns = buildSkateSteps(plan, "giros", 1);
  const phaseTwoJumps = buildSkateSteps(plan, "saltos", 2);
  assert.equal(phaseOneTurns.length, 6);
  assert.equal(phaseOneTurns[3].items[0].title, "Giro en dos pies en el sitio");
  assert.equal(phaseTwoJumps[3].items[0].title, "Vuelta de vals en el sitio");
  assert.equal(phaseTwoJumps[3].minutes, 35);
});

test("el video P11 inicia en el segundo 224 y se puede reemplazar", () => {
  assert.deepEqual(getVideo(plan, "P11"), { id: "NpKjyiZxrZw", inicio: 224 });
  assert.deepEqual(getVideo(plan, "P11", { P11: { id: "abcdefghijk" } }), { id: "abcdefghijk", inicio: 224 });
});

test("el importador reconoce enlaces de YouTube comunes y rechaza otros hosts", () => {
  assert.equal(extractYoutubeId("https://youtu.be/NpKjyiZxrZw?t=224"), "NpKjyiZxrZw");
  assert.equal(extractYoutubeId("https://www.youtube.com/watch?v=K8FvewNj77A"), "K8FvewNj77A");
  assert.equal(extractYoutubeId("https://www.youtube-nocookie.com/embed/c7MLviMbw6A"), "c7MLviMbw6A");
  assert.equal(extractYoutubeId("https://example.com/watch?v=NpKjyiZxrZw"), null);
});

test("las fechas se suman sin desfases y la duración se presenta correctamente", () => {
  assert.equal(addDays("2026-12-21", 84), "2027-03-15");
  assert.equal(daysBetween("2026-12-21", "2027-03-15"), 84);
  assert.equal(formatDuration(754), "12:34");
  assert.equal(formatDuration(3661), "01:01:01");
});
