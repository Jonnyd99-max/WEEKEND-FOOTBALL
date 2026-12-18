import { readFile, writeFile } from "node:fs/promises";
import { isOfficialSnapshot, loadPredict, londonDay, londonHour, officialSnapshotFor, predictedOutcome, rankFixtures, strategySelections, weekendStarting } from "./prediction-snapshot.mjs";

const history = JSON.parse(await readFile("history.json", "utf8"));
const predict = loadPredict(await readFile("app.js", "utf8"));

const auditedFixtures = (history.fixtures ?? []).filter(fixture => fixture.predictionBatch);
// Scoring is by UK weekend, not by batch: the first snapshot frozen before
// first kick-off is the weekend's one official record (see
// prediction-snapshot.mjs), and later refreshes never replace it. Weekends
// with no snapshot predate freezing and are reconstructed from saved inputs
// with the current model, labelled as such. A weekend whose only snapshot
// was frozen at/after kick-off is labelled "late" and excluded from overall
// scoring instead of passing as a pre-kick-off record.
const snapshots = history.snapshots ?? [];
const weekends = [...new Set([
  ...auditedFixtures.map(fixture => weekendStarting(fixture.utcDate)),
  ...snapshots.map(snapshot => snapshot.weekendStarting).filter(Boolean),
])].sort();

const kickoffBand = utcDate => londonHour(utcDate) < 14 ? "early_before_1400" : londonHour(utcDate) < 17 ? "afternoon_1400_1659" : "evening_1700_plus";

function makePicks(ranked, limit) {
  return ranked.slice(0, limit).map(({ fixture, prediction }, index) => {
    const outcome = predictedOutcome(prediction);
    return {
      rank: index + 1,
      fixtureId: fixture.id,
      competition: fixture.competition,
      utcDate: fixture.utcDate,
      kickoffDay: londonDay(fixture.utcDate),
      kickoffBand: kickoffBand(fixture.utcDate),
      home: fixture.home.name,
      away: fixture.away.name,
      predictedOutcome: outcome,
      prediction: prediction.label,
      confidence: prediction.confidence,
      reason: prediction.reason ?? null,
      expectedScore: prediction.expectedScore ?? null,
      probabilities: prediction.probabilities,
      outcomeMargin: prediction.outcomeMargin,
      drawRisk: prediction.drawRisk,
      shadowScore: Number((prediction.confidence * 0.7 + prediction.outcomeMargin * 0.3).toFixed(1)),
      goalMarkets: prediction.goalMarkets,
      odds: fixture.odds ?? null,
      actualOutcome: fixture.actual?.outcome ?? null,
      finalScore: fixture.actual ? `${fixture.actual.homeGoals}-${fixture.actual.awayGoals}` : null,
      settled: Boolean(fixture.actual),
      correct: fixture.actual ? outcome === fixture.actual.outcome : null,
      actualGoals: fixture.actual ? fixture.actual.homeGoals + fixture.actual.awayGoals : null,
      actualBtts: fixture.actual ? fixture.actual.homeGoals > 0 && fixture.actual.awayGoals > 0 : null,
    };
  });
}

function makeMarketPicks(ranked, market, day, limit, presorted = false) {
  const selected = presorted ? ranked : ranked
    .filter(({ fixture }) => !day || londonDay(fixture.utcDate) === day)
    .sort((a, b) => b.prediction.goalMarkets[market] - a.prediction.goalMarkets[market] || new Date(a.fixture.utcDate) - new Date(b.fixture.utcDate));
  return makePicks(selected, limit).map(pick => {
    const marketProbability = pick.goalMarkets[market];
    const marketWon = market === "over25" ? pick.actualGoals >= 3 : pick.actualBtts;
    return {
      ...pick,
      market,
      marketLabel: market === "over25" ? "Over 2.5 goals" : "BTTS Yes",
      marketProbability,
      marketActual: pick.settled ? (market === "over25" ? `${pick.actualGoals} total goals` : pick.actualBtts ? "BTTS Yes" : "BTTS No") : null,
      correct: pick.settled ? marketWon : null,
    };
  });
}

function strategySummary(picks) {
  const settledPicks = picks.filter(pick => pick.settled);
  const correct = settledPicks.filter(pick => pick.correct).length;
  return { picks, settled: settledPicks.length, pending: picks.length - settledPicks.length, correct, accuracy: Number((correct / Math.max(1, settledPicks.length) * 100).toFixed(1)), averageConfidence: Number((picks.reduce((sum, pick) => sum + pick.confidence, 0) / Math.max(1, picks.length)).toFixed(1)) };
}

