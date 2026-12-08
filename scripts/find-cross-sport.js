#!/usr/bin/env node
// scripts/find-cross-sport.js

// ⚠️ THE VERSION GOES AT THE TOP, visible without scrolling past the comments.
const VERSION = 'find-cross-sport v21 2026-12-09 order-seasons-by-date-not-by-name';

//
// Finds football registrations for children football has never seen, using the
// basketball repo's population as the source of uuids.
// docs/cross_sport_candidates_design.md
//
// THE PREMISE, STATED BY MARK AND NOT IN DOUBT: a PlayHQ person has ONE
// api-namespace profile id, shared across sports. A child in markjovic/stattrack
// who also plays football is the SAME uuid here.
//
// WHY IT FINDS WHAT THE WALK CANNOT. The walk's cohort comes from
// <seasonId>-players.json, which is written from MATCH RECORDS. A child who has
// never played a football game is in no players file, so the walk has no uuid
// for them and never asks. Basketball has the uuid.
//
// ⚠️ TWO MEASURED FACTS THIS RESTS ON, both already in the reference:
//
//   1. `lastInteractedOrganisation` IS TENANT-SCOPED. Asking as `afl` returns
//      FOOTBALL organisations only — a basketball club cannot come back
//      (probe-signings.js v3). So anything that answers here is football.
//
//   2. ZERO TEAMS DATES THE REGISTRATION. lastOrg is the club most recently
//      REGISTERED with. A registration for a season already played would have
//      a DiscoverTeam by now; the next season does not exist yet. So a profile
//      with NO teams and a lastOrg is registered for the season currently open.
//      docs/seed_players_design.md §3.4.
//
// WHAT IT WRITES
//   data/seed-players.json          the hits, in the shape walk v17 reads
//   data/cross-sport-checked.json.gz  uuid -> { at, outcome }, so a miss is not
//                                     re-asked every night
//
// ⚠️ IT DOES NOT TOUCH registrations.json.gz. That file has ONE writer, the
// walk, and store.save-style whole-file writes from two jobs silently revert
// each other. The seed file is the handover.
//
// Env:
//   CS_STATTRACK   path to the stattrack checkout      (default ../stattrack)
//   CS_LIMIT       max profiles to probe this run      (default 4000, 0 = all)
//   CS_RECHECK_DAYS  days before a miss is re-asked    (default 30)
//   CS_POOL_SIZE / CS_GAP_MS / CS_MAX_CALLS            pool, as the walk
//   CS_DRY         'true' writes nothing

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const phq = require('./lib/playhq');
const store = require('./lib/store');

const ROOT = path.resolve(__dirname, '..');
const STATTRACK = path.resolve(ROOT, process.env.CS_STATTRACK || '../stattrack');
// Relative to the checkout. Overridable because the first run proved the
// layout was not what this script assumed.
const INDEX_DIR = String(process.env.CS_INDEX_DIR || 'players/indexes');
// ⚠️ A SPARSE CHECKOUT CHANGES WHAT AN ABSENT FOLDER MEANS. Under a cone
// checkout the rest of the repository is not on disk at all, so a missing
// players/indexes says the CONE is wrong, not that the repo is. Opposite
// diagnoses, opposite fixes — and the tree walk below would otherwise report
// an almost-empty working copy as "the wrong repository".
const SPARSE = /^(1|true|yes)$/i.test(process.env.CS_SPARSE || '');
// ⚠️ A LIKELY AGE, AND WHY THE YOUNGEST ONE. In junior basketball a player
// may play UP an age group but never DOWN, so the youngest grade they
// appeared in during their most recent season is their own age group, or an
// upper bound on it if they only ever played up. It is the best estimate
// available and it is an ESTIMATE — it is written as `likelyAge` and the
// roster marks the row CLUB ONLY, never as a known age.
//
// ⚠️ THE SHARD DOES NOT CARRY IT. players/indexes holds
// {seasonId: [teamId]} and no names, so the age needs a lookup keyed by uuid
// or by team id. CS_AGE_MAP points at a JSON file inside the stattrack
// checkout in one of two shapes, both accepted:
//
//    { "<uuid>": "U12" }                 ← simplest, already reduced
//    { "<uuid>": { "age": "U12" } }
//
// Absent, seeds are written with no age and the roster shows none, which is
// exactly what it does today. Nothing breaks without it.
// ⚠️ WHAT THE SHARD ALREADY HOLDS, CARRIED ACROSS. These children are
// invisible to football — no games, no team, no age — so a roster row for
// them would otherwise be a name and nothing else. The basketball record
// costs nothing to carry: it is already parsed to get the uuid.
//
//   gender   "Boys" / "Girls" — narrows which side they would play in
//   gp, pts  career basketball totals, so "established junior" is visible
//   seasons  how many seasons of history — one season is a beginner
//
// ⚠️ IT IS BASKETBALL AND MUST READ AS BASKETBALL EVERYWHERE IT IS SHOWN.
// The roster already has gp and gl meaning FOOTBALL games and goals; putting
// basketball numbers in those fields would state something false in the one
// place a reader would not think to question.
function basketballOf(v) {
  if (!v || typeof v !== 'object') return null;
  const b = {};
  const g = String(v.gender || '').trim();
  if (g) b.gender = g;
  const bb = (v.sports && (v.sports.Basketball || v.sports.basketball)) || null;
  if (bb && Number(bb.gp)) b.gp = Number(bb.gp);
  if (bb && Number(bb.pts)) b.pts = Number(bb.pts);
  const h = v.history;
  if (h && typeof h === 'object' && !Array.isArray(h)) {
    const n = Object.keys(h).length;
    if (n) b.seasons = n;
  }
  return Object.keys(b).length ? b : null;
}

// ── RESOLVING THE IDS ───────────────────────────────────────────
// `history` is {seasonId: [teamId]} and carries no names, so the season
// label, the team name and the age all come from the same two files:
// data/team-index.json (50 MB) and data/sports-index.json (4.6 MB).
//
// ⚠️ THEIR SHAPES ARE NOT KNOWN TO THIS SCRIPT. Every previous guess about
// this repo's layout has cost a dispatch, so both loaders accept several
// plausible shapes AND print one real entry. If nothing resolves, the sample
// in the log says why on the first run rather than the third.
//
// ⚠️ MEMORY. 50 MB of JSON parses to several hundred MB. Only the two
// fields needed are kept and the parsed object is dropped immediately, so
// what survives is a Map of short strings.
const TEAM_INDEX = String(process.env.CS_TEAM_INDEX || 'data/team-index.json');
const SEASON_INDEX = String(process.env.CS_SEASON_INDEX || 'data/sports-index.json');
const AGE_RE2 = /\bU\s?(\d{1,2})\b/i;
// ⚠️ THE AGE IS NEVER WITHHELD FOR BEING OLD. v15 dropped any age from a
// season more than 450 days back, on the grounds that a bare "U12" chip beside
// a 2027 roster reads as "this child is U12 now". That was true of the chip,
// and the chip is gone: the grade is only ever shown as "U12 in Winter 2024",
// which dates itself and cannot be misread. The cut was withholding 806 real
// ages to solve a problem the display no longer has, so it is gone with it.
// Nothing downstream filters on this value.
// ⚠️ THE AGE IS IN THE GRADE, NOT THE TEAM NAME. Run #9 showed the real
// team-index shape: { "2020": [ {id, n, sid, comp, grade} ] } — keyed by
// YEAR, holding ARRAYS, the name in `n` and the grade in `grade`
// ("Wednesday Open Boys", "Under 14 Boys"). v14 looked for "U14" in the team
// NAME and found 0 of 443,753. Both spellings are accepted, and a grade with
// no junior age in it (Senior, Open, Men's A) yields none rather than a
// wrong one.
const GRADE_AGE_RE = /\bU\s?(\d{1,2})\b|\bUnder[\s-]?(\d{1,2})\b/i;
function ageFromGrade(g) {
  const m = GRADE_AGE_RE.exec(String(g || ''));
  if (!m) return '';
  const n = Number(m[1] || m[2]);
  // A junior age group. 23 is the top of what junior football uses; beyond
  // that it is a senior grade whose name happens to hold a number.
  return (n >= 5 && n <= 23) ? 'U' + n : '';
}

