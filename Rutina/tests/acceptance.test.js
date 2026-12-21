import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildHomeSteps, buildSkateSteps, getPlanDay, getScheduleForDate, getVideo } from "../core.js";

const plan = JSON.parse(await readFile(new URL("../plan.json", import.meta.url), "utf8"));

test("aceptación: primer día, clase de giros, domingo de descanso y fin del plan", () => {
  const first = getPlanDay("2026-12-21", plan.config.fechaInicio, 84);
  assert.equal(first.day, 1);
  assert.equal(first.week, 1);
  assert.equal(getScheduleForDate(plan, "2026-12-21").code, "A");
  assert.equal(getScheduleForDate(plan, "2026-12-22").emphasis, "giros");
  assert.equal(getScheduleForDate(plan, "2026-12-27").type, "rest");
  assert.equal(getPlanDay("2027-03-15", plan.config.fechaInicio, 84).status, "finished");
});

test("aceptación: P11 comienza en 224 s y la plancha lateral divide ambos lados", () => {
  const steps = buildHomeSteps(plan, "A");
  const firstLeftSideStep = steps.findIndex((step) => step.code === "A02");
  assert.equal(steps[firstLeftSideStep].sideLabel, "Lado derecho");
  assert.equal(steps[firstLeftSideStep + 1].title, "Cambio de lado");
  assert.equal(steps[firstLeftSideStep + 1].seconds, 5);
  assert.equal(steps[firstLeftSideStep + 2].sideLabel, "Lado izquierdo");
  assert.equal(getVideo(plan, "P11").inicio, 224);
});

test("aceptación: calendario semanal de patín cambia el énfasis según el día", () => {
  const thursday = getScheduleForDate(plan, "2026-12-24");
  const saturday = getScheduleForDate(plan, "2026-12-26");
  assert.equal(thursday.emphasis, "saltos");
  assert.equal(saturday.emphasis, "programa");
  assert.equal(buildSkateSteps(plan, thursday.emphasis, 1)[3].items[0].title, "Saltos en dos pies avanzando");
});