const weeks = weekends.map(weekend => {
  const weekendFixtures = auditedFixtures.filter(fixture => weekendStarting(fixture.utcDate) === weekend);
  const official = officialSnapshotFor(snapshots, weekend);
  const lateSnapshot = !official
    ? snapshots.filter(snapshot => snapshot.weekendStarting === weekend && !isOfficialSnapshot(snapshot))
      .sort((a, b) => new Date(a.frozenAt) - new Date(b.frozenAt))[0] ?? null
    : null;
  const snapshot = official ?? lateSnapshot;
  const historyById = new Map(weekendFixtures.map(fixture => [fixture.id, fixture]));
  // Frozen/late weeks score the snapshot's own fixture list and selections,
  // whatever the current model or later refreshes say; results attach from
  // history by id. Legacy weekends without a snapshot are reconstructed.
  const ranked = snapshot
    ? (snapshot.fixtures ?? weekendFixtures)
      .filter(fixture => snapshot.predictions[fixture.id])
      .map(fixture => ({
        fixture: { ...fixture, actual: historyById.get(fixture.id)?.actual ?? fixture.actual ?? null },
        prediction: snapshot.predictions[fixture.id],
      }))
      .sort((a, b) => b.prediction.confidence - a.prediction.confidence || new Date(a.fixture.utcDate) - new Date(b.fixture.utcDate))
    : rankFixtures(weekendFixtures, predict);
  const selections = snapshot ? snapshot.selections : strategySelections(ranked);
  const byId = new Map(ranked.map(entry => [entry.fixture.id, entry]));
  const selected = name => (selections[name] ?? []).map(id => byId.get(id)).filter(Boolean);
  const picks = makePicks(selected("top10"), 10);
  const filteredPicks = makePicks(selected("filteredTop10"), 10);
  const marginPicks = makePicks(selected("marginShadowTop10"), 10);
  const saturdayPicks = makePicks(selected("saturdayTop5"), 5);
  const sundayPicks = makePicks(selected("sundayTop5"), 5);
  const over25Picks = makeMarketPicks(selected("over25Top10"), "over25", null, 10, true);
  const over25SaturdayPicks = makeMarketPicks(selected("over25SaturdayTop5"), "over25", "saturday", 5, true);
  const over25SundayPicks = makeMarketPicks(selected("over25SundayTop5"), "over25", "sunday", 5, true);
  const bttsPicks = makeMarketPicks(selected("bttsTop10"), "btts", null, 10, true);
  const bttsSaturdayPicks = makeMarketPicks(selected("bttsSaturdayTop5"), "btts", "saturday", 5, true);
  const bttsSundayPicks = makeMarketPicks(selected("bttsSundayTop5"), "btts", "sunday", 5, true);
  const settledTop10 = picks.filter(pick => pick.settled);
  const correct = settledTop10.filter(pick => pick.correct).length;
  // Coverage is explicit, never silent: fixtures a later refresh added to
  // history are not in the official list and are not reconstructed into the
  // score; official fixtures missing from history stay unsettled and flagged.
  const snapshotIds = new Set((snapshot?.fixtures ?? []).map(fixture => fixture.id));
  const coverage = snapshot ? {
    officialFixtures: snapshotIds.size,
    addedAfterFreeze: weekendFixtures.filter(fixture => !snapshotIds.has(fixture.id)).map(fixture => fixture.id),
    // Before the weekend none of the official fixtures are in history yet;
    // that is normal, not a gap. Only flag missing ids once other fixtures
    // from the weekend have reached history.
    missingFromHistory: weekendFixtures.length ? [...snapshotIds].filter(id => !historyById.has(id)) : [],
  } : null;
  return {
    predictionBatch: snapshot?.predictionBatch ?? weekendFixtures.map(fixture => fixture.predictionBatch).sort()[0] ?? null,
    weekendStarting: weekend,
    predictionSource: official ? "frozen" : lateSnapshot ? "late" : "reconstructed",
    countsTowardOverall: !lateSnapshot,
    snapshotFrozenAt: snapshot?.frozenAt ?? null,
    snapshotStatus: snapshot?.status ?? null,
    snapshotModelRevision: snapshot?.modelRevision ?? null,
    snapshotCoverage: coverage,
    settledFixtures: ranked.filter(({ fixture }) => fixture.actual).length,
    top10Correct: correct,
    top10Accuracy: Number((correct / Math.max(1, settledTop10.length) * 100).toFixed(1)),
    averageConfidence: Number((picks.reduce((sum, pick) => sum + pick.confidence, 0) / Math.max(1, picks.length)).toFixed(1)),
    picks,
    strategies: {
      top10: strategySummary(picks),
      filteredTop10: strategySummary(filteredPicks),
      marginShadowTop10: strategySummary(marginPicks),
      saturdayTop5: strategySummary(saturdayPicks),
      sundayTop5: strategySummary(sundayPicks),
      over25Top10: strategySummary(over25Picks),
      over25SaturdayTop5: strategySummary(over25SaturdayPicks),
      over25SundayTop5: strategySummary(over25SundayPicks),
      bttsTop10: strategySummary(bttsPicks),
      bttsSaturdayTop5: strategySummary(bttsSaturdayPicks),
      bttsSundayTop5: strategySummary(bttsSundayPicks),
    },
  };
});

