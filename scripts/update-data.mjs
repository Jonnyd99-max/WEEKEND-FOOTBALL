import { readFile, writeFile } from "node:fs/promises";
import { applyRefresh, loadPredict, modelRevision } from "./prediction-snapshot.mjs";

const API_ROOT = "https://api.football-data.org/v4";
const token = process.env.FOOTBALL_DATA_API_KEY;
if (!token) throw new Error("FOOTBALL_DATA_API_KEY is not configured");

const COMPETITIONS = [
  { code: "PL", name: "Premier League" },
  { code: "ELC", name: "Championship" },
  { code: "BL1", name: "Bundesliga" },
  { code: "PD", name: "La Liga" },
  { code: "SA", name: "Serie A" },
];

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const clamp = (value, minimum, maximum) => Math.min(maximum, Math.max(minimum, value));
let lastRequestAt = 0;

// Respect the free plan's 10 requests/minute and retry recoverable 429 responses.
async function api(path) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const wait = Math.max(0, 8000 - (Date.now() - lastRequestAt));
    if (wait) await sleep(wait);
    const response = await fetch(`${API_ROOT}${path}`, { headers: { "X-Auth-Token": token } });
    lastRequestAt = Date.now();
    if (response.ok) return response.json();
    const body = await response.text();
    if (response.status !== 429 || attempt === 4) {
      throw new Error(`${path} returned ${response.status}: ${body}`);
    }
    const retryAfter = Number(response.headers.get("Retry-After"));
    const resetAfter = Number(response.headers.get("X-RequestCounter-Reset"));
    const messageDelay = Number(body.match(/Wait\s+(\d+)\s+seconds?/i)?.[1]);
    const seconds = [retryAfter, resetAfter, messageDelay].filter(value =>
      Number.isFinite(value) && value > 0);
    const pause = Math.min(120, Math.max(10, seconds.length ? Math.max(...seconds) + 2 : 30));
    console.warn(`API rate limit (429) on ${path}; retry ${attempt + 1}/4 in ${pause}s`);
    await sleep(pause * 1000);
  }
}

function nextWeekend(now = new Date()) {
  const saturday = new Date(now);
  const daysUntilSaturday = (6 - saturday.getUTCDay() + 7) % 7 || 7;
  saturday.setUTCDate(saturday.getUTCDate() + daysUntilSaturday);
  const sunday = new Date(saturday);
  sunday.setUTCDate(saturday.getUTCDate() + 1);
  return { from: saturday.toISOString().slice(0, 10), to: sunday.toISOString().slice(0, 10) };
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

function scoreFor(match, teamId) {
  const home = match.homeTeam.id === teamId;
  return {
    home,
    scored: home ? match.score.fullTime.home : match.score.fullTime.away,
    conceded: home ? match.score.fullTime.away : match.score.fullTime.home,
    opponentId: home ? match.awayTeam.id : match.homeTeam.id,
  };
}

function resultFor(match, teamId) {
  const { scored, conceded } = scoreFor(match, teamId);
  return scored > conceded ? "W" : scored < conceded ? "L" : "D";
}

const resultPoints = result => result === "W" ? 3 : result === "D" ? 1 : 0;

function formatKickoff(utcDate) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "long", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(utcDate)).replace(" at ", " · ");
}

function buildTable(matches) {
  const table = new Map();
  const row = team => {
    if (!table.has(team.id)) table.set(team.id, { id: team.id, name: team.name, played: 0, points: 0, goalsFor: 0, goalsAgainst: 0 });
    return table.get(team.id);
  };
  for (const match of matches) {
    const home = row(match.homeTeam);
    const away = row(match.awayTeam);
    const homeGoals = match.score.fullTime.home;
    const awayGoals = match.score.fullTime.away;
    home.played += 1;
    away.played += 1;
    home.goalsFor += homeGoals;
    home.goalsAgainst += awayGoals;
    away.goalsFor += awayGoals;
    away.goalsAgainst += homeGoals;
    if (homeGoals > awayGoals) home.points += 3;
    else if (homeGoals < awayGoals) away.points += 3;
    else { home.points += 1; away.points += 1; }
  }
  const ordered = [...table.values()].sort((a, b) => b.points - a.points || (b.goalsFor - b.goalsAgainst) - (a.goalsFor - a.goalsAgainst) || b.goalsFor - a.goalsFor);
  ordered.forEach((team, index) => { team.position = index + 1; team.pointsPerGame = team.played ? team.points / team.played : 1.35; });
  return table;
}

