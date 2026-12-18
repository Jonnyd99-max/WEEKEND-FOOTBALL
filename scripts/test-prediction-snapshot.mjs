// Run with: node scripts/test-prediction-snapshot.mjs
// Verifies that (1) a frozen batch scores identically even if predict()
// changes, (2) a legacy batch without a snapshot still scores via
// reconstruction, and (3) the committed data files still parse.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createSnapshot } from "./prediction-snapshot.mjs";

const run = promisify(execFile);
const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoDir = dirname(scriptsDir);

const fixture = (id, utcDate, actualOutcome) => ({
  id,
  competition: { code: "PL", name: "Premier League" },
  utcDate,
  home: { name: `Home ${id}` },
  away: { name: `Away ${id}` },
  odds: null,
  actual: actualOutcome ? {
    outcome: actualOutcome,
    homeGoals: actualOutcome === "home" ? 2 : actualOutcome === "draw" ? 1 : 0,
    awayGoals: actualOutcome === "away" ? 2 : actualOutcome === "draw" ? 1 : 0,
  } : null,
});

const prediction = (label, confidence, probabilities) => ({
  label,
  confidence,
  expectedScore: "2–0",
  probabilities,
  outcomeMargin: 20,
  drawRisk: false,
  goalMarkets: { over25: 60, btts: 40 },
  reason: "test",
  modelVersion: 2,
});

// Saturday 2026-12-19: one early kick-off (12:30 London) and two afternoon.
const frozenFixtures = [
  fixture(1, "2026-12-19T12:30:00Z", "home"),
  fixture(2, "2026-12-19T15:00:00Z", "home"),
  fixture(3, "2026-12-19T17:30:00Z", "away"),
].map(entry => ({ ...entry, predictionBatch: "2026-12-16T09:00:00.000Z" }));
const frozenPredictions = {
  1: prediction("Home 1 win", 90, { home: 90, draw: 6, away: 4 }),
  2: prediction("Home 2 win", 80, { home: 80, draw: 12, away: 8 }),
  3: prediction("Away 3 win", 70, { home: 15, draw: 15, away: 70 }),
};
const snapshot = createSnapshot({
  predictionBatch: "2026-12-16T09:00:00.000Z",
  frozenAt: "2026-12-16T09:00:00.000Z",
  fixtures: frozenFixtures,
  predict: entry => frozenPredictions[entry.id],
});
assert.deepEqual(snapshot.selections.top10, [1, 2, 3], "Top 10 keeps published confidence order");
assert.deepEqual(snapshot.selections.filteredTop10, [2], "Filtered Top 10 drops the early kick-off and the away pick");
assert.deepEqual(snapshot.predictions[1], frozenPredictions[1], "per-fixture prediction is stored verbatim");

const legacyFixtures = [
  fixture(4, "2026-12-12T15:00:00Z", "home"),
  fixture(5, "2026-12-12T17:30:00Z", "home"),
].map(entry => ({ ...entry, predictionBatch: "2026-12-09T09:00:00.000Z" }));

const history = { updatedAt: "2026-12-20T00:00:00.000Z", snapshots: [snapshot], fixtures: [...frozenFixtures, ...legacyFixtures] };

// A stub app.js whose predict() disagrees with the frozen snapshot; the
// variant flips its answers entirely, simulating a model change.
const stubApp = awayFirst => `
function predict(fixture) {
  const away = ${awayFirst};
  return {
    label: away ? fixture.away.name + " win" : fixture.home.name + " win",
    confidence: 55,
    expectedScore: "1-1",
    probabilities: away ? { home: 20, draw: 25, away: 55 } : { home: 55, draw: 25, away: 20 },
    outcomeMargin: 30,
    drawRisk: false,
    goalMarkets: { over25: 50, btts: 50 },
    reason: "stub",
    modelVersion: 2,
  };
}
document.querySelectorAll("[data-filter]");
`;

async function buildPerformance(awayFirst) {
  const dir = await mkdtemp(join(tmpdir(), "weekend-football-test-"));
  await writeFile(join(dir, "history.json"), JSON.stringify(history));
  await writeFile(join(dir, "app.js"), stubApp(awayFirst));
  await run(process.execPath, [join(scriptsDir, "build-analysis.mjs")], { cwd: dir });
  return JSON.parse(await readFile(join(dir, "performance.json"), "utf8"));
}

const before = await buildPerformance(false);
const afterModelChange = await buildPerformance(true);
const frozenWeek = output => output.weeks.find(week => week.predictionBatch === "2026-12-16T09:00:00.000Z");
const legacyWeek = output => output.weeks.find(week => week.predictionBatch === "2026-12-09T09:00:00.000Z");

assert.equal(frozenWeek(before).predictionSource, "frozen");
assert.equal(frozenWeek(before).snapshotFrozenAt, "2026-12-16T09:00:00.000Z");
assert.deepEqual(frozenWeek(before).picks.map(pick => pick.fixtureId), [1, 2, 3]);
assert.equal(frozenWeek(before).top10Correct, 3, "frozen picks score against the snapshot, not the stub model");
assert.deepEqual(frozenWeek(afterModelChange), frozenWeek(before), "changing predict() does not move a frozen week");

assert.equal(legacyWeek(before).predictionSource, "reconstructed");
assert.equal(legacyWeek(before).top10Correct, 2, "legacy batch still scores via reconstruction");
assert.equal(legacyWeek(afterModelChange).top10Correct, 0, "reconstructed figures move with the model, hence the label");
assert.equal(before.overall.frozenWeeks, 1);
assert.equal(before.overall.reconstructedWeeks, 1);

for (const name of ["data.json", "history.json", "performance.json"]) {
  JSON.parse(await readFile(join(repoDir, name), "utf8"));
}

console.log("prediction snapshot tests passed: frozen week stable under model change, legacy week reconstructed, data files parse.");
