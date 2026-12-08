#!/usr/bin/env node
// scripts/probe-seed-history.js

// ⚠️ THE VERSION GOES AT THE TOP, visible without scrolling past the comments.
const VERSION = 'probe-seed-history v2 2026-12-08 teams-and-stats';

//
// IS A SEEDED PLAYER REALLY NEW TO FOOTBALL?
//
// find-cross-sport seeds a uuid when `publicProfileTeams` returns ZERO teams
// and the profile names a club, and reads that as "registered for the season
// now open, never played before" (seed_players_design.md §3.4). Mark has seen
// players on the dashboard who did play before. THREE WAYS THAT READING CAN BE
// WRONG, and they need different fixes:
//
//   1. the call is scoped to current or recent seasons, so a player who last
//      played in 2023 returns zero teams today
//   2. they played in a league we do not hold — Outer East, EDFL, AFL Masters,
//      EFNL before 2024 — so our own exclusion list never saw them
//   3. ⚠️ THEY PLAYED BEFORE PlayHQ TOOK THE COMPETITION OVER. There is no
//      TEAM record for a pre-PlayHQ season, so `publicProfileTeams` is empty
//      and correct at the same time — but the STATISTICS survived the
//      migration. `publicProfileStatistics` is the only place that history
//      exists, and nothing in this repo has ever asked it about a seed.
//
// So this probe asks BOTH questions of every player it samples: how many teams
// come back, and how much career statistics come back. Two populations:
//
//   A  players we KNOW played, bucketed by the latest season they played in
//      our own files. Tests possibility 1: if the 2022 bucket answers with no
//      teams, the call is season-scoped.
//
//   B  the CURRENT SEEDS. Tests possibilities 2 and 3 together and measures
//      the thing Mark actually asked about: how many of the people being
//      called NEW TO FOOTBALL have a football record of any kind.
//
// ⚠️ READ-ONLY. No file is written and nothing is committed. It holds the
// data-write concurrency group because it shares the PlayHQ call budget.
//
// ⚠️ TWO CALLS PER PLAYER. Budget accordingly: sample 12 over 5 year-buckets
// plus 40 seeds is (60 + 40) x 2 = 200 calls, about 3 minutes at 900ms.
//
// Env: PSH_SAMPLE  players per latest-played year, default 12
//      PSH_SEEDS   seeds to sample, default 40
//      PSH_PACE_MS delay between calls, default 900 (about 66/min)

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const phq = require('./lib/playhq');
const store = require('./lib/store');

const ROOT = path.resolve(__dirname, '..');
const REG_PATH = path.join(ROOT, 'data', 'registrations.json.gz');
const SEED_PATH = path.join(ROOT, 'data', 'seed-players.json');
const SAMPLE = Math.max(0, Number(process.env.PSH_SAMPLE || 12));
const SEEDS = Math.max(0, Number(process.env.PSH_SEEDS || 40));
const PACE_MS = Math.max(0, Number(process.env.PSH_PACE_MS || 900));

const log = (s) => console.log(s);
const die = (m) => { console.error(`FATAL: ${m}`); process.exit(1); };

const Q_TEAMS = `query PublicProfileTeams($profileID: ID!) {
  publicProfileTeams(profileID: $profileID) {
    ... on DiscoverTeam {
      id name
      season { id name startDate status { value } competition { id name } }
      organisation { id name }
    }
  }
  publicProfile(profileID: $profileID) {
    id
    lastInteractedOrganisation { id name }
  }
}`;

// A SUBSET of the deployed fetch-career-stats query — same operation name, same
// shape, fewer fields. Nothing here is a field that query does not already ask
// for, so it cannot fail validation where that one passes.
const Q_STATS = `query publicProfileStatistics($profileID: ID!) {
  publicProfileStatistics(profileID: $profileID) {
    careerStatistics { totalStatistics { count details { value } } }
    seasonStatistics {
      name
      statistics {
        season { id name startDate }
        club { id name }
        totalStatistics { count details { value } }
      }
    }
  }
}`;

// ⚠️ THE YEAR COMES FROM THE SEASON NAME, NEVER FROM startDate. An AFL 2026
// season starts 2025-10-01 — playhq_api_reference.md says so in as many words,
// and deriving a year from a start date is how 2026 became 2025 once already.
const yearOf = (name) => {
  const m = /\b(20\d\d)\b/.exec(String(name || ''));
  return m ? Number(m[1]) : 0;
};

async function ask(q, uuid, op) {
  let json;
  try { json = await phq.gqlPost(q, { profileID: uuid }, op); }
  catch (e) { return { err: e.message.slice(0, 140) }; }
  if (json && json.errors && json.errors.length) {
    return { err: String(json.errors[0].message || '').slice(0, 140) };
  }
  return { json };
}

