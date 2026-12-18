import { createHash } from "node:crypto";
import vm from "node:vm";

// Freezing a prediction snapshot means writing down, at the moment a weekend
// batch is published, exactly what the model predicted and which fixtures each
// portfolio selected. Scoring later reads that record back instead of
// re-running today's model over saved inputs, so historical accuracy can no
// longer move when the model changes.

const modelSourceOf = appSource => appSource.split('document.querySelectorAll("[data-filter]")')[0];

export function loadPredict(appSource) {
  const context = {};
  vm.runInNewContext(`${modelSourceOf(appSource)}\nthis.__predict = predict;`, context);
  return context.__predict;
}

// Deterministic identifier for the exact model code that produced a snapshot:
// a hash of the model portion of app.js (everything before the DOM code), so
// it is available at freeze time without depending on git state.
export function modelRevision(appSource) {
  return `app.js-model:sha256:${createHash("sha256").update(modelSourceOf(appSource)).digest("hex").slice(0, 12)}`;
}

// The UK weekend a fixture belongs to, as the Saturday date in Europe/London.
// This is the identity the official-snapshot rule keys on: one weekend, one
// official snapshot, however many refreshes publish batches for it.
export function weekendStarting(utcDate) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
  }).formatToParts(new Date(utcDate)).map(part => [part.type, part.value]));
  const date = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  const daysSinceSaturday = { Sat: 0, Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6 }[parts.weekday];
  date.setUTCDate(date.getUTCDate() - daysSinceSaturday);
  return date.toISOString().slice(0, 10);
}

export const firstKickoff = fixtures =>
  fixtures.length ? fixtures.map(fixture => fixture.utcDate).sort()[0] : null;

export const londonDay = utcDate => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "long" }).format(new Date(utcDate)).toLowerCase();
export const londonHour = utcDate => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hour12: false }).format(new Date(utcDate)).slice(0, 2));

export const predictedOutcome = prediction => ["home", "draw", "away"]
  .sort((a, b) => prediction.probabilities[b] - prediction.probabilities[a])[0];

// Ranking and portfolio definitions mirror app.js (published Top 10 /
// Filtered Top 10 / day Top 5s / goal-market tables) and the existing
// build-analysis.mjs strategies, so a frozen snapshot records the selections
// exactly as published rather than redefining them.
export function rankFixtures(fixtures, predict) {
  return fixtures
    .map(fixture => ({ fixture, prediction: predict(fixture) }))
    .sort((a, b) => b.prediction.confidence - a.prediction.confidence || new Date(a.fixture.utcDate) - new Date(b.fixture.utcDate));
}

function marketRanked(ranked, market, day) {
  return ranked
    .filter(({ fixture }) => !day || londonDay(fixture.utcDate) === day)
    .sort((a, b) => b.prediction.goalMarkets[market] - a.prediction.goalMarkets[market] || new Date(a.fixture.utcDate) - new Date(b.fixture.utcDate));
}

export function strategySelections(ranked) {
  const ids = entries => entries.map(({ fixture }) => fixture.id);
  return {
    top10: ids(ranked.slice(0, 10)),
    filteredTop10: ids(ranked
      .filter(({ fixture, prediction }) => londonHour(fixture.utcDate) >= 14 && predictedOutcome(prediction) !== "away")
      .slice(0, 10)),
    marginShadowTop10: ids([...ranked]
      .sort((a, b) => (b.prediction.confidence * 0.7 + b.prediction.outcomeMargin * 0.3) - (a.prediction.confidence * 0.7 + a.prediction.outcomeMargin * 0.3))
      .slice(0, 10)),
    saturdayTop5: ids(ranked.filter(({ fixture }) => londonDay(fixture.utcDate) === "saturday").slice(0, 5)),
    sundayTop5: ids(ranked.filter(({ fixture }) => londonDay(fixture.utcDate) === "sunday").slice(0, 5)),
    over25Top10: ids(marketRanked(ranked, "over25", null).slice(0, 10)),
    over25SaturdayTop5: ids(marketRanked(ranked, "over25", "saturday").slice(0, 5)),
    over25SundayTop5: ids(marketRanked(ranked, "over25", "sunday").slice(0, 5)),
    bttsTop10: ids(marketRanked(ranked, "btts", null).slice(0, 10)),
    bttsSaturdayTop5: ids(marketRanked(ranked, "btts", "saturday").slice(0, 5)),
    bttsSundayTop5: ids(marketRanked(ranked, "btts", "sunday").slice(0, 5)),
  };
}