function sampleOf(obj, n) {
  const out = [];
  if (!obj || typeof obj !== 'object') return out;
  const ents = Array.isArray(obj) ? obj.entries() : Object.entries(obj);
  for (const [k, v] of ents) {
    out.push(`${k}: ${JSON.stringify(v).slice(0, 220)}`);
    if (out.length >= n) break;
  }
  return out;
}

// teamId -> { n: name, a: 'U13' }
function loadTeams() {
  const f = path.join(STATTRACK, TEAM_INDEX);
  if (!fs.existsSync(f)) { log(`  team index ${TEAM_INDEX}: NOT in the checkout`); return null; }
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { log(`  \u26a0\ufe0f ${TEAM_INDEX}: ${e.message}`); return null; }
  const root = (j && !Array.isArray(j) && (j.teams || j.index)) || j;
  log(`  team index sample — ${sampleOf(root, 1).join('') || '(empty)'}`);
  const m = new Map();
  const put = (t) => {
    if (!t || typeof t !== 'object') return;
    const id = t.id || t.teamId;
    if (!id) return;
    const name = t.n || t.name || t.teamName || '';
    // The grade carries the age; the name is a nickname ("Daves Ballers").
    const a2 = ageFromGrade(t.grade || t.gradeName || '') || ageFromGrade(name);
    m.set(String(id), { n: String(name || ''), a: a2, g: String(t.grade || '') });
  };
  const eat = (v) => {
    if (Array.isArray(v)) { for (const x of v) put(x); return; }
    if (v && typeof v === 'object') {
      // Either {id: teamObj} or {year: [teamObj]} — both occur, and the
      // second is what this repo actually uses.
      for (const [k, x] of Object.entries(v)) {
        if (Array.isArray(x)) { for (const y of x) put(y); continue; }
        if (x && typeof x === 'object') put(Object.prototype.hasOwnProperty.call(x, 'id') ? x : { ...x, id: k });
      }
    }
  };
  eat(root);
  const withAge = [...m.values()].filter(x => x.a).length;
  log(`  team index: ${m.size} team(s), ${withAge} with a junior age in the grade`);
  if (m.size && !withAge) {
    log('  \u26a0\ufe0f NOT ONE AGE PARSED. The ids loaded, so the shape is right and the');
    log('     GRADE spelling is not. Print a grade from the sample above.');
  }
  return m.size ? m : null;
}

// seasonId -> { n: name, d: a sortable date or year }
function loadSeasons() {
  const f = path.join(STATTRACK, SEASON_INDEX);
  if (!fs.existsSync(f)) { log(`  season index ${SEASON_INDEX}: NOT in the checkout`); return null; }
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { log(`  \u26a0\ufe0f ${SEASON_INDEX}: ${e.message}`); return null; }
  const root = (j && !Array.isArray(j) && (j.seasons || j.index)) || j;
  log(`  season index sample — ${sampleOf(root, 1).join('') || '(empty)'}`);
  const m = new Map();
  const put = (id, v) => {
    if (!id || !v || typeof v !== 'object') return;
    const name = v.name || v.seasonName || v.n || '';
    const d = v.startDate || v.start || v.endDate || v.date || v.year || '';
    if (!name && !d) return;
    m.set(String(id), { n: String(name), d: String(d) });
  };
  if (Array.isArray(root)) for (const x of root) put(x && (x.id || x.seasonId), x);
  else if (root && typeof root === 'object') for (const [k, v] of Object.entries(root)) put(k, v);
  log(`  season index: ${m.size} season(s)`);
  return m.size ? m : null;
}

// ⚠️ "MOST RECENT" WAS DECIDED BY COMPARING SEASON NAMES AS STRINGS, and the
// stattrack season index carries NO DATE — its own sample line is
// {"id":"10107609","name":"Summer 2021/22","grades":[...]}. So `d` is empty
// for every season and the comparison fell through to the name:
//
//     "Winter 2023" > "Summer 2026/27"      because 'W' > 'S'
//     "Winter 2023" > "2026-10-01"          because 'W' > '2'
//
// Every Winter season outranked every Summer season whatever the year, and a
// player in the middle of Summer 2026/27 was shown a grade from Winter 2023.
// Mark spotted it on the dashboard.
//
// ⚠️ THE KEY IS A NUMBER NOW: year * 100 + the month the season STARTS. The
// Victorian basketball calendar is Summer Oct–Mar (named for both years,
// "Summer 2026/27", and keyed on the FIRST — it starts in that one) and
// Winter Apr–Sep. Terms and the other two seasons are placed on the same
// scale. An unrecognised name gets mid-year rather than a position that
// silently wins or silently loses.
const SEASON_MONTH = [
  [/\bsummer\b/i, 10], [/\bspring\b/i, 9], [/\bwinter\b/i, 4], [/\bautumn\b/i, 3],
  [/\bterm\s*1\b/i, 2], [/\bterm\s*2\b/i, 4], [/\bterm\s*3\b/i, 7], [/\bterm\s*4\b/i, 10],
];
function seasonSortKey(s) {
  const name = String((s && s.n) || '');
  const d = String((s && s.d) || '');
  // A real date beats any guess from a name — but only when it IS a date.
  // `d` also falls back to a bare year in loadSeasons, which is not one.
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (iso) return Number(iso[1]) * 100 + Number(iso[2]);
  // ⚠️ THE FIRST YEAR IN THE NAME. "Summer 2026/27" starts in 2026; taking the
  // 27 would file it under year 27 and sort it before everything.
  const ym = /\b(20\d\d)\b/.exec(name) || /\b(20\d\d)\b/.exec(d);
  const year = ym ? Number(ym[1]) : 0;
  if (!year) return 0;
  let month = 6;
  for (const [re, mo] of SEASON_MONTH) { if (re.test(name)) { month = mo; break; } }
  return year * 100 + month;
}

// ⚠️ THE YOUNGEST GRADE OF THE MOST RECENT SEASON. A junior may play UP an
// age group but never DOWN, so the youngest grade they appeared in is their
// own age group or an upper bound on it. Taken from the LATEST season only:
// an age from three years ago is worse than none.
function basketballDetail(v, teams, seasons) {
  const h = v && v.history;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  let best = null;
  for (const sid of Object.keys(h)) {
    const s = seasons && seasons.get(sid);
    const key = seasonSortKey(s);
    // ⚠️ A SEASON THE INDEX DOES NOT KNOW SCORES 0 and must never beat one it
    // does. `>` not `>=`, so the first of two equal keys is kept and the
    // result does not depend on object key order.
    if (!best || key > best.key) best = { sid, key, s };
  }
  if (best && !best.key) return null;
  if (!best) return null;
  const ids = Array.isArray(h[best.sid]) ? h[best.sid] : [];
  let age = '', lowest = 99, names = [];
  for (const tid of ids) {
    const t = teams && teams.get(String(tid));
    if (!t) continue;
    if (t.n) names.push(t.n);
    const num = t.a ? Number(t.a.slice(1)) : 0;
    if (num && num < lowest) { lowest = num; age = t.a; }
  }
  const out = {};
  if (age) out.age = age;
  if (best.s && best.s.n) out.season = best.s.n;
  if (names.length) out.team = names[0];
  return Object.keys(out).length ? out : null;
}

