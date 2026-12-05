#!/usr/bin/env node
// scripts/probe-seed-player.js

// ⚠️ THE VERSION GOES AT THE TOP, visible without scrolling past the comments.
const VERSION = 'probe-seed-player v2 2026-12-06 split-the-zero-teams-verdict';

//
// Can we see a player who has NEVER PLAYED A GAME?
//
// THE GAP. The cohort is built from `<seasonId>-players.json`, which is written
// from match records. A child registering with a club for the FIRST time has no
// match record anywhere, is therefore in no players file, is therefore not in
// the cohort, and is therefore never walked. They are invisible to the
// dashboard until they play — which is months after they sign.
//
// THE PROPOSED FIX (docs/seed_players_design.md) is a committed list of uuids
// merged into the walk's plan. It rests on TWO THINGS NOBODY HAS MEASURED:
//
//   1. does `publicProfileTeams(<uuid>)` answer at all for a profile with no
//      games? The call is profile-side, not season-side, so it SHOULD — but
//      "should" is not a measurement, and the whole feature is worthless if
//      PlayHQ serves nothing until a game exists.
//
//   2. is the uuid in a PlayHQ profile URL an API-namespace id? The reference
//      (§"Two identity namespaces") records that spectator ids return
//      NOT_FOUND from this query for a meaningful fraction of players. If the
//      uuids Mark can get hold of are spectator ids, the seed list needs a
//      resolution step before it needs anything else.
//
// READ-ONLY. No session beyond the guest one the library makes, nothing
// written, nothing committed. One call per uuid, paced.
//
// Env: PSP_UUIDS   comma-separated profile uuids (required)
//      PSP_PACE_MS pause between calls, default 900

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const phq = require('./lib/playhq');
const store = require('./lib/store');