// Official-snapshot rule (one deterministic rule per UK weekend):
// the FIRST snapshot frozen before the weekend's first kick-off is the
// official record and is immutable. Later refreshes for the same weekend may
// store their own snapshots, but they are marked non-official and scoring
// never switches to them, even if a refresh adds or drops a fixture. A
// weekend whose first snapshot is frozen at or after first kick-off has no
// official pre-kick-off snapshot: that snapshot is labelled "late" and the
// week is flagged and excluded from overall scoring rather than quietly
// treated as a pre-kick-off record. Fixtures that appear in history for a
// weekend but are not in the official snapshot (added by a later refresh)
// are reported as coverage gaps in the analysis, never reconstructed.
export function createSnapshot({ predictionBatch, frozenAt, fixtures, predict, modelRevision: revision = null, official = false, status = "refresh" }) {
  const ranked = rankFixtures(fixtures, predict);
  return {
    weekendStarting: fixtures.length ? weekendStarting(firstKickoff(fixtures)) : null,
    // predictionBatch is when the input batch was published; frozenAt is when
    // this record was actually written. They differ for the first frozen
    // weekend (inputs published 16 Dec 2026, frozen 18 Dec), and keeping both
    // is what makes that record honest: prospective from the freeze time,
    // not evidence of what users saw at input time.
    predictionBatch,
    frozenAt,
    firstKickoff: firstKickoff(fixtures),
    official,
    status,
    modelVersion: ranked[0]?.prediction.modelVersion ?? null,
    modelRevision: revision,
    // Minimal fixture metadata so scoring can rebuild the official list even
    // if a fixture later drops out of history; results attach from history
    // by id at scoring time and never rewrite these predictions.
    fixtures: ranked.map(({ fixture }) => ({
      id: fixture.id,
      competition: fixture.competition ?? null,
      utcDate: fixture.utcDate,
      home: { name: fixture.home.name },
      away: { name: fixture.away.name },
      odds: fixture.odds ?? null,
    })),
    predictions: Object.fromEntries(ranked.map(({ fixture, prediction }) => [fixture.id, prediction])),
    selections: strategySelections(ranked),
  };
}

const snapshotWeekend = snapshot =>
  snapshot.weekendStarting ?? (snapshot.fixtures?.length ? weekendStarting(firstKickoff(snapshot.fixtures)) : null);

// Snapshots frozen before the official flag existed count as official only
// if they were frozen before first kick-off.
export const isOfficialSnapshot = snapshot =>
  snapshot.official === true ||
  (snapshot.official === undefined && snapshot.frozenAt && snapshot.firstKickoff && snapshot.frozenAt < snapshot.firstKickoff);

export function officialSnapshotFor(snapshots, weekend) {
  return (snapshots ?? [])
    .filter(snapshot => snapshotWeekend(snapshot) === weekend && isOfficialSnapshot(snapshot))
    .sort((a, b) => new Date(a.frozenAt) - new Date(b.frozenAt))[0] ?? null;
}

// Apply one refresh (a newly published batch) to the stored snapshots,
// returning the new snapshots array plus what was decided. Pure and
// feed-agnostic so tests can drive it with a stubbed fixture feed.
// Re-applying the same batch is a no-op: a frozen record is never rewritten.
export function applyRefresh({ snapshots = [], predictionBatch, frozenAt, fixtures, predict, modelRevision: revision = null }) {
  const existing = snapshots.find(snapshot => snapshot.predictionBatch === predictionBatch);
  if (existing) return { snapshots, snapshot: existing, officialSnapshot: officialSnapshotFor(snapshots, snapshotWeekend(existing)), created: false };
  const weekend = fixtures.length ? weekendStarting(firstKickoff(fixtures)) : null;
  const priorOfficial = officialSnapshotFor(snapshots, weekend);
  const late = !fixtures.length || new Date(frozenAt) >= new Date(firstKickoff(fixtures));
  const official = !priorOfficial && !late;
  const snapshot = createSnapshot({
    predictionBatch, frozenAt, fixtures, predict, modelRevision: revision,
    official, status: official ? "official" : late && !priorOfficial ? "late" : "refresh",
  });
  return {
    snapshots: [...snapshots, snapshot],
    snapshot,
    officialSnapshot: priorOfficial ?? (official ? snapshot : null),
    created: true,
  };
}