function groupedSummary(items, keyFor) {
  const groups = {};
  for (const item of items.filter(item => item.settled)) {
    const key = keyFor(item);
    groups[key] ??= { predictions: 0, correct: 0, confidenceTotal: 0 };
    groups[key].predictions += 1;
    groups[key].correct += item.correct ? 1 : 0;
    groups[key].confidenceTotal += item.confidence;
  }
  return Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, {
    predictions: value.predictions,
    correct: value.correct,
    accuracy: Number((value.correct / value.predictions * 100).toFixed(1)),
    averageConfidence: Number((value.confidenceTotal / value.predictions).toFixed(1)),
  }]));
}

const countedWeeks = weeks.filter(week => week.countsTowardOverall);
const allPicks = countedWeeks.flatMap(week => week.picks);
const strategyOverall = Object.fromEntries(["top10", "filteredTop10", "marginShadowTop10", "saturdayTop5", "sundayTop5", "over25Top10", "over25SaturdayTop5", "over25SundayTop5", "bttsTop10", "bttsSaturdayTop5", "bttsSundayTop5"].map(strategy => {
  const picks = countedWeeks.flatMap(week => week.strategies[strategy].picks);
  return [strategy, strategySummary(picks)];
}));
const confidenceBand = pick => `${Math.floor(pick.confidence / 10) * 10}-${Math.floor(pick.confidence / 10) * 10 + 9}%`;
const settledPicks = allPicks.filter(pick => pick.settled);
const totalCorrect = settledPicks.filter(pick => pick.correct).length;
const goalMarketSummary = market => {
  const picks = settledPicks.filter(pick => pick.goalMarkets?.[market] != null);
  const correct = picks.filter(pick => market === "over25" ? (pick.goalMarkets.over25 >= 50) === (pick.actualGoals >= 3) : (pick.goalMarkets.btts >= 50) === pick.actualBtts).length;
  return { predictions: picks.length, correct, accuracy: Number((correct / Math.max(1, picks.length) * 100).toFixed(1)) };
};
const oddsPicks = settledPicks.flatMap(pick => {
  const key = pick.predictedOutcome === "home" ? "homeWin" : pick.predictedOutcome === "away" ? "awayWin" : "draw";
  const price = pick.odds?.[key];
  return Number.isFinite(price) ? [{ ...pick, price }] : [];
});
const oddsProfit = oddsPicks.reduce((sum, pick) => sum + (pick.correct ? pick.price - 1 : -1), 0);
const leagueSummary = groupedSummary(allPicks, pick => pick.competition?.code || "UNKNOWN");
for (const summary of Object.values(leagueSummary)) {
  summary.reliability = summary.predictions < 10 ? "insufficient data" : summary.predictions < 20 ? (summary.accuracy >= 70 ? "promising" : "under review") : (summary.accuracy >= 70 ? "strong evidence" : "under review");
}
const output = {
  generatedAt: new Date().toISOString(),
  modelVersion: 2,
  note: "Weeks with predictionSource \"frozen\" score the weekend's one official snapshot (the first frozen before kick-off) and do not change when the model changes or later refreshes add/drop fixtures; snapshotCoverage flags any such fixtures instead of reconstructing them. Weeks labelled \"late\" had no pre-kick-off snapshot and are excluded from overall figures. Older weeks without a snapshot are \"reconstructed\" from saved inputs with the current model, so their figures can move. Use this file for model reviews; never tune from one surprising result.",
  overall: {
    completedWeeks: countedWeeks.filter(week => week.settledFixtures > 0).length,
    frozenWeeks: weeks.filter(week => week.predictionSource === "frozen").length,
    reconstructedWeeks: weeks.filter(week => week.predictionSource === "reconstructed").length,
    lateWeeksExcluded: weeks.filter(week => week.predictionSource === "late").length,
    top10Predictions: settledPicks.length,
    pendingTop10Predictions: allPicks.length - settledPicks.length,
    correct: totalCorrect,
    accuracy: Number((totalCorrect / Math.max(1, settledPicks.length) * 100).toFixed(1)),
    averageConfidence: Number((allPicks.reduce((sum, pick) => sum + pick.confidence, 0) / Math.max(1, allPicks.length)).toFixed(1)),
  },
  strategyOverall,
  byLeague: leagueSummary,
  byPredictedOutcome: groupedSummary(allPicks, pick => pick.predictedOutcome),
  byConfidenceBand: groupedSummary(allPicks, confidenceBand),
  byKickoffBand: groupedSummary(allPicks, pick => pick.kickoffBand),
  goalMarkets: { over25: goalMarketSummary("over25"), btts: goalMarketSummary("btts") },
  oddsReview: { available: oddsPicks.length, profitToOneUnitStakes: Number(oddsProfit.toFixed(2)), roi: Number((oddsProfit / Math.max(1, oddsPicks.length) * 100).toFixed(1)) },
  weeks,
};

await writeFile("performance.json", `${JSON.stringify(output, null, 2)}\n`);
console.log(`Built performance audit: ${weeks.length} weeks, ${totalCorrect}/${settledPicks.length} correct settled Top 10 picks.`);