const AGE_MAP_PATH = String(process.env.CS_AGE_MAP || '').trim();
const AGE_RE = /\bU\s?(\d{1,2})\b/i;
function readAgeMap() {
  if (!AGE_MAP_PATH) return null;
  const f = path.join(STATTRACK, AGE_MAP_PATH);
  if (!fs.existsSync(f)) {
    log(`  \u26a0\ufe0f CS_AGE_MAP ${AGE_MAP_PATH} is not in the checkout — seeds will have`);
    log('     no age. Widen the sparse cone or correct the path.');
    return null;
  }
  let j;
  try { j = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { log(`  \u26a0\ufe0f ${AGE_MAP_PATH}: ${e.message} — seeds will have no age.`); return null; }
  const m = new Map();
  for (const [u, v] of Object.entries(j || {})) {
    const raw = typeof v === 'string' ? v : (v && (v.age || v.likelyAge || v.grade));
    const hit = AGE_RE.exec(String(raw || ''));
    if (hit) m.set(u, 'U' + hit[1]);
  }
  log(`  age map ${AGE_MAP_PATH}: ${m.size} uuid(s) with a usable age of ${Object.keys(j || {}).length} entries`);
  return m;
}
const SEED_PATH = path.join(ROOT, 'data', 'seed-players.json');
const CHECKED_PATH = path.join(ROOT, 'data', 'cross-sport-checked.json.gz');
const REG_PATH = path.join(ROOT, 'data', 'registrations.json.gz');

// ⚠️ THE TIME BUDGET GOVERNS, NOT A COUNT. 40000 was the walk's nightly
// shape copied across without checking what actually limits this job, and it
// turned a two-run exercise into "ten nights". The real ceilings are:
//
//   • GitHub hosted runners hard-stop a job at 6 HOURS. Nothing raises it.
//   • The WAF pacing. 8 sessions at an 800ms gap is 593 calls/min; 16
//     sessions is tested and is the sanctioned ceiling for a deliberate
//     backfill (walk-registrations.yml), about 1,190/min.
//
// 407,481 candidates is 11.5 h at 8 sessions and 5.7 h at 16 — the second
// fits inside the job ceiling with almost no margin, so this is a two-run
// job, not a ten-night one. LIMIT now defaults to 0, meaning every due
// candidate; the budget stops the run and the unreached are left UNSTAMPED so
// they come first next time. The plan is ranked, so each run takes the best
// of what is left.
const LIMIT = Math.max(0, Number(process.env.CS_LIMIT || 0));
// Default 300 min, inside the 6 h ceiling with room for checkout and commit.
const TIME_BUDGET_MS = Math.max(1, Number(process.env.CS_TIME_BUDGET_MIN || 300)) * 60000;
// ⚠️ ONE RECHECK CLOCK FOR EVERY OUTCOME RE-RUNS THE WHOLE SWEEP MONTHLY.
// The pool was stamped 407,481 deep on 2026-12-07; at a flat 30 days all of
// it falls due in early January and the weekly job grinds 11.5 hours of calls
// again to re-ask people whose answer is not going to have changed.
//
// The outcomes are not equally likely to change:
//
//   none       a football profile with NO club. They could register tomorrow.
//              This is the one worth asking again often.
//   has-teams  already plays football somewhere — not a first-timer at all,
//              and the walk covers them if they are ever in our data.
//   no-profile nothing on the afl tenant. A spectator-namespace id or no
//              football presence; it does not change month to month.
//
// Measured 2026-12-07 over the full sweep: 'none' was about 74% of answers,
// 'has-teams' 19%, 'no-profile' 7%. Tiering turns a monthly 400k re-sweep
// into a monthly ~300k one and a quarterly remainder.
const RECHECK_DAYS = Math.max(1, Number(process.env.CS_RECHECK_DAYS || 30));
const RECHECK_BY_OUTCOME = {
  none: Math.max(1, Number(process.env.CS_RECHECK_NONE || RECHECK_DAYS)),
  'has-teams': Math.max(1, Number(process.env.CS_RECHECK_HAS_TEAMS || 90)),
  'no-profile': Math.max(1, Number(process.env.CS_RECHECK_NO_PROFILE || 180)),
};
const recheckFor = (outcome) =>
  RECHECK_BY_OUTCOME[outcome] || RECHECK_DAYS;
const POOL_SIZE = Math.max(1, Number(process.env.CS_POOL_SIZE || 8));
const GAP_MS = Math.max(1, Number(process.env.CS_GAP_MS || 800));
const MAX_CALLS = Math.max(1, Number(process.env.CS_MAX_CALLS || 300));
const DRY = /^(1|true|yes)$/i.test(process.env.CS_DRY || '');
// ⚠️ A HIT OUTSIDE THE FIVE TRACKED COMPETITIONS IS REAL AND USELESS HERE.
// Run #3 measured it: of 15 hits in 300 probes, 10 named an organisation not
// in core.json — Mornington, Hawthorn AFC, SMJFL and NFNL clubs. Seeding them
// means walking those children every night for ever to watch a competition
// this dashboard does not hold. Tracked clubs only, unless asked otherwise;
// the rest are counted and named so nothing is hidden.
const SEED_UNTRACKED = /^(1|true|yes)$/i.test(process.env.CS_SEED_UNTRACKED || '');
// ⚠️ CATCHMENT MODE MAKES NO PLAYHQ CALLS AT ALL. Run #4 showed the shard
// values carry `sports` and `history`, so the question "which basketball
// associations actually produce players in our five competitions" can be
// answered from the two repos alone — by tallying those fields for the 36,250
// uuids ALREADY KNOWN to football against the rest, and reading the lift.
// That is a measurement of where the overlap comes from, not a guess about
// where a child will register. Free to run, so run it before spending nights.
const MODE = String(process.env.CS_MODE || 'probe').toLowerCase();
const RANK = !/^(0|false|no)$/i.test(process.env.CS_RANK || 'true');
const FIELDS = String(process.env.CS_FIELDS || 'history,sports')
  .split(',').map(x => x.trim()).filter(Boolean);

const log = (...a) => console.log(...a);
const die = (m, c = 1) => { console.error(`FATAL: ${m}`); process.exit(c); };
const NOW = new Date().toISOString();
const TODAY = NOW.slice(0, 10);
const addDays = (iso, n) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ''));
  if (!m) return '';
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + n)).toISOString().slice(0, 10);
};

const Q = `query PublicProfileTeams($profileID: ID!) {
  publicProfileTeams(profileID: $profileID) {
    ... on DiscoverTeam {
      id
      name
      season { id name startDate endDate status { value } competition { id name } }
      organisation { id name }
    }
  }
  publicProfile(profileID: $profileID) {
    id
    lastInteractedOrganisation { id name }
  }
}`;

// ── stattrack's uuids ───────────────────────────────────────────────────────
// ⚠️ THE INDEX SHAPE IS NOT ASSUMED. build-search-index.js says "source uuid
// always comes from players/indexes/{shard}.json keys", but this script cannot
// see that repo while it is being written, so both shapes are accepted and the
// one actually found is LOGGED. A silent zero here would look exactly like
// "basketball and football share no ids", which is the conclusion this whole
// exercise exists to test — the most expensive possible thing to get wrong.
// ⚠️ WHEN THE PATH IS WRONG, SAY WHERE THE DATA ACTUALLY IS. v1 died with
// "players/indexes does not exist" and nothing else, which is true and
// useless: the checkout had succeeded, the repo was simply the wrong one of
// the pair. One run should locate the shards, not just report their absence.
// Run #1, 2026-12-06, cost a dispatch to learn one path was wrong.
function describeCheckout() {
  log('');
  log(`── what IS in ${STATTRACK} ──`);
  let top = [];
  try { top = fs.readdirSync(STATTRACK, { withFileTypes: true }); }
  catch (e) { log(`  cannot read it at all: ${e.message}`); return; }
  if (!top.length) { log('  EMPTY — the checkout step did not put anything here.'); return; }
  for (const d of top.slice(0, 40)) log(`  ${d.isDirectory() ? 'dir ' : 'file'}  ${d.name}`);
  // Any directory holding a pile of .json files is a candidate shard folder,
  // whatever it is called.
  const found = [];
  const walk = (rel, depth) => {
    if (depth > 3 || found.length > 25) return;
    let ents;
    try { ents = fs.readdirSync(path.join(STATTRACK, rel), { withFileTypes: true }); }
    catch (e) { return; }
    const jsons = ents.filter(e => e.isFile() && e.name.endsWith('.json')).length;
    if (jsons >= 5) found.push({ rel: rel || '.', jsons });
    for (const e of ents) {
      if (!e.isDirectory() || e.name === '.git' || e.name === 'node_modules') continue;
      walk(rel ? path.join(rel, e.name) : e.name, depth + 1);
    }
  };
  walk('', 0);
  log('');
  if (found.length) {
    log('  directories holding 5+ .json files, to depth 3 — the shards are');
    log('  probably one of these. Re-run with CS_INDEX_DIR set to it:');
    for (const f of found.sort((a, b) => b.jsons - a.jsons).slice(0, 15)) {
      log(`    ${String(f.jsons).padStart(6)} json  ${f.rel}`);
    }
  } else if (SPARSE) {
    log('  NO directory here holds 5+ .json files — BUT THIS CHECKOUT IS SPARSE,');
    log('  so almost nothing is on disk by design. The cone asked for was');
    log(`  "${INDEX_DIR}" and it did not materialise, which means the PATH is`);
    log('  wrong, NOT the repository. Do not go looking at the other repo on');
    log('  the strength of this listing — it would look identical either way.');
    log('  Find the real path on GitHub, then set the `index_dir` input.');
  } else {
    log('  NO directory here holds 5+ .json files. This is very likely the');
    log('  wrong repository of the pair — REPO_MANIFEST.md is canonical for');
    log('  markjovic/sports-players-stats AND markjovic/stattrack, and');
    log('  players/indexes is written by nightly-crawl.js. Set the workflow\'s');
    log('  `repo` input to the other one.');
  }
}

