// Run with: node scripts/test-prediction-snapshot.mjs
// Verifies that (1) a frozen batch scores identically even if predict()
// changes, (2) a legacy batch without a snapshot still scores via
// reconstruction, (3) the official-snapshot rule holds through a stubbed
// refresh + analysis when a later refresh adds/drops fixtures, (4) a first
// freeze at/after kick-off is labelled late and excluded from overall
// scoring, and (5) the committed data files still parse.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { applyRefresh, createSnapshot, officialSnapshotFor } from "./prediction-snapshot.mjs";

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
  modelRevision: "app.js-model:sha256:test",
  official: true,
  status: "official",
});
assert.equal(snapshot.weekendStarting, "2026-12-19");
assert.equal(snapshot.firstKickoff, "2026-12-19T12:30:00Z");
assert.equal(snapshot.modelRevision, "app.js-model:sha256:test");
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

async function buildPerformance(awayFirst, historyOverride = history) {
  const dir = await mkdtemp(join(tmpdir(), "weekend-football-test-"));
  await writeFile(join(dir, "history.json"), JSON.stringify(historyOverride));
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

// --- Official-snapshot rule through refresh + analysis (stubbed feed) ---
// Wednesday refresh publishes fixtures 10, 11, 12 and freezes the official
// snapshot. Friday refresh drops fixture 12, adds fixture 13, and would rank
// differently; scoring must keep the Wednesday list and score, flag fixture
// 13 as added after freeze, and never fall back to reconstruction.
const wedFixtures = [
  fixture(10, "2026-12-19T15:00:00Z", "home"),
  fixture(11, "2026-12-19T17:30:00Z", "home"),
  fixture(12, "2026-12-20T16:30:00Z", "away"),
];
const wedPredictions = {
  10: prediction("Home 10 win", 85, { home: 85, draw: 9, away: 6 }),
  11: prediction("Home 11 win", 75, { home: 75, draw: 15, away: 10 }),
  12: prediction("Away 12 win", 65, { home: 20, draw: 15, away: 65 }),
};
const wed = applyRefresh({
  snapshots: [],
  predictionBatch: "2026-12-16T09:00:00.000Z",
  frozenAt: "2026-12-16T09:00:00.000Z",
  fixtures: wedFixtures,
  predict: entry => wedPredictions[entry.id],
  modelRevision: "app.js-model:sha256:wed",
});
assert.equal(wed.snapshot.official, true, "first pre-kick-off freeze is official");
assert.equal(wed.officialSnapshot.predictionBatch, "2026-12-16T09:00:00.000Z");

const friFixtures = [
  fixture(10, "2026-12-19T15:00:00Z", "home"),
  fixture(11, "2026-12-19T17:30:00Z", "home"),
  fixture(13, "2026-12-20T16:30:00Z", "home"), // added; 12 dropped
];
const fri = applyRefresh({
  snapshots: wed.snapshots,
  predictionBatch: "2026-12-18T09:00:00.000Z",
  frozenAt: "2026-12-18T09:00:00.000Z",
  fixtures: friFixtures,
  predict: entry => prediction(`Home ${entry.id} win`, 99, { home: 99, draw: 1, away: 0 }),
  modelRevision: "app.js-model:sha256:fri",
});
assert.equal(fri.snapshot.official, false, "later refresh is not official");
assert.equal(fri.snapshot.status, "refresh");
assert.equal(fri.officialSnapshot.predictionBatch, "2026-12-16T09:00:00.000Z", "official snapshot does not switch");
assert.equal(officialSnapshotFor(fri.snapshots, "2026-12-19").predictionBatch, "2026-12-16T09:00:00.000Z");
const reapplied = applyRefresh({
  snapshots: fri.snapshots,
  predictionBatch: "2026-12-16T09:00:00.000Z",
  frozenAt: "2026-12-18T10:00:00.000Z",
  fixtures: friFixtures,
  predict: entry => prediction("changed", 1, { home: 1, draw: 1, away: 98 }),
});
assert.equal(reapplied.created, false, "re-applying a batch never rewrites the frozen record");
assert.deepEqual(reapplied.snapshots, fri.snapshots);

// History after both refreshes: union of fixtures with their batches.
const refreshHistory = {
  updatedAt: "2026-12-21T09:00:00.000Z",
  snapshots: fri.snapshots,
  fixtures: [
    ...wedFixtures.map(entry => ({ ...entry, predictionBatch: "2026-12-16T09:00:00.000Z" })),
    { ...friFixtures[2], predictionBatch: "2026-12-18T09:00:00.000Z" },
  ],
};
const refreshOutput = await buildPerformance(true, refreshHistory);
assert.equal(refreshOutput.weeks.length, 1, "one weekend, one scored week, however many batches");
const refreshWeek = refreshOutput.weeks[0];
assert.equal(refreshWeek.predictionSource, "frozen", "no silent reconstruction fallback");
assert.equal(refreshWeek.predictionBatch, "2026-12-16T09:00:00.000Z");
assert.deepEqual(refreshWeek.picks.map(pick => pick.fixtureId), [10, 11, 12], "official list preserved despite Friday add/drop");
assert.equal(refreshWeek.top10Correct, 3, "official score preserved");
assert.deepEqual(refreshWeek.snapshotCoverage.addedAfterFreeze, [13], "added fixture flagged, not scored");
assert.deepEqual(refreshWeek.snapshotCoverage.missingFromHistory, []);
assert.equal(refreshWeek.snapshotModelRevision, "app.js-model:sha256:wed");

// --- First freeze at/after kick-off: no official snapshot ---
const lateFixtures = [
  fixture(20, "2026-12-19T12:30:00Z", "home"),
  fixture(21, "2026-12-19T15:00:00Z", "home"),
];
const late = applyRefresh({
  snapshots: [],
  predictionBatch: "2026-12-19T13:00:00.000Z",
  frozenAt: "2026-12-19T13:00:00.000Z", // after the 12:30 first kick-off
  fixtures: lateFixtures,
  predict: entry => prediction(`Home ${entry.id} win`, 80, { home: 80, draw: 12, away: 8 }),
});
assert.equal(late.snapshot.official, false, "late first freeze is not official");
assert.equal(late.snapshot.status, "late");
assert.equal(late.officialSnapshot, null, "no official pre-kick-off snapshot exists");
const lateOutput = await buildPerformance(false, {
  updatedAt: "2026-12-21T09:00:00.000Z",
  snapshots: late.snapshots,
  fixtures: lateFixtures.map(entry => ({ ...entry, predictionBatch: "2026-12-19T13:00:00.000Z" })),
});
assert.equal(lateOutput.weeks[0].predictionSource, "late");
assert.equal(lateOutput.weeks[0].countsTowardOverall, false);
assert.equal(lateOutput.overall.lateWeeksExcluded, 1);
assert.equal(lateOutput.overall.top10Predictions, 0, "late week excluded from overall scoring");

console.log("prediction snapshot tests passed: frozen week stable under model change, legacy week reconstructed, official snapshot preserved through refresh add/drop, late freeze excluded, data files parse.");