const ROOT = path.resolve(__dirname, '..');
const REG_PATH = path.join(ROOT, 'data', 'registrations.json.gz');
const UUIDS = String(process.env.PSP_UUIDS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
const PACE_MS = Math.max(0, Number(process.env.PSP_PACE_MS || 900));

const log = (...a) => console.log(...a);
const die = (m, c = 1) => { console.error(`FATAL: ${m}`); process.exit(c); };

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

(async () => {
  log(`=== ${VERSION} (playhq ${phq.LIB_VERSION}, store ${store.STORE_VERSION}) ===`);
  if (!UUIDS.length) die('PSP_UUIDS is empty — give at least one profile uuid.');
  log(`${UUIDS.length} uuid(s)   pace ${PACE_MS}ms   READ-ONLY`);

  // What do we already hold? A uuid that is ALREADY in the walk file is not a
  // first-timer and proves nothing about the question being asked.
  let held = {};
  if (fs.existsSync(REG_PATH)) {
    try { held = (JSON.parse(zlib.gunzipSync(fs.readFileSync(REG_PATH)).toString('utf8')).players) || {}; }
    catch (e) { log(`⚠️ ${path.basename(REG_PATH)} unreadable (${e.message}) — carrying on without it`); }
  } else {
    log(`⚠️ ${REG_PATH} is missing — "already in the walk file" cannot be answered`);
  }

  let answered = 0, empty = 0, failed = 0, alreadyHeld = 0, upcoming = 0;
  let profileFound = 0, lioFound = 0, emptyWithProfile = 0, emptyNoProfile = 0;
  let first = 0;
  for (const uuid of UUIDS) {
    if (first++) await phq.sleep(PACE_MS);
    const rec = held[uuid];
    log('');
    log(`── ${uuid}`);
    log(`   in the walk file : ${rec ? `YES — ${rec.name || '(unnamed)'}, last walked ${rec.at || 'never'}` : 'no'}`);
    if (rec) alreadyHeld++;

    let json;
    try { json = await phq.gqlPost(Q, { profileID: uuid }, 'PublicProfileTeams'); }
    catch (e) { log(`   ⚠️ call failed: ${e.message}`); failed++; continue; }
    if (json.errors && json.errors.length) {
      log(`   ⚠️ graphql error: ${String(json.errors[0].message || '').slice(0, 200)}`);
      failed++; continue;
    }
    const prof = (json.data && json.data.publicProfile) || null;
    const teams = (json.data && json.data.publicProfileTeams) || [];
    // ⚠️ A NULL PROFILE IS THE NAMESPACE ANSWER. The reference records that a
    // spectator-namespace id returns 200 OK with null data from this query, so
    // "no profile AND no teams" means the id is probably from the wrong
    // namespace, NOT that the player has no registration.
    log(`   publicProfile    : ${prof ? prof.id : 'NULL — wrong namespace, or no such profile'}`);
    if (prof) profileFound++;
    const lio = prof && prof.lastInteractedOrganisation;
    if (lio) lioFound++;
    log(`   lastInteracted   : ${lio ? `${lio.id}  ${lio.name}` : '(none)'}`);
    log(`   teams returned   : ${teams.length}`);
    if (!teams.length) {
      empty++;
      if (prof) emptyWithProfile++; else emptyNoProfile++;
      continue;
    }
    answered++;

    let any = false;
    for (const t of teams) {
      const s = t.season || {};
      const o = t.organisation || {};
      const st = (s.status && s.status.value) || '?';
      if (st === 'UPCOMING') any = true;
      log(`     ${String(st).padEnd(9)} ${String(s.name || '?').padEnd(6)} ` +
        `${s.startDate || '?'} → ${s.endDate || '?'}  ${o.name || '?'}  |  ${t.name || '?'}`);
    }
    if (any) upcoming++;
  }

  log('');
  log('--- summary ---');
  log(`  uuids given                         : ${UUIDS.length}`);
  log(`  already in the walk file            : ${alreadyHeld}  (not first-timers)`);
  log(`  answered with at least one team     : ${answered}`);
  log(`  answered with an UPCOMING season    : ${upcoming}`);
  log(`  answered with zero teams            : ${empty}`);
  log(`    of those, profile EXISTS          : ${emptyWithProfile}  (not a namespace problem)`);
  log(`    of those, profile was NULL        : ${emptyNoProfile}`);
  log(`  lastInteractedOrganisation present  : ${lioFound} of ${profileFound} profile(s)`);
  log(`  call or graphql failures            : ${failed}`);
  log('');
  // ⚠️ THE VERDICT IS STATED, not left to be inferred from the counts. A probe
  // whose output has to be re-read to find the answer has not answered.
  if (upcoming > 0) {
    log('  VERDICT: a profile with no games DOES serve its upcoming registration.');
    log('           The seed list is viable as designed.');
  } else if (answered > 0) {
    log('  VERDICT: profiles answer, but NONE returned an UPCOMING season. Either');
    log('           these players have not registered yet, or the registration is');
    log('           not visible this way. Check one against the PlayHQ site before');
    log('           concluding anything.');
  } else if (emptyWithProfile > 0 && emptyNoProfile === 0) {
    // ⚠️ THE ID IS FINE AND THE FIELD IS EMPTY. v1 printed the namespace
    // verdict here, the opposite of what the data says: a profile that
    // resolves IS an api-namespace id. The first real run, 2026-12-06, hit
    // exactly this and was sent to look at namespaces for nothing.
    log('  VERDICT: the uuid(s) ARE valid API-namespace ids — publicProfile');
    log('           resolved — but publicProfileTeams holds nothing for them.');
    log('           That is what a player with no TEAM looks like: the club has');
    log('           registered them and has not yet formed its sides, so there');
    log('           is no DiscoverTeam to return. Same shape probe-signings');
    log('           recorded for Thomas Arbuckle.');
    if (lioFound) {
      log('');
      log('           ⚠️ lastInteractedOrganisation DID name a club. That is');
      log('           the earliest signal there is, months ahead of');
      log('           publicProfileTeams — but it carries NO SEASON, so it can');
      log('           never be counted as a registration or a transfer.');
    }
  } else if (emptyNoProfile > 0) {
    log('  VERDICT: publicProfile was NULL, so the uuid(s) are probably');
    log('           spectator-namespace ids — see the reference, "Two identity');
    log('           namespaces". A resolution step is needed first.');
  } else if (failed > 0) {
    // ⚠️ AN ERRORED CALL IS NOT A NAMESPACE ANSWER. Saying "wrong namespace"
    // here would send the next hour at the wrong problem: a transport error or
    // a malformed uuid says nothing at all about the question being asked.
    log('  VERDICT: every call errored, so the question is UNANSWERED. Read the');
    log('           per-uuid lines above — a graphql NOT_FOUND is a bad or unknown');
    log('           uuid; a transport error is the probe’s own problem.');
  }
  log('');
  log('⚠️ A SAMPLE OF THIS SIZE SETTLES "IS IT POSSIBLE", NOT "HOW OFTEN".');
  process.exit(0);
})().catch(e => die(e && e.stack || String(e)));