function describeTeam(teamId, fixtureDate, venue, matches, table, previousTable, allCompetitionMatches) {
  const previous = matches.filter(match => new Date(match.utcDate) < fixtureDate && (match.homeTeam.id === teamId || match.awayTeam.id === teamId)).sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const recentMatches = previous.slice(-5);
  const form = recentMatches.map(match => resultFor(match, teamId));
  const recencyWeights = [0.55, 0.65, 0.75, 0.88, 1].slice(-recentMatches.length);
  let weightedPoints = 0;
  let totalWeight = 0;
  for (const [index, match] of recentMatches.entries()) {
    const { opponentId } = scoreFor(match, teamId);
    const opponentPpg = table.get(opponentId)?.pointsPerGame ?? 1.35;
    const opponentWeight = clamp(0.75 + opponentPpg / 3 * 0.5, 0.75, 1.25);
    const weight = recencyWeights[index];
    weightedPoints += resultPoints(form[index]) / 3 * opponentWeight * weight;
    totalWeight += weight;
  }
  const venueMatches = previous.filter(match => venue === "HOME" ? match.homeTeam.id === teamId : match.awayTeam.id === teamId);
  const venueTotals = venueMatches.reduce((totals, match) => {
    const score = scoreFor(match, teamId);
    totals.goalsFor += score.scored;
    totals.goalsAgainst += score.conceded;
    totals.points += resultPoints(resultFor(match, teamId));
    return totals;
  }, { goalsFor: 0, goalsAgainst: 0, points: 0 });
  const tableRow = table.get(teamId) ?? { played: 0, pointsPerGame: 1.35, position: null };
  const previousRow = previousTable.get(teamId);
  const previousInAllCompetitions = allCompetitionMatches
    .filter(match => new Date(match.utcDate) < fixtureDate && (match.homeTeam.id === teamId || match.awayTeam.id === teamId))
    .sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));
  const lastMatch = previousInAllCompetitions.at(-1) ?? previous.at(-1);
  const lastPlayed = lastMatch?.utcDate;
  return {
    form,
    played: tableRow.played,
    position: tableRow.position,
    pointsPerGame: Number(tableRow.pointsPerGame.toFixed(2)),
    venuePlayed: venueMatches.length,
    venueGoalsFor: venueTotals.goalsFor,
    venueGoalsAgainst: venueTotals.goalsAgainst,
    venuePointsPerGame: Number((venueMatches.length ? venueTotals.points / venueMatches.length : 1.35).toFixed(2)),
    adjustedForm: Number((totalWeight ? weightedPoints / totalWeight : 0.5).toFixed(3)),
    restDays: lastPlayed ? Math.max(0, Math.floor((fixtureDate - new Date(lastPlayed)) / 86400000)) : null,
    lastMatchCompetition: lastMatch?.competition?.name || null,
    baseline: previousRow ? {
      played: previousRow.played,
      pointsPerGame: Number(previousRow.pointsPerGame.toFixed(2)),
      goalsForPerGame: Number((previousRow.goalsFor / Math.max(1, previousRow.played)).toFixed(3)),
      goalsAgainstPerGame: Number((previousRow.goalsAgainst / Math.max(1, previousRow.played)).toFixed(3)),
    } : null,
  };
}

const { from, to } = nextWeekend();
const previousData = await readJson("data.json", { updatedAt: null, fixtures: [] });
const existingHistory = await readJson("history.json", { updatedAt: null, fixtures: [] });
const recentTo = new Date();
recentTo.setUTCDate(recentTo.getUTCDate() + 1);
const recentMiddle = new Date(recentTo);
recentMiddle.setUTCDate(recentMiddle.getUTCDate() - 10);
const recentFrom = new Date(recentMiddle);
recentFrom.setUTCDate(recentFrom.getUTCDate() - 10);
console.log("Fetching recent matches across all available competitions for recovery days…");
const recentOlder = await api(`/matches?dateFrom=${recentFrom.toISOString().slice(0, 10)}&dateTo=${recentMiddle.toISOString().slice(0, 10)}&status=FINISHED`);
const recentNewer = await api(`/matches?dateFrom=${recentMiddle.toISOString().slice(0, 10)}&dateTo=${recentTo.toISOString().slice(0, 10)}&status=FINISHED`);
const allCompetitionMatches = [...(recentOlder.matches ?? []), ...(recentNewer.matches ?? [])]
  .filter(match => Number.isFinite(match.score?.fullTime?.home) && Number.isFinite(match.score?.fullTime?.away));