// Everything PlayHQ will admit about one player's football past.
async function look(uuid) {
  const a = await ask(Q_TEAMS, uuid, 'PublicProfileTeams');
  await phq.sleep(PACE_MS);
  const b = await ask(Q_STATS, uuid, 'publicProfileStatistics');
  const out = { teams: null, lio: null, career: null, seasons: [], err: [] };
  if (a.err) out.err.push('teams: ' + a.err);
  else {
    out.teams = (a.json?.data?.publicProfileTeams || []).length;
    const lio = a.json?.data?.publicProfile?.lastInteractedOrganisation;
    out.lio = lio && lio.id ? (lio.name || lio.id) : null;
  }
  if (b.err) out.err.push('stats: ' + b.err);
  else {
    const blk = b.json?.data?.publicProfileStatistics || null;
    if (blk) {
      const ct = blk.careerStatistics && blk.careerStatistics.totalStatistics;
      out.career = ct ? (ct.count || 0) : 0;
      for (const g of (blk.seasonStatistics || [])) {
        for (const st of (g.statistics || [])) {
          const n = st.season && st.season.name;
          if (n) out.seasons.push({ y: yearOf(n), n, club: (st.club && st.club.name) || '' });
        }
      }
    }
  }
  return out;
}

function build() {
  log(`=== ${VERSION} (playhq ${phq.LIB_VERSION}, store ${store.STORE_VERSION}) ===`);
  log(`sample ${SAMPLE}/year  seeds ${SEEDS}  pace ${PACE_MS}ms  TWO calls per player  READ-ONLY`);

  const core = JSON.parse(fs.readFileSync(store.CORE_PATH, 'utf8'));
  const manifest = (core.manifest || []).filter(m => m && m.seasonId && m.compName);
  const yearById = new Map(manifest.map(m => [m.seasonId, yearOf(m.compName)]));
  const nameById = new Map(manifest.map(m => [m.seasonId, m.compName]));

  const latest = new Map();
  const dir = store.SEASONS_DIR;
  if (!fs.existsSync(dir)) die(`${dir} is not in this checkout.`);
  let files = 0, rows = 0;
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('-players.json'))) {
    const sid = f.slice(0, 8);
    const y = yearById.get(sid) || 0;
    if (!y) continue;
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
    catch (e) { log(`  ⚠️ ${f}: ${e.message}`); continue; }
    files++;
    for (const p of (j.players || [])) {
      if (!p || !p.uuid) continue;
      rows++;
      const cur = latest.get(p.uuid);
      if (!cur || y > cur.year) latest.set(p.uuid, { year: y, comp: nameById.get(sid) || '' });
    }
  }
  log(`read ${files} players file(s), ${rows} row(s), ${latest.size} distinct player(s)`);
  if (!latest.size) die('no players were read — is data/seasons/ in the checkout?');

  const buckets = new Map();
  for (const [uuid, v] of latest) {
    if (!buckets.has(v.year)) buckets.set(v.year, []);
    buckets.get(v.year).push(uuid);
  }
  const years = [...buckets.keys()].sort((a, b) => a - b);
  log('');
  log('── population A: the latest season they PLAYED, in our data ──');
  for (const y of years) log(`  ${y} : ${buckets.get(y).length}`);

  // ⚠️ DETERMINISTIC, SORTED BY UUID. A random sample cannot be re-run against
  // the same people, and the first question anyone asks of a surprising result
  // is "run it again".
  const planA = [];
  for (const y of years) {
    for (const uuid of buckets.get(y).sort().slice(0, SAMPLE)) {
      planA.push({ uuid, year: y, comp: latest.get(uuid).comp });
    }
  }

  let seeds = [];
  if (fs.existsSync(SEED_PATH)) {
    try { seeds = (JSON.parse(fs.readFileSync(SEED_PATH, 'utf8')).players) || []; }
    catch (e) { log(`  ⚠️ seed-players.json: ${e.message}`); }
  }
  log('');
  log(`── population B: the seeds currently called NEW TO FOOTBALL — ${seeds.length} ──`);
  if (!seeds.length) log('  ⚠️ none in this checkout; population B will be skipped.');
  const planB = seeds.slice().sort((a, b) => String(a.uuid).localeCompare(String(b.uuid)))
    .slice(0, SEEDS)
    .map(s => ({ uuid: s.uuid, name: s.name || '(unnamed)', club: s.clubName || s.club || '' }));

  log('');
  log(`planned ${planA.length} + ${planB.length} player(s) = ${(planA.length + planB.length) * 2} call(s)`);
  return { planA, planB, years };
}