// Returns uuid -> value when `withValues`, else a Set of uuids. The probe path
// only ever needed the keys; catchment mode needs what is beside them.
function readStattrackUuids(withValues) {
  const dir = path.join(STATTRACK, INDEX_DIR);
  if (!fs.existsSync(dir)) {
    describeCheckout();
    die(`\n${dir} does not exist. The checkout itself may be fine — see above ` +
      `for what is actually in it. Set the workflow's \`repo\` or \`index_dir\` input.`);
  }
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
  if (!files.length) { describeCheckout(); die(`${dir} exists but holds no .json shard`); }
  const uuids = withValues ? new Map() : new Set();
  let fromKeys = 0, fromArray = 0, unreadable = 0;
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
    catch (e) { unreadable++; console.error(`  ⚠️ ${f}: ${e.message}`); continue; }
    if (Array.isArray(j)) {
      for (const x of j) {
        const u = typeof x === 'string' ? x : (x && (x.uuid || x.id));
        if (u) { withValues ? uuids.set(String(u), x) : uuids.add(String(u)); fromArray++; }
      }
    } else if (j && typeof j === 'object') {
      for (const k of Object.keys(j)) { withValues ? uuids.set(k, j[k]) : uuids.add(k); fromKeys++; }
    }
  }
  // ⚠️ 407,481 CANDIDATES IS 11+ HOURS OF CALLS. Whether that can be
  // narrowed depends on what the shard VALUES hold, which this script has
  // never looked at — it reads keys. One sample's field names cost nothing
  // and decide whether a prioritised pass is possible at all.
  try {
    const f0 = path.join(dir, files[0]);
    const j0 = JSON.parse(fs.readFileSync(f0, 'utf8'));
    if (j0 && !Array.isArray(j0)) {
      const k0 = Object.keys(j0)[0];
      const v0 = j0[k0];
      log(`  shard sample ${files[0]} — value fields: ` +
        (v0 && typeof v0 === 'object' ? JSON.stringify(Object.keys(v0)) : JSON.stringify(v0)));
    }
  } catch (e) { log(`  (could not sample a shard: ${e.message})`); }

  log(`stattrack: ${files.length} shard(s), ${uuids.size} distinct uuid(s) ` +
    `(${fromKeys} from object keys, ${fromArray} from arrays, ${unreadable} unreadable)`);
  if (!uuids.size) {
    die('read zero uuids out of the stattrack index. NOT a finding about shared ' +
      'ids — the shard shape is not one this script recognises. Print one shard ' +
      'and fix readStattrackUuids() before drawing any conclusion.');
  }
  return uuids;
}

// ── who football already knows ──────────────────────────────────────────────
// Both halves, because they answer different questions: the walk file is who we
// have ASKED about, the players files are who has PLAYED. A uuid in either is
// not a candidate.
function readKnown() {
  const known = new Set();
  let fromWalk = 0, fromPlayers = 0;
  if (fs.existsSync(REG_PATH)) {
    try {
      const reg = JSON.parse(zlib.gunzipSync(fs.readFileSync(REG_PATH)).toString('utf8'));
      for (const u of Object.keys(reg.players || {})) { known.add(u); fromWalk++; }
    } catch (e) { console.error(`  ⚠️ ${path.basename(REG_PATH)}: ${e.message}`); }
  } else {
    log(`  ⚠️ ${path.basename(REG_PATH)} is missing — "already known" counts only played players`);
  }
  const dir = store.SEASONS_DIR;
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('-players.json'))) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const p of (j.players || [])) if (p && p.uuid) { known.add(p.uuid); fromPlayers++; }
      } catch (e) { console.error(`  ⚠️ ${f}: ${e.message}`); }
    }
  }
  log(`football already knows ${known.size} uuid(s) (${fromWalk} walked, ${fromPlayers} player rows)`);
  return known;
}

function readChecked() {
  if (!fs.existsSync(CHECKED_PATH)) return {};
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(CHECKED_PATH)).toString('utf8')).checked || {}; }
  catch (e) { console.error(`  ⚠️ ${path.basename(CHECKED_PATH)}: ${e.message} — starting fresh`); return {}; }
}

function readSeeds() {
  if (!fs.existsSync(SEED_PATH)) return [];
  try { return JSON.parse(fs.readFileSync(SEED_PATH, 'utf8')).players || []; }
  catch (e) { console.error(`  ⚠️ ${path.basename(SEED_PATH)}: ${e.message} — starting fresh`); return []; }
}

// ── CATCHMENT ───────────────────────────────────────────────────────────
// ⚠️ THE SHAPE OF `history` IS NOT KNOWN TO THIS SCRIPT. It was named by one
// sample line and nothing more, so rather than assume a structure this walks
// the value and collects every string it finds under the fields that could
// hold an association, to a shallow depth. A wrong guess about the shape
// would produce an empty table that reads as "no signal", which is the
// expensive mistake — so two whole sample values are printed first, with the
// child's name removed, and the tally is only as good as what they show.
// ⚠️ IN A MAP, THE KEY IS THE LABEL. v6 walked objects by recursing into
// their VALUES and never collected the keys, so `history` — which run #5
// showed is {seasonId: [teamId]} — contributed only TEAM ids. 384,191
// distinct labels, one of them over 200 players, and the table read as "no
// signal". It was the extractor, not the data: the season ids, which are the
// grouping worth having, were never looked at.
//
// Keys are taken at the TOP LEVEL of each field only. One level down they
// stop being groupings and become field names — `sports.Basketball` is a
// label, the `gp` and `pts` inside it are not, and v7 put both in the table.
function labelsOf(v, fields) {
  const out = new Set();
  const add = (s, prefix) => {
    const t = String(s || '').trim();
    if (t && t.length < 80) out.add(prefix ? `${prefix}:${t}` : t);
  };
  const visit = (x, depth, prefix) => {
    if (x == null || depth > 3) return;
    if (typeof x === 'string') { add(x, prefix); return; }
    if (Array.isArray(x)) { for (const y of x) visit(y, depth + 1, prefix); return; }
    if (typeof x !== 'object') return;
    for (const k of Object.keys(x)) {
      if (depth === 0) add(k, prefix);
      visit(x[k], depth + 1, prefix);
    }
  };
  for (const f of fields) {
    if (v && Object.prototype.hasOwnProperty.call(v, f)) visit(v[f], 0, f);
  }
  return out;
}

function redact(v) {
  if (!v || typeof v !== 'object') return v;
  const c = JSON.parse(JSON.stringify(v));
  if ('name' in c) c.name = '<redacted>';
  return c;
}