const fixtures = [];
const completedById = new Map();
for (const competition of COMPETITIONS) {
  console.log(`Fetching ${competition.name}…`);
  const upcoming = await api(`/competitions/${competition.code}/matches?dateFrom=${from}&dateTo=${to}`);
  const matches = upcoming.matches ?? [];
  // Use the actual fixture's season, so every new season is selected automatically.
  const currentSeason = Number(matches[0]?.season?.startDate?.slice(0, 4) ?? (new Date(from).getUTCMonth() >= 6 ? new Date(from).getUTCFullYear() : new Date(from).getUTCFullYear() - 1));
  const completed = await api(`/competitions/${competition.code}/matches?season=${currentSeason}&status=FINISHED`);
  const previous = await api(`/competitions/${competition.code}/matches?season=${currentSeason - 1}&status=FINISHED`);
  let finishedMatches = (completed.matches ?? []).filter(match => Number.isFinite(match.score?.fullTime?.home) && Number.isFinite(match.score?.fullTime?.away));
  const previousMatches = (previous.matches ?? []).filter(match => Number.isFinite(match.score?.fullTime?.home) && Number.isFinite(match.score?.fullTime?.away));
  // An API can respond successfully but return only a fraction of a season.
  // Compare with saved predictions from the *same* season; do not compare
  // against last season when a new season legitimately starts from zero.
  const historicalCounts = [...(previousData.fixtures ?? []), ...(existingHistory.fixtures ?? [])]
    .filter(fixture => {
      const date = new Date(fixture.utcDate);
      const fixtureSeason = fixture.model?.league?.seasonStartYear ??
        (date.getUTCFullYear() - (date.getUTCMonth() < 6 ? 1 : 0));
      return fixture.competition?.code === competition.code && fixtureSeason === currentSeason;
    })
    .map(fixture => fixture.model?.league?.completedMatches)
    .filter(Number.isFinite);
  const previousCompletedMatches = historicalCounts.length ? Math.max(...historicalCounts) : null;
  // A status-filtered response can occasionally be unexpectedly short.
  // Verify against the unfiltered season endpoint before accepting it.
  if (previousCompletedMatches >= 20 && finishedMatches.length < previousCompletedMatches * 0.75) {
    const allStatuses = await api(`/competitions/${competition.code}/matches?season=${currentSeason}`);
    const recovered = (allStatuses.matches ?? []).filter(match =>
      match.status === "FINISHED" &&
      Number.isFinite(match.score?.fullTime?.home) &&
      Number.isFinite(match.score?.fullTime?.away));
    if (recovered.length > finishedMatches.length) {
      console.log(`Recovered ${competition.name}: ${finishedMatches.length} to ${recovered.length} finished matches using unfiltered season data.`);
      finishedMatches = recovered;
    }
  }
  finishedMatches.forEach(match => completedById.set(match.id, match));
  const hasMissingSeasonData = previousCompletedMatches >= 20 && finishedMatches.length < previousCompletedMatches * 0.75;
  if (hasMissingSeasonData) {
    console.warn(`DATA QUALITY WARNING: ${competition.name} has only ${finishedMatches.length} completed matches; previous saved data contained ${previousCompletedMatches} for season ${currentSeason}. Predictions will be flagged.`);
  }
  const table = buildTable(finishedMatches);
  const previousTable = buildTable(previousMatches);
  const league = {
    avgHomeGoals: Number((finishedMatches.reduce((sum, match) => sum + match.score.fullTime.home, 0) / Math.max(1, finishedMatches.length)).toFixed(3)),
    avgAwayGoals: Number((finishedMatches.reduce((sum, match) => sum + match.score.fullTime.away, 0) / Math.max(1, finishedMatches.length)).toFixed(3)),
    completedMatches: finishedMatches.length,
    seasonStartYear: currentSeason,
    previousCompletedMatches,
    dataQuality: hasMissingSeasonData ? "warning" : "ok",
    previousAverageGoals: Number((previousMatches.reduce((sum, match) => sum + match.score.fullTime.home + match.score.fullTime.away, 0) / Math.max(1, previousMatches.length * 2)).toFixed(3)),
  };

  for (const match of matches) {
    const fixtureDate = new Date(match.utcDate);
    const homeStats = describeTeam(match.homeTeam.id, fixtureDate, "HOME", finishedMatches, table, previousTable, allCompetitionMatches);
    const awayStats = describeTeam(match.awayTeam.id, fixtureDate, "AWAY", finishedMatches, table, previousTable, allCompetitionMatches);
    const h2hData = await api(`/matches/${match.id}/head2head?limit=4`);
    const h2h = [...(h2hData.matches ?? [])].sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate)).slice(-4).map(previous => resultFor(previous, match.homeTeam.id));
    const londonDay = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "long" }).format(fixtureDate).toLowerCase();
    fixtures.push({
      id: match.id,
      competition,
      day: londonDay,
      date: formatKickoff(match.utcDate),
      utcDate: match.utcDate,
      venue: match.venue || "Venue TBC",
      odds: match.odds ?? null,
      model: { version: 2, league },
      home: { id: match.homeTeam.id, name: match.homeTeam.name, short: match.homeTeam.tla || match.homeTeam.shortName.slice(0, 3).toUpperCase(), ...homeStats },
      away: { id: match.awayTeam.id, name: match.awayTeam.name, short: match.awayTeam.tla || match.awayTeam.shortName.slice(0, 3).toUpperCase(), ...awayStats },
      h2h,
    });
  }
}