(async () => {
  const { planA, planB, years } = build();

  // ── A ──────────────────────────────────────────────────────────────────────
  const tally = new Map();
  const get = (y) => {
    if (!tally.has(y)) tally.set(y, { n: 0, withTeams: 0, zero: 0, withStats: 0, failed: 0, oldest: 9999 });
    return tally.get(y);
  };
  let first = 0;
  for (const it of planA) {
    if (first++) await phq.sleep(PACE_MS);
    const t = get(it.year); t.n++;
    const r = await look(it.uuid);
    if (r.err.length && r.teams === null) { t.failed++; log(`  ⚠️ ${it.uuid}: ${r.err.join(' | ')}`); continue; }
    if (r.teams) t.withTeams++; else t.zero++;
    if (r.career) t.withStats++;
    for (const s of r.seasons) if (s.y && s.y < t.oldest) t.oldest = s.y;
    if (!r.teams) {
      log(`  ZERO TEAMS for a player who played ${it.comp}` +
        `  career=${r.career === null ? '?' : r.career}` +
        `  seasons=${r.seasons.length}${r.lio ? `  lastOrg "${r.lio}"` : ''}`);
    }
  }

  log('');
  log('── A: does publicProfileTeams return old teams? ──');
  log('  latest played   asked   teams    ZERO   w/stats  failed   oldest season in STATS');
  for (const y of years) {
    const t = tally.get(y); if (!t) continue;
    log(`  ${String(y).padEnd(14)} ${String(t.n).padStart(5)} ${String(t.withTeams).padStart(7)}` +
      ` ${String(t.zero).padStart(7)} ${String(t.withStats).padStart(9)} ${String(t.failed).padStart(7)}` +
      `   ${t.oldest === 9999 ? '—' : t.oldest}`);
  }

  // ── B ──────────────────────────────────────────────────────────────────────
  let bN = 0, bTeams = 0, bStats = 0, bClean = 0, bFail = 0;
  let oldestSeen = 9999;
  const examples = [];
  if (planB.length) {
    log('');
    log('── B: the seeds, one line each ──');
    for (const it of planB) {
      await phq.sleep(PACE_MS);
      bN++;
      const r = await look(it.uuid);
      if (r.teams === null && r.career === null) { bFail++; log(`  ⚠️ ${it.name}: ${r.err.join(' | ')}`); continue; }
      const hist = (r.teams || 0) > 0 || (r.career || 0) > 0 || r.seasons.length > 0;
      if (r.teams) bTeams++;
      if (r.career || r.seasons.length) bStats++;
      if (!hist) bClean++;
      let oldest = 0;
      for (const s of r.seasons) if (s.y && (!oldest || s.y < oldest)) oldest = s.y;
      if (oldest && oldest < oldestSeen) oldestSeen = oldest;
      log(`  ${hist ? 'HAS HISTORY' : 'clean      '}  ${String(it.name).slice(0, 26).padEnd(26)}` +
        ` teams=${String(r.teams === null ? '?' : r.teams).padStart(2)}` +
        ` career=${String(r.career === null ? '?' : r.career).padStart(4)}` +
        ` seasons=${String(r.seasons.length).padStart(2)}` +
        `${oldest ? ` oldest=${oldest}` : ''}  ${it.club}`);
      if (hist && examples.length < 8) {
        examples.push(`${it.name} — teams ${r.teams}, career ${r.career}, ` +
          `${r.seasons.slice(0, 3).map(s => `${s.n}${s.club ? ' @ ' + s.club : ''}`).join('; ') || 'no named season'}`);
      }
    }
  }

  log('');
  log('── VERDICT ──');
  const anyZeroA = [...tally.values()].some(t => t.zero > 0);
  if (anyZeroA) {
    log('  A: players we KNOW played returned ZERO teams. publicProfileTeams is NOT');
    log('     full history, so zero teams never meant "never played". The year');
    log('     column above shows where it stops.');
  } else {
    log('  A: every sampled player who has played returned at least one team, so on');
    log('     this evidence publicProfileTeams IS full history for the PlayHQ era.');
  }
  if (bN) {
    const pct = Math.round((bN - bClean) / bN * 1000) / 10;
    log(`  B: ${bN - bClean} of ${bN} sampled seeds have a football record — ${pct}%.`);
    log(`     teams: ${bTeams}   statistics: ${bStats}   clean: ${bClean}   failed: ${bFail}`);
    if (oldestSeen !== 9999) log(`     oldest season found on a seed: ${oldestSeen}`);
    if (bStats > bTeams) {
      log('     ⚠️ MORE SEEDS HAVE STATISTICS THAN TEAMS. That is the pre-PlayHQ');
      log('        case: the team records do not exist, the statistics survived the');
      log('        migration, and publicProfileStatistics is the only query that');
      log('        can see them. The gate belongs on statistics, not teams.');
    }
    if (examples.length) { log(''); log('  examples:'); for (const e of examples) log('    ' + e); }
  }
  log('');
  if (phq.logSummary) phq.logSummary();
})().catch(e => { console.error(`FATAL: ${e && e.stack || e}`); process.exit(1); });