// Label statistics over the whole population: how often a label's players are
// known to football, against the base rate. Used by catchment mode to report
// and by probe mode to ORDER THE PLAN.
function labelStats(all, known, fields, floor) {
  const inBoth = new Map(), inAll = new Map();
  let bothN = 0, allN = 0, noLabel = 0;
  const labelsFor = new Map();
  for (const [u, v] of all) {
    const labs = labelsOf(v, fields);
    if (!labs.size) { noLabel++; continue; }
    labelsFor.set(u, labs);
    allN++;
    const both = known.has(u);
    if (both) bothN++;
    for (const s of labs) {
      inAll.set(s, (inAll.get(s) || 0) + 1);
      if (both) inBoth.set(s, (inBoth.get(s) || 0) + 1);
    }
  }
  const base = allN ? bothN / allN : 0;
  const lift = new Map();
  for (const [s, n] of inAll) {
    if (n < floor || !base) continue;
    lift.set(s, ((inBoth.get(s) || 0) / n) / base);
  }
  return { inBoth, inAll, bothN, allN, noLabel, base, lift, labelsFor };
}


// ── ENRICH ───────────────────────────────────────────────────────────
// ⚠️ NO PLAYHQ CALL. The 5,489 seeds already found need their basketball
// detail attached, and none of it comes from PlayHQ — it is all in the
// stattrack index. Re-probing them is not merely wasteful, it is IMPOSSIBLE:
// a `registered` outcome is never re-probed by design, so a recheck_days=1
// run re-asks 300,000 known misses and never touches a single seed. That
// instruction was given and cost a 6,000-call run on 2026-12-08.
// ⚠️ ZERO TEAMS NEVER MEANT "NEVER PLAYED". Measured 2026-12-08 by
// probe-seed-history v2 over 40 seeds and 60 known-played players:
//
//   - 4 of 60 players we KNOW played returned ZERO teams, one of them from
//     2026. publicProfileTeams is not full history.
//   - 33 of 40 seeds (82.5%) have a football record. Every one of them was
//     invisible to the teams query and visible in publicProfileStatistics.
//   - careerStatistics.totalStatistics.count was 0 on ALL FORTY. It is not a
//     usable signal and nothing should gate on it.
//   - seasonStatistics[].statistics[].season.name IS populated, back to 2002.
//
// So the only query that can see a player's past is publicProfileStatistics,
// and the only field in it worth reading is the season NAME. That is what this
// mode collects, onto `phqSeasons` on each seed.
//
// ⚠️ IT RECORDS, IT DOES NOT DECIDE. build-transfers applies the rule, from
// this evidence, on every run. A seed held back today because it has a 2019
// season is re-judged tomorrow from the same field, and the moment a player
// turns up with an open-season registration the rule lets them through with no
// re-seed and no manual step. Deciding here would freeze the verdict into a
// file nobody re-reads — which is exactly what `checked` already does, and why
// a seed stamped `registered` is never probed again.
const Q_STATS = `query publicProfileStatistics($profileID: ID!) {
  publicProfileStatistics(profileID: $profileID) {
    seasonStatistics {
      name
      statistics {
        season { id name startDate }
        club { id name }
      }
    }
  }
}`;

// ⚠️ THE YEAR COMES FROM THE SEASON NAME, NEVER FROM startDate — an AFL 2026
// season starts 2025-10-01.
const seasonYear = (name) => {
  const m = /\b(20\d\d)\b/.exec(String(name || ''));
  return m ? Number(m[1]) : 0;
};