fixtures.sort((a, b) => new Date(a.utcDate) - new Date(b.utcDate));

const now = new Date().toISOString();
const historyById = new Map((existingHistory.fixtures ?? []).map(fixture => [fixture.id, fixture]));
for (const fixture of previousData.fixtures ?? []) {
  if (!historyById.has(fixture.id)) historyById.set(fixture.id, { ...fixture, predictionBatch: previousData.updatedAt, settledAt: null, actual: null });
}
let settledCount = 0;
for (const [id, fixture] of historyById) {
  if (fixture.actual) continue;
  const match = completedById.get(id);
  if (!match) continue;
  const homeGoals = match.score.fullTime.home;
  const awayGoals = match.score.fullTime.away;
  historyById.set(id, {
    ...fixture,
    settledAt: now,
    actual: {
      outcome: homeGoals > awayGoals ? "home" : homeGoals < awayGoals ? "away" : "draw",
      homeGoals,
      awayGoals,
    },
  });
  settledCount += 1;
}
const historyFixtures = [...historyById.values()].sort((a, b) => new Date(b.utcDate) - new Date(a.utcDate));

// Freeze this batch's snapshot under the official-snapshot rule: the first
// snapshot frozen before the weekend's first kick-off is the official,
// immutable record; later refreshes for the same weekend are stored as
// non-official and never replace it, and a first freeze at/after kick-off
// is labelled late rather than passing as a pre-kick-off record. The batch
// key matches the predictionBatch these fixtures get when they move into
// history on the next run.
let snapshots = [...(existingHistory.snapshots ?? [])];
if (fixtures.length) {
  const appSource = await readFile("app.js", "utf8");
  const result = applyRefresh({
    snapshots,
    predictionBatch: now,
    frozenAt: now,
    fixtures,
    predict: loadPredict(appSource),
    modelRevision: modelRevision(appSource),
  });
  snapshots = result.snapshots;
  console.log(`Snapshot for batch ${now}: status ${result.snapshot.status} for weekend ${result.snapshot.weekendStarting}; official snapshot is batch ${result.officialSnapshot?.predictionBatch ?? "none (late first freeze)"}.`);
}

if (fixtures.length) {
  await writeFile("data.json", `${JSON.stringify({ updatedAt: now, source: "football-data.org", modelVersion: 2, fixtures }, null, 2)}\n`);
} else {
  console.log(`No selected-league fixtures found from ${from} to ${to}; keeping the existing data.json.`);
}
await writeFile("history.json", `${JSON.stringify({ updatedAt: now, snapshots, fixtures: historyFixtures }, null, 2)}\n`);
if (fixtures.length) console.log(`Updated ${fixtures.length} Model V2 fixtures across ${COMPETITIONS.length} leagues (${from} to ${to}).`);
console.log(`Performance history contains ${historyFixtures.length} saved fixtures; ${settledCount} settled on this run.`);

