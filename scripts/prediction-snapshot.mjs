import vm from "node:vm";

// Freezing a prediction snapshot means writing down, at the moment a weekend
// batch is published, exactly what the model predicted and which fixtures each
// portfolio selected. Scoring later reads that record back instead of
// re-running today's model over saved inputs, so historical accuracy can no
// longer move when the model changes.

export function loadPredict(appSource) {
  const modelSource = appSource.split('document.querySelectorAll("[data-filter]")')[0];
  const context = {};
  vm.runInNewContext(`${modelSource}\nthis.__predict = predict;`, context);
  return context.__predict;
}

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

export function createSnapshot({ predictionBatch, frozenAt, fixtures, predict }) {
  const ranked = rankFixtures(fixtures, predict);
  return {
    predictionBatch,
    frozenAt,
    modelVersion: ranked[0]?.prediction.modelVersion ?? null,
    predictions: Object.fromEntries(ranked.map(({ fixture, prediction }) => [fixture.id, prediction])),
    selections: strategySelections(ranked),
  };
}

// A snapshot only counts as the official record if it covers every fixture in
// the batch; a partial snapshot falls back to reconstruction rather than
// silently mixing frozen and recomputed predictions.
export function usableSnapshot(snapshot, fixtures) {
  if (!snapshot?.predictions || !snapshot?.selections) return null;
  return fixtures.every(fixture => snapshot.predictions[fixture.id]) ? snapshot : null;
}