async function verify() {
  log('VERIFY MODE — one publicProfileStatistics call per seed. Seeds are');
  log('re-read from data/seed-players.json and `phqSeasons` is rewritten on each.');
  if (!fs.existsSync(SEED_PATH)) die(`${SEED_PATH} does not exist — nothing to verify.`);
  let file;
  try { file = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8')); }
  catch (e) { die(`seed-players.json: ${e.message}`); }
  const seeds = (file && file.players) || [];
  if (!seeds.length) { log('seed-players.json holds no players.'); process.exit(2); }

  const pool = phq.createPool({
    size: POOL_SIZE, gapMs: GAP_MS, maxCalls: MAX_CALLS, maxAgeMs: 15 * 60 * 1000,
  });
  const perMin = Math.round((60000 / GAP_MS) * POOL_SIZE);
  log(`  ${seeds.length} seed(s)   ${POOL_SIZE} session(s) at ${GAP_MS}ms — about ${perMin}/min`);
  log(`  estimated ${Math.ceil(seeds.length / perMin)} minute(s)`);

  const byUuid = new Map(seeds.map(x => [x.uuid, x]));
  const plan = seeds.map(x => x.uuid).sort();
  let answered = 0, errored = 0, noBlock = 0, notReached = 0;
  let clean = 0, hasPast = 0;
  const startedAt = Date.now();
  let stoppedForTime = false;
  const errorSamples = [];

  const result = await pool.each(plan, async (uuid, call) => {
    if (stoppedForTime || Date.now() - startedAt > TIME_BUDGET_MS) {
      stoppedForTime = true; notReached++; return;
    }
    let json;
    try { json = await call(Q_STATS, { profileID: uuid }, 'publicProfileStatistics'); }
    catch (e) {
      errored++;
      if (errorSamples.length < 5) errorSamples.push(`${uuid}: ${String(e.message).slice(0, 140)}`);
      return;
    }
    if (json.errors && json.errors.length) {
      errored++;
      if (errorSamples.length < 5) errorSamples.push(`${uuid}: ${String(json.errors[0].message || '').slice(0, 140)}`);
      return;   // not stamped: an errored call has answered nothing
    }
    const blk = json?.data?.publicProfileStatistics || null;
    const s2 = byUuid.get(uuid);
    if (!s2) return;
    if (!blk) { noBlock++; }
    const years = [];
    // ⚠️ v19 KEPT THE YEARS AND THREW THE REST AWAY. The season NAME and the
    // CLUB are in the same response, and they are the only thing that can say
    // WHICH competition a player has registered in when that season is not in
    // our manifest. 91 seeds with perfect open-season evidence were dropped as
    // "that competition has no open season" and nothing could say which
    // competition, because the answer had already been discarded.
    //
    // Only the LATEST is kept: one small object per seed rather than a list
    // that would treble the file, and for the seeds this matters to — the ones
    // whose only season is the open one — latest and only are the same thing.
    let latest = null;
    for (const g of ((blk && blk.seasonStatistics) || [])) {
      for (const st of (g.statistics || [])) {
        const nm = st.season && st.season.name;
        const y = seasonYear(nm);
        if (!y) continue;
        years.push(y);
        if (!latest || y > latest.y) {
          latest = { y, name: String(nm || ''), club: String((st.club && st.club.name) || '') };
        }
      }
    }
    const uniq = [...new Set(years)].sort((a, b) => a - b);
    // ⚠️ WRITTEN EVEN WHEN EMPTY, and that is the point. An absent field means
    // "never asked"; an empty array means "asked, and PlayHQ holds nothing".
    // build-transfers treats those two as different, because one of them is a
    // player it may safely call new and the other is a player it knows nothing
    // about yet.
    s2.phqSeasons = uniq;
    // ⚠️ THE CLUB NAME HERE IS PlayHQ's OWN, and it carries the league in
    // brackets — "Mornington Junior Football Club (Frankston and District
    // Junior Football League)". That is a better source for the destination
    // club than lastInteractedOrganisation, which carries no season at all.
    if (latest) s2.phqLatest = latest; else delete s2.phqLatest;
    s2.phqCheckedAt = TODAY;
    answered++;
    if (uniq.length) hasPast++; else clean++;
  });

  log('');
  log('── verify ──');
  log(`  seeds in the file            : ${seeds.length}`);
  log(`  answered                     : ${answered}`);
  log(`  no statistics block at all   : ${noBlock}`);
  log(`  errored (not stamped)        : ${errored}`);
  log(`  not reached (time budget)    : ${notReached}`);
  log(`  NO season of any kind        : ${clean}`);
  log(`  at least one season on record: ${hasPast}`);
  if (errorSamples.length) { log('  error samples:'); for (const e of errorSamples) log('    ' + e); }

  // The distribution that decides how many survive the gate.
  const byOldest = new Map();
  for (const x of seeds) {
    if (!Array.isArray(x.phqSeasons) || !x.phqSeasons.length) continue;
    const y = x.phqSeasons[0];
    byOldest.set(y, (byOldest.get(y) || 0) + 1);
  }
  if (byOldest.size) {
    log('');
    log('  oldest season on record, by year:');
    for (const y of [...byOldest.keys()].sort((a, b) => a - b)) {
      log(`    ${y} : ${byOldest.get(y)}`);
    }
  }

  // ⚠️ WHO ARE THE OPEN-SEASON-ONLY SEEDS REGISTERING WITH? This is the table
  // that was missing. A seed whose ONLY season is the newest one on record is
  // a confirmed registration and nothing before it; naming the club says which
  // competition, and therefore whether our manifest is missing a season.
  const newest = Math.max(0, ...[...byOldest.keys()]);
  const onlyOpen = seeds.filter(x => Array.isArray(x.phqSeasons) && x.phqSeasons.length
    && x.phqSeasons[0] >= newest);
  if (onlyOpen.length) {
    log('');
    log(`  ${onlyOpen.length} seed(s) have NO season before ${newest}. Their club, as PlayHQ`);
    log('  names it — the bracketed league is the competition they have registered in:');
    const byClub = new Map();
    for (const x of onlyOpen) {
      const k = (x.phqLatest && x.phqLatest.club) || '(club not named in the statistics)';
      byClub.set(k, (byClub.get(k) || 0) + 1);
    }
    for (const [k, n] of [...byClub.entries()].sort((a, b) => b[1] - a[1])) {
      log(`    ${String(n).padStart(4)}  ${k}`);
    }
  }
  if (result && result.blocks) log(`  blocks: ${result.blocks}`);
  if (DRY) { log(''); log('DRY RUN — seed-players.json is unchanged.'); process.exit(2); }
  if (!answered) { log(''); log('Nothing was answered — refusing to write.'); process.exit(3); }
  file.players = seeds.sort((a, b) => a.uuid.localeCompare(b.uuid));
  fs.writeFileSync(SEED_PATH, JSON.stringify(file, null, 2) + '\n');
  log('');
  log(`Wrote data/seed-players.json — ${answered} seed(s) carry phqSeasons`);
  if (phq.logSummary) phq.logSummary();
  process.exit(0);
}

async function enrich() {
  log('ENRICH MODE — no PlayHQ call is made. Seeds are re-read from the index.');
  if (!fs.existsSync(SEED_PATH)) die(`${SEED_PATH} does not exist — nothing to enrich.`);
  let file;
  try { file = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8')); }
  catch (e) { die(`seed-players.json: ${e.message}`); }
  const seeds = (file && file.players) || [];
  if (!seeds.length) { log('seed-players.json holds no players.'); process.exit(2); }

  const all = readStattrackUuids(true);
  log('');
  log('── resolving ids to names ──');
  const teamIdx = loadTeams();
  const seasonIdx = loadSeasons();

  let changed = 0, noShard = 0;
  let gotAge = 0, gotSeason = 0, gotTeam = 0, gotBall = 0, gotName = 0;
  for (const s of seeds) {
    if (!s || !s.uuid) continue;
    const v = all.get(s.uuid);
    if (!v) { noShard++; continue; }
    const before = JSON.stringify(s);
    const bb = basketballOf(v);
    const d = basketballDetail(v, teamIdx, seasonIdx) || {};
    // ⚠️ THE NAME FIRST. Seeds written before v17 have none at all, and
    // build-transfers falls back to `s.name`, so filling it here is the whole
    // fix — no walk and no PlayHQ call needed.
    if (v.name && s.name !== v.name) { s.name = v.name; gotName++; }
    if (bb) { s.bball = bb; gotBall++; }
    if (d.age) { s.likelyAge = d.age; gotAge++; }
    if (d.season) { s.bbSeason = d.season; gotSeason++; }
    if (d.team) { s.bbTeam = d.team; gotTeam++; }
    if (JSON.stringify(s) !== before) changed++;
  }

  log('');
  log('── enrich ──');
  log(`  seeds in the file            : ${seeds.length}`);
  log(`  not in the stattrack index   : ${noShard}`);
  log(`  changed                      : ${changed}`);
  log(`  name filled in from the shard: ${gotName}`);
  log(`  basketball totals            : ${gotBall}`);
  log(`  grade from the latest season : ${gotAge}`);
  log(`  season label                 : ${gotSeason}`);
  log(`  team name                    : ${gotTeam}`);
  if (DRY) { log(''); log('DRY RUN — seed-players.json is unchanged.'); process.exit(2); }
  if (!changed) { log(''); log('Nothing changed.'); process.exit(2); }
  file.players = seeds.sort((a, b) => a.uuid.localeCompare(b.uuid));
  fs.writeFileSync(SEED_PATH, JSON.stringify(file, null, 2) + '\n');
  log('');
  log(`Wrote data/seed-players.json — ${changed} seed(s) updated`);
  process.exit(0);
}


async function catchment() {
  log('CATCHMENT MODE — no PlayHQ call is made.');
  const all = readStattrackUuids(true);
  const known = readKnown();
  log(`fields inspected: ${JSON.stringify(FIELDS)}  (override with CS_FIELDS)`);

  log('');
  log('── two sample values, names removed ──');
  let shown = 0;
  for (const [u, v] of all) {
    if (shown >= 2) break;
    if (!known.has(u)) continue;
    log(`  ${u}: ${JSON.stringify(redact(v)).slice(0, 700)}`);
    shown++;
  }
  if (!shown) log('  (none of the sampled uuids is known to football)');

  // ⚠️ THE SHARD VALUES ARE NOT UNIFORM. Run #8's second sample held only
  // `name` and `history` — no gender, no sports, no uuid field. Everything
  // carried onto a CLUB ONLY row comes from those fields, so a player
  // missing them shows a blank BBALL line. How many is a fact worth having
  // BEFORE looking at the page and reading blanks as a bug.
  let hasGender = 0, hasSports = 0, hasHistory = 0, hasNothing = 0;
  for (const v of all.values()) {
    const g = v && v.gender;
    const sp = v && v.sports && (v.sports.Basketball || v.sports.basketball);
    const h = v && v.history && typeof v.history === 'object';
    if (g) hasGender++;
    if (sp) hasSports++;
    if (h) hasHistory++;
    if (!g && !sp && !h) hasNothing++;
  }
  const pc = (n) => all.size ? (n / all.size * 100).toFixed(1) + '%' : '0%';
  log('');
  log('── what the shard actually carries ──');
  log(`  values in total    : ${all.size}`);
  log(`  with gender        : ${hasGender}  (${pc(hasGender)})`);
  log(`  with basketball    : ${hasSports}  (${pc(hasSports)})`);
  log(`  with history       : ${hasHistory}  (${pc(hasHistory)})`);
  log(`  with none of those : ${hasNothing}  (${pc(hasNothing)})`);
  log('  A CLUB ONLY row shows a BBALL line only where gender or basketball');
  log('  totals exist. Blanks on the page are this, not a fault.');

  const FLOOR = Math.max(1, Number(process.env.CS_LABEL_FLOOR || 200));
  const st = labelStats(all, known, FIELDS, FLOOR);
  const { inBoth, inAll, bothN, allN, noLabel, base } = st;
  log(`  base rate (any label)           : ${(base * 100).toFixed(2)}%`);
  log('');
  log('  labels by FOOTBALL YIELD — how much likelier a player carrying this');
  log('  label is to be known to football than the population average.');
  log('  Only labels on 200+ players, so a lift of 9x on nine people cannot');
  log('  lead the table.');
  log('');
  log(`  ${'both'.padStart(7)} ${'total'.padStart(8)} ${'rate'.padStart(7)} ${'lift'.padStart(6)}  label`);
  const rows = [];
  for (const [s, n] of inAll) {
    if (n < 200) continue;
    const b = inBoth.get(s) || 0;
    rows.push({ s, n, b, rate: b / n, lift: (b / n) / base });
  }
  rows.sort((x, y) => y.lift - x.lift || y.n - x.n);
  for (const r of rows.slice(0, 30)) {
    log(`  ${String(r.b).padStart(7)} ${String(r.n).padStart(8)} ` +
      `${(r.rate * 100).toFixed(1).padStart(6)}% ${r.lift.toFixed(2).padStart(5)}x  ${r.s}`);
  }
  log('');
  log(`  ${rows.length} label(s) over the 200-player floor, of ${inAll.size} seen.`);
  log('  ⚠️ A HIGH LIFT IS NOT A PREDICTION ABOUT ONE CHILD. It says this');
  log('     label\'s players have historically turned up in our competitions');
  log('     more often, which is what makes it worth probing them first.');
  process.exit(2);
}


(async () => {
  log(`=== ${VERSION} (playhq ${phq.LIB_VERSION}, store ${store.STORE_VERSION}) ===`);
  if (MODE === 'catchment') { await catchment(); return; }
  if (MODE === 'enrich') { await enrich(); return; }
  if (MODE === 'verify') { await verify(); return; }
  log(`source: ${STATTRACK}   index: ${INDEX_DIR}${SPARSE ? ' (sparse)' : ''}` +
    `   limit ${LIMIT || 'none'}   recheck after ${RECHECK_DAYS}d` +
    (DRY ? '   DRY RUN — nothing written' : ''));

  const core = JSON.parse(fs.readFileSync(store.CORE_PATH, 'utf8'));
  const clubs = core.clubs || {};
  const clubName = (id) => (clubs[id] && (clubs[id].name || clubs[id])) || null;

  const all = readStattrackUuids(true);
  const known = readKnown();

  // ⚠️ THE INTERSECTION IS THE PREMISE, MEASURED. If almost none of
  // basketball's population is known to football, the ids are not shared and
  // every probe below is wasted. It is printed before a single call is made.
  let overlap = 0;
  for (const u of all.keys()) if (known.has(u)) overlap++;
  const pct = all.size ? Math.round((overlap / all.size) * 1000) / 10 : 0;
  log('');
  log('── the premise ──');
  log(`  basketball uuids            : ${all.size}`);
  log(`  already known to football   : ${overlap}  (${pct}%)`);
  log(`  remainder (candidates)      : ${all.size - overlap}`);
  if (!overlap) {
    log('  ⚠️ ZERO OVERLAP. Either the two repos are not keyed on the same');
    log('     person-id, or the stattrack ids read here are unfolded spectator');
    log('     ids. Probing the remainder would be 100% waste. Stopping.');
    process.exit(2);
  }

  const checked = readChecked();
  const dueCounts = new Map();
  const candidates = [];
  let skippedRecent = 0;
  for (const u of all.keys()) {
    if (known.has(u)) continue;
    const c = checked[u];
    // A HIT is never re-probed here — the walk owns them once they are seeded.
    if (c && c.outcome === 'registered') continue;
    if (c && c.at) {
      const cutoff = addDays(TODAY, -recheckFor(c.outcome));
      if (c.at.slice(0, 10) > cutoff) {
        skippedRecent++;
        dueCounts.set(c.outcome || '(none)', (dueCounts.get(c.outcome || '(none)') || 0) + 1);
        continue;
      }
    }
    candidates.push(u);
  }
  // Oldest first, never-checked first, so a capped run makes progress rather
  // than re-asking the same head of the list every night.
  candidates.sort((a, b) =>
    String((checked[a] || {}).at || '').localeCompare(String((checked[b] || {}).at || '')));
  // ⚠️ PROBE THE LIKELIEST FIRST. 407,481 candidates at 1-in-80 is ten
  // nights; ordering them by measured football yield puts most of the finds
  // in the first night or two. The score is built from the SAME label
  // statistics catchment mode reports — no extra file, no extra call, and it
  // is a measurement of where the 36,250 known-both players came from, not a
  // prediction about any one child.
  //
  // ⚠️ A CANDIDATE WITH NO SCORED LABEL IS NOT LAST FOR EVER. It sorts after
  // the scored ones within a run, but the checked-stamp means a run that
  // reaches them never asks again, so the pool still drains.
  if (RANK && candidates.length) {
    const FLOOR = Math.max(1, Number(process.env.CS_LABEL_FLOOR || 200));
    const st = labelStats(all, known, FIELDS, FLOOR);
    if (st.lift.size) {
      const score = (u) => {
        const labs = st.labelsFor.get(u);
        if (!labs) return 0;
        let best = 0;
        for (const s of labs) { const l = st.lift.get(s); if (l && l > best) best = l; }
        return best;
      };
      const scored = new Map(candidates.map(u => [u, score(u)]));
      candidates.sort((a, b) => (scored.get(b) - scored.get(a)) ||
        String((checked[a] || {}).at || '').localeCompare(String((checked[b] || {}).at || '')));
      const withScore = candidates.filter(u => scored.get(u) > 0).length;
      log(`  ranked by football yield    : ${st.lift.size} scored label(s), ` +
        `${withScore} of ${candidates.length} candidates carry one`);
      const top = candidates.slice(0, Math.min(LIMIT || candidates.length, candidates.length));
      const topScored = top.filter(u => scored.get(u) > 0).length;
      log(`  this run's slice            : ${topScored} scored, ` +
        `best ${(scored.get(candidates[0]) || 0).toFixed(2)}x`);
    } else {
      log('  \u26a0\ufe0f NO LABEL CLEARED THE FLOOR — the plan is in oldest-first order.');
      log('     Run mode=catchment to see why before assuming there is no signal.');
    }
  }

  const plan = LIMIT ? candidates.slice(0, LIMIT) : candidates;
  log(`  not yet due for a recheck   : ${skippedRecent}` +
    (dueCounts.size ? '  [' + [...dueCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([o, n]) => `${o} ${n}`).join(', ') + ']' : ''));
  log(`  recheck clocks              : none ${RECHECK_BY_OUTCOME.none}d, ` +
    `has-teams ${RECHECK_BY_OUTCOME['has-teams']}d, ` +
    `no-profile ${RECHECK_BY_OUTCOME['no-profile']}d`);
  log(`  probing this run            : ${plan.length} of ${candidates.length} due`);
  const perMin = (60000 / GAP_MS) * POOL_SIZE;
  const mins = perMin ? plan.length / perMin : 0;
  log(`  pace                        : ${POOL_SIZE} session(s) at ${GAP_MS}ms ` +
    `≈ ${Math.round(perMin)} calls/min`);
  log(`  this plan                   : ≈${Math.round(mins)} min for ${plan.length}, ` +
    `budget ${Math.round(TIME_BUDGET_MS / 60000)} min`);
  if (mins > TIME_BUDGET_MS / 60000) {
    log(`  ⚠️ THE BUDGET WILL STOP THIS RUN EARLY — about ` +
      `${Math.round((TIME_BUDGET_MS / 60000) * perMin)} of ${plan.length} will be probed.`);
    log('     The rest are unstamped and come first next run. Nothing is lost.');
  }

  if (!plan.length) { log('Nothing to probe.'); process.exit(2); }

  const pool = phq.createPool({
    size: POOL_SIZE, gapMs: GAP_MS, maxCalls: MAX_CALLS, maxAgeMs: 15 * 60 * 1000,
  });
  log(`  pool caps per session: ${pool.describe().caps.join(', ')}`);

  const hits = [];
  const ageMap = readAgeMap();
  log('');
  log('── resolving ids to names ──');
  const teamIdx = loadTeams();
  const seasonIdx = loadSeasons();
  if (!teamIdx && !seasonIdx) {
    log('  ⚠️ NEITHER INDEX LOADED. Seeds will carry career totals only, no');
    log('     age, season or team. Read the samples above before assuming the');
    log('     data is absent — it is more likely the shape is not one of the');
    log('     ones accepted.');
  }
  let noProfile = 0, noFootball = 0, hasTeams = 0, errored = 0, registered = 0;
  const byClub = new Map();
  const errorSamples = [];

  const startedAt = Date.now();
  let stoppedForTime = false, notReached = 0;
  const result = await pool.each(plan, async (uuid, call) => {
    // ⚠️ RETURNING EARLY IS SAFE HERE AND ONLY HERE: nothing is mutated
    // before the call, so a skipped item leaves no half-written state and no
    // stamp. It is simply not asked, and sorts first next run.
    if (stoppedForTime || Date.now() - startedAt > TIME_BUDGET_MS) {
      stoppedForTime = true; notReached++;
      return;
    }
    const json = await call(Q, { profileID: uuid }, 'PublicProfileTeams');
    const at = NOW;
    if (json.errors && json.errors.length) {
      const msg = String(json.errors[0].message || '');
      if (/NOT_FOUND|failed to find profile/i.test(msg)) {
        noProfile++; checked[uuid] = { at, outcome: 'no-profile' }; return;
      }
      errored++;
      if (errorSamples.length < 5) errorSamples.push(`${uuid}: ${msg.slice(0, 140)}`);
      return;   // not stamped: an errored call has answered nothing
    }
    const prof = json?.data?.publicProfile || null;
    const teams = json?.data?.publicProfileTeams || [];
    if (!prof) { noProfile++; checked[uuid] = { at, outcome: 'no-profile' }; return; }

    // ⚠️ TEAMS MEANS THEY ARE NOT A FIRST-TIMER, and the dating rule does NOT
    // apply to them — their lastOrg may name a club from years ago. They are
    // counted and stamped, never seeded.
    if (teams.length) {
      hasTeams++;
      checked[uuid] = { at, outcome: 'has-teams', teams: teams.length };
      return;
    }
    const lio = prof.lastInteractedOrganisation || null;
    if (!lio || !lio.id) { noFootball++; checked[uuid] = { at, outcome: 'none' }; return; }

    // Zero teams + a football organisation = a registration for the season
    // currently open. seed_players_design.md §3.4.
    registered++;
    const nm = clubName(lio.id) || lio.name || lio.id;
    byClub.set(nm, (byClub.get(nm) || 0) + 1);
    checked[uuid] = { at, outcome: 'registered', club: lio.id };
    hits.push({ uuid, club: lio.id, clubName: nm, known: !!clubName(lio.id),
      // ⚠️ THE NAME COMES FROM THE SHARD, and v16 dropped it. Every seeded
      // row rendered as "(no name)" because nothing downstream has one:
      // PlayHQ gives these players no team and no registration record to
      // read a name from, and the stattrack shard is the only place it
      // exists. A roster of 75 nameless rows is not a roster.
      name: (all.get(uuid) || {}).name || null,
      likelyAge: (ageMap && ageMap.get(uuid)) || null,
      bball: basketballOf(all.get(uuid)),
      detail: basketballDetail(all.get(uuid), teamIdx, seasonIdx) });
  });

  log('');
  log('── results ──');
  log(`  planned                     : ${plan.length}`);
  log(`  probed                      : ${plan.length - notReached}`);
  if (stoppedForTime) {
    log(`  ⚠️ STOPPED ON THE TIME BUDGET after ${Math.round((Date.now() - startedAt) / 60000)} min` +
      ` — ${notReached} not reached. They are unstamped and come first next`);
    log('     run. Everything found before the stop IS written.');
  }
  log(`  REGISTERED (0 teams + club) : ${registered}   <- the find`);
  log(`  already has football teams  : ${hasTeams}   (not first-timers; the walk should have them)`);
  log(`  football profile, no club   : ${noFootball}`);
  log(`  no profile on the afl tenant: ${noProfile}`);
  log(`  errored (not stamped)       : ${errored}`);
  log(`  pool: ${result.calls} call(s), ${result.rotations} rotation(s), ` +
    `${result.blockCount} block(s), ${result.requeued} requeued, gap now ${result.gapMs}ms`);
  // \u26a0\ufe0f A REQUEUE PENDING IS NOT A MISS. Those uuids were never asked, so
  // they must NOT be stamped as checked \u2014 they simply come first next run.
  if (result.requeuePending) {
    log(`  \u26a0\ufe0f ${result.requeuePending} never reached the API and are unstamped.`);
  }
  for (const s of errorSamples) log(`    ${s}`);

  if (registered) {
    const withAge = hits.filter(h => h.likelyAge).length;
    if (ageMap) {
      log(`  likely age from basketball   : ${withAge} of ${hits.length} hit(s)`);
    }
    {
      const withBb = hits.filter(h => h.bball).length;
      const withGp = hits.filter(h => h.bball && h.bball.gp).length;
      log(`  basketball record carried    : ${withBb} of ${hits.length} hit(s), ` +
        `${withGp} with a games total`);
      const wAge = hits.filter(h => h.detail && h.detail.age).length;
      const wSeason = hits.filter(h => h.detail && h.detail.season).length;
      const wTeam = hits.filter(h => h.detail && h.detail.team).length;
      log(`  resolved from the indexes    : ${wAge} age, ${wSeason} season, ${wTeam} team`);
    }
    log('');
    log('  by club:');
    for (const [c, n] of [...byClub.entries()].sort((a, b) => b[1] - a[1])) {
      log(`    ${String(n).padStart(5)}  ${c}`);
    }
    const tracked = hits.filter(h => h.known);
    const untracked = hits.filter(h => !h.known);
    log('');
    log(`  of the ${hits.length} hit(s): ${tracked.length} at a TRACKED club, ` +
      `${untracked.length} outside the five competitions`);
    if (untracked.length && !SEED_UNTRACKED) {
      log('  \u26a0\ufe0f The untracked ones are NOT seeded. They are real registrations');
      log('     at clubs this dashboard does not hold, so walking them nightly');
      log('     would buy nothing. Set seed_untracked=true to include them.');
    }
  }

  // ── write ────────────────────────────────────────────────────────────────
  // ⚠️ EXIT 2, NOT 0. Run #3 exited 0 from a dry run, the workflow's
  // commit step fired on code=='0', and `git add data/seed-players.json`
  // killed the job on a file the dry run had deliberately not written.
  // 0 means "new seeds written" and a dry run writes nothing.
  if (DRY) { log(''); log('DRY RUN — seed-players.json and the checked file are unchanged.'); process.exit(2); }

  const seeds = readSeeds();
  const have = new Set(seeds.map(s => s.uuid));
  let added = 0;
  for (const h of (SEED_UNTRACKED ? hits : hits.filter(x => x.known))) {
    if (have.has(h.uuid)) continue;
    const e = { uuid: h.uuid, club: h.club, clubName: h.clubName,
      note: 'found via stattrack — 0 teams, lastInteractedOrganisation',
      added: TODAY };
    if (h.name) e.name = h.name;
    // ⚠️ NAMED `likelyAge`, NOT `age`. Anything reading this file has to see
    // in the key that it is an estimate from another sport.
    // ⚠️ THE RESOLVED AGE WINS over CS_AGE_MAP: it is computed from this
    // player's own most recent season rather than read from a file that may
    // have been built at any time.
    const d = h.detail || {};
    if (d.age || h.likelyAge) e.likelyAge = d.age || h.likelyAge;
    if (d.season) e.bbSeason = d.season;
    if (d.team) e.bbTeam = d.team;
    if (h.bball) e.bball = h.bball;
    seeds.push(e);
    added++;
  }
  fs.mkdirSync(path.dirname(SEED_PATH), { recursive: true });
  fs.writeFileSync(SEED_PATH, JSON.stringify({
    version: 1,
    note: 'Players with no football match record. See docs/seed_players_design.md. ' +
      'Walked by walk-registrations.js; from.club is left null deliberately.',
    players: seeds.sort((a, b) => a.uuid.localeCompare(b.uuid)),
  }, null, 2) + '\n');
  fs.writeFileSync(CHECKED_PATH, zlib.gzipSync(
    Buffer.from(JSON.stringify({ version: 1, updatedAt: NOW, checked }), 'utf8'), { level: 9 }));
  log('');
  log(`Wrote data/seed-players.json — ${added} new, ${seeds.length} total`);
  log(`Wrote data/cross-sport-checked.json.gz — ${Object.keys(checked).length} uuid(s) stamped`);
  // ⚠️ EXIT 2 MEANS "NOTHING CHANGED", so the workflow can skip the commit
  // rather than pushing an identical file and triggering a Pages rebuild.
  process.exit(added ? 0 : 2);
})().catch(e => die(e && e.stack || String(e)));
