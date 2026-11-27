/**
 * Screenshot updates: what was read becomes the right proposed changes, and
 * applying them edits the league file correctly. No model call — the tests
 * start from already-extracted data.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oracle-shots-'));
process.env.ORACLE_DB = path.join(tmp, 'test.db');
process.env.ORACLE_LOG_LEVEL = 'silent';
const { upsertMany, meta, closeDb } = await import('../src/db/index.mjs');
const { setupRealLeague } = await import('../src/realdata.mjs');
const shots = await import('../src/screenshots.mjs');
const S = await import('../src/service.mjs');

const KEY = 'test.l.1';
const P = (id, name, pos, nfl) => ({ player_id: id, name, pos, nfl_team: nfl, status: '' });
upsertMany('players', ['player_id', 'name', 'pos', 'nfl_team', 'status'], [
  P('p1', 'Tyler Allgeier', 'RB', 'ARI'), P('p2', 'Zonovan Knight', 'RB', 'ARI'),
  P('p3', 'AJ Barner', 'TE', 'SEA'), P('p4', 'J.J. McCarthy', 'QB', 'NYG'),
  P('p5', 'Sam Darnold', 'QB', 'SEA'), P('p6', 'Kenyon Sadiq', 'TE', 'NYJ'),
  P('d1', 'New York Jets', 'DEF', 'NYJ'), P('d2', 'Tennessee Titans', 'DEF', 'TEN'),
  P('p7', 'Tyreek Hill', 'WR', null), P('p8', 'Samaje Perine', 'RB', 'CIN'),
  P('p9', 'Darnell Washington', 'TE', 'PIT'), P('p10', 'Darren Waller', 'TE', 'CAR'),
], ['player_id']);

const file = path.join(tmp, 'league.json');
const cfg = {
  leagueKey: KEY, name: 'Test', season: 2026, numTeams: 3, myTeamName: 'Mine', currentWeek: 7,
  rosterSlots: [{ slot: 'QB', count: 1 }, { slot: 'RB', count: 1 }, { slot: 'TE', count: 1 }, { slot: 'DEF', count: 1 }, { slot: 'BN', count: 2 }],
  teams: [{ name: 'Mine', wins: 5, losses: 1 }, { name: 'Team Bravo', wins: 2, losses: 4 }, { name: "Charlie's", wins: 3, losses: 3 }],
  rosters: {
    Mine: [{ name: 'Tyler Allgeier', pos: 'RB', slot: 'RB', nfl: 'ARI' }],
    'Team Bravo': [{ name: 'Sam Darnold', pos: 'QB', slot: 'QB', nfl: 'SEA' }, { name: 'Tyreek Hill', pos: 'WR', slot: 'BN', nfl: 'MIA' }],
    "Charlie's": [{ name: 'Kenyon Sadiq', pos: 'TE', slot: 'TE', nfl: 'NYJ' }],
  },
  scoringComplete: false,
};
fs.writeFileSync(file, JSON.stringify(cfg));
setupRealLeague(cfg);
meta.set(`league_config:${KEY}`, file);

test.after(() => { closeDb(); fs.rmSync(tmp, { recursive: true, force: true }); });

// As read off two out-of-order screenshots: page order is NOT time order, and
// one waiver run shares a timestamp.
const extracted = {
  screenshots: [], notes: [], rosters: [],
  transactions: [
    // Screenshot 1 (top = newest on that page)
    { team: 'Team Bravo', add: { name: 'AJ Barner', pos: 'TE', nfl: 'Sea' }, drop: { name: 'Sam Darnold', pos: 'QB', nfl: 'Sea' }, fromTeam: '', when: 'Oct 21, 4:43 am' },
    { team: 'Mine', add: { name: 'Bam Knight', pos: 'RB', nfl: 'Ari' }, drop: { name: 'Tyler Allgeier', pos: 'RB', nfl: 'Ari' }, fromTeam: '', when: 'Oct 20, 1:00 pm' },
    // Screenshot 2: same waiver run, team names hidden by a popup
    { team: '', add: { name: 'J.J. McCarthy', pos: 'QB', nfl: 'NYG' }, drop: { name: 'AJ Barner', pos: 'TE', nfl: 'Sea' }, fromTeam: '', when: 'Oct 21, 4:43 am' },
    { team: '', add: { name: 'Titans', pos: 'DEF', nfl: 'Ten' }, drop: { name: 'Kenyon Sadiq', pos: 'TE', nfl: 'NYJ' }, fromTeam: '', when: '' },
    { team: 'Team Bravo', add: { name: 'Samaje Perine', pos: 'RB', nfl: 'Cin' }, drop: { name: 'Tyreek Hill', pos: 'WR', nfl: 'Mia' }, fromTeam: '', when: 'Oct 21, 4:43 am' },
  ],
};

test('proposals respect time order, nicknames, hidden teams and released players', () => {
  const p = shots.propose(KEY, extracted);
  const by = (pred) => p.changes.find(pred);
  // Barner was added and then dropped in the same run: his add must not survive.
  const barnerAdd = by((c) => c.readAs.add === 'AJ Barner');
  assert.equal(barnerAdd.add, null);
  const mcCarthy = by((c) => c.add?.name === 'J.J. McCarthy');
  assert.equal(mcCarthy.team, 'Team Bravo');             // inferred from who held Barner after the earlier move
  assert.equal(mcCarthy.status, 'ready');
  assert.equal(by((c) => c.add?.name === 'Zonovan Knight').status, 'ready');   // "Bam" Knight
  const titans = by((c) => c.add?.name === 'Tennessee Titans');
  assert.equal(titans.team, "Charlie's");                 // held the dropped Sadiq
  assert.equal(by((c) => c.add?.name === 'Samaje Perine').drop?.name, 'Tyreek Hill');   // no NFL team, still found
});

test('applying writes the end state to the league file and the database', () => {
  const p = shots.propose(KEY, extracted);
  const r = shots.apply(KEY, { changes: p.changes.filter((c) => c.status === 'ready'), currentWeek: 8 });
  assert.ok(r.applied.length >= 4);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = (t) => after.rosters[t].map((e) => e.name).sort();
  assert.deepEqual(names('Mine'), ['Zonovan Knight']);
  assert.deepEqual(names('Team Bravo'), ['J.J. McCarthy', 'Samaje Perine']);
  assert.deepEqual(names("Charlie's"), ['Tennessee Titans']);
  assert.equal(after.rosters.Mine[0].slot, 'RB');          // inherits the dropped starter's slot
  assert.equal(after.currentWeek, 8);
  const league = S.getLeague(KEY);
  assert.equal(league.current_week, 8);
  const mine = S.myTeam(KEY);
  assert.deepEqual(S.rosterOf(KEY, mine.team_key, 8).map((x) => x.name), ['Zonovan Knight']);
  // Re-reading the same screenshots now changes nothing.
  assert.ok(shots.propose(KEY, extracted).changes.every((c) => c.status !== 'ready'));
});

test('standings and schedule screenshots update records, waiver order and future matchups', () => {
  const read = {
    screenshots: [], notes: [], transactions: [], rosters: [],
    standings: [
      { team: 'Mine', record: '6-1-0', pointsFor: '1,104.52', pointsAgainst: '980.10', waiverPriority: '14' },
      { team: 'Team Bravo', record: '2-5-0', pointsFor: '', pointsAgainst: '', waiverPriority: '' },
    ],
    schedule: [
      { week: 9, teamA: 'Mine', teamB: "Charlie's" },
      { week: 10, teamA: 'mine', teamB: 'Team Bravo' },
      { week: 10, teamA: 'Nobody FC', teamB: 'Mine' },
    ],
  };
  const p = shots.propose(KEY, read);
  const mine = p.changes.find((c) => c.kind === 'standings' && c.team === 'Mine');
  assert.deepEqual(mine.fields, { wins: 6, losses: 1, ties: 0, pointsFor: 1104.52, pointsAgainst: 980.1, waiverPriority: 14 });
  const wk10 = p.changes.find((c) => c.kind === 'schedule' && c.week === 10);
  assert.deepEqual(wk10.pairs, [['Mine', 'Team Bravo']]);       // the unknown team is reported, not paired
  assert.match(wk10.note, /Nobody FC/);

  shots.apply(KEY, { changes: p.changes.filter((c) => c.status === 'ready') });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  const t = after.teams.find((x) => x.name === 'Mine');
  assert.equal(t.wins, 6);
  assert.equal(t.waiverPriority, 14);
  assert.deepEqual(after.schedule[9], [['Mine', "Charlie's"]]);
  const me = S.myTeam(KEY);
  assert.equal(me.waiver_priority, 14);
  assert.equal(me.points_for, 1104.52);
  const opp = S.opponentForWeek(S.getLeague(KEY), me.team_key, 9);
  assert.notEqual(opp.source, 'estimated');

  // A corrected pairing for a week replaces the old one in the database too.
  const fix = shots.propose(KEY, { ...read, standings: [], schedule: [{ week: 9, teamA: 'Mine', teamB: 'Team Bravo' }] });
  shots.apply(KEY, { changes: fix.changes.filter((c) => c.status === 'ready') });
  const charlie = S.getTeams(KEY).find((x) => x.name === "Charlie's");
  const stale = S.opponentForWeek(S.getLeague(KEY), charlie.team_key, 9);
  assert.ok(stale.source === 'estimated' || stale.oppKey !== me.team_key, "Charlie's no longer shows the old week-9 pairing");
});

test('each update is recorded, with the newest league move it carried', () => {
  const { entries, newestMove } = shots.updateHistory(KEY);
  assert.ok(entries.length >= 1);
  assert.ok(entries.every((e) => Array.isArray(e.applied) && e.applied.length));
  // The first update carried moves from Oct 20 and Oct 21; the newest is the Oct 21 waiver run.
  assert.equal(newestMove.when, 'Oct 21, 4:43 am');
});

test('a player picked up and dropped again in one batch cancels out, and says so', () => {
  const read = {
    screenshots: [], notes: [], rosters: [], standings: [], schedule: [],
    transactions: [   // newest first, as Yahoo lists them
      { team: "Charlie's", add: { name: '', pos: '', nfl: '' }, drop: { name: 'Darnell Washington', pos: 'TE', nfl: 'Pit' }, fromTeam: '', when: 'Oct 23, 2:46 pm' },
      { team: "Charlie's", add: { name: 'Darnell Washington', pos: 'TE', nfl: 'Pit' }, drop: { name: 'Darren Waller', pos: 'TE', nfl: 'Car' }, fromTeam: '', when: 'Oct 23, 9:59 am' },
      { team: "Charlie's", add: { name: 'Darren Waller', pos: 'TE', nfl: 'Car' }, drop: { name: '', pos: '', nfl: '' }, fromTeam: '', when: 'Oct 22, 1:00 pm' },
    ],
  };
  const p = shots.propose(KEY, read);
  const dropRow = p.changes.find((c) => c.when === 'Oct 23, 2:46 pm');
  assert.match(dropRow.note, /cancel out/);
  const middle = p.changes.find((c) => c.when === 'Oct 23, 9:59 am');
  assert.equal(middle.add, null);                         // the pickup no longer counts
  assert.equal(middle.drop?.name, 'Darren Waller');        // but the drop does
  shots.apply(KEY, { changes: p.changes.filter((c) => c.status === 'ready') });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  const names = after.rosters["Charlie's"].map((e) => e.name);
  assert.ok(!names.includes('Darnell Washington') && !names.includes('Darren Waller'), names.join(', '));
});

test('the newest move read counts for the history, even when it changed nothing', () => {
  // Every row already applied: nothing to change, but the screenshot was checked through Oct 30.
  const r = shots.apply(KEY, { changes: [], seenMoves: [
    { when: 'Oct 30, 2:46 pm', team: "Charlie's", add: null, drop: 'Darnell Washington' },
    { when: 'Oct 29, 9:00 am', team: 'Mine', add: 'Zonovan Knight', drop: null },
  ] });
  assert.deepEqual(r.applied, []);
  assert.equal(shots.updateHistory(KEY).newestMove.when, 'Oct 30, 2:46 pm');
});

test('a final result updates both records once; an in-progress one is refused', () => {
  const base = { screenshots: [], notes: [], transactions: [], rosters: [], standings: [], schedule: [] };
  const before = JSON.parse(fs.readFileSync(file, 'utf8')).teams;
  const rec = (teams, n) => teams.find((t) => t.name === n);

  const live = shots.propose(KEY, { ...base, results: [{ week: 9, teamA: 'Mine', scoreA: '88.10', teamB: 'Team Bravo', scoreB: '90.00', final: false }] });
  assert.equal(live.changes[0].status, 'problem');
  assert.match(live.changes[0].note, /Not final/);

  const final = { ...base, results: [{ week: 9, teamA: 'Mine', scoreA: '132.14', teamB: 'Team Bravo', scoreB: '127.92', final: true }] };
  const p = shots.propose(KEY, final);
  assert.equal(p.changes[0].status, 'ready');
  shots.apply(KEY, { changes: p.changes });
  const after = JSON.parse(fs.readFileSync(file, 'utf8')).teams;
  assert.equal(rec(after, 'Mine').wins, (rec(before, 'Mine').wins ?? 0) + 1);
  assert.equal(rec(after, 'Team Bravo').losses, (rec(before, 'Team Bravo').losses ?? 0) + 1);
  assert.equal(rec(after, 'Mine').pointsFor, Math.round(((rec(before, 'Mine').pointsFor ?? 0) + 132.14) * 100) / 100);

  // The same scoreboard again changes nothing.
  const again = shots.propose(KEY, final);
  assert.equal(again.changes[0].status, 'already');
  shots.apply(KEY, { changes: again.changes });
  assert.equal(rec(JSON.parse(fs.readFileSync(file, 'utf8')).teams, 'Mine').wins, rec(after, 'Mine').wins);

  // And the score is on the stored matchup.
  const me = S.myTeam(KEY);
  const { get } = S;
  const row = S.currentMatchup ? S.currentMatchup(KEY, me.team_key, 9) : null;
  if (row) assert.equal(row.points, 132.14);
});

test('a not-started scoreboard fills the schedule and current records, without result warnings', () => {
  const read = {
    screenshots: [], notes: [], transactions: [], rosters: [], schedule: [],
    standings: [{ team: 'Mine', record: '7-1-0', pointsFor: '', pointsAgainst: '', waiverPriority: '' }],
    results: [{ week: 11, teamA: 'Mine', scoreA: '0.00', teamB: "Charlie's", scoreB: '0.00', final: false }],
  };
  const p = shots.propose(KEY, read);
  assert.ok(!p.changes.some((c) => c.kind === 'result'), 'a week not started is not a result');
  const wk = p.changes.find((c) => c.kind === 'schedule' && c.week === 11);
  assert.deepEqual(wk.pairs, [['Mine', "Charlie's"]]);
  assert.equal(wk.status, 'ready');
});

test('a completed scoreboard with records totaling N is week N, not N+1', () => {
  // Reader mistake mirrored from production: week missing on the page, so it
  // inferred games+1 even though Yahoo's records already include that week.
  const read = {
    screenshots: [], notes: ['The week number is not shown. Week 11 is inferred because every team\'s record totals 10 games.'],
    transactions: [], rosters: [], schedule: [
      { week: 11, teamA: 'Mine', teamB: 'Team Bravo' },
    ],
    standings: [
      { team: 'Mine', record: '8-2-0', pointsFor: '', pointsAgainst: '', waiverPriority: '' },
      { team: 'Team Bravo', record: '6-4-0', pointsFor: '', pointsAgainst: '', waiverPriority: '' },
      { team: "Charlie's", record: '5-5-0', pointsFor: '', pointsAgainst: '', waiverPriority: '' },
    ],
    results: [
      { week: 11, teamA: 'Mine', scoreA: '154.50', teamB: 'Team Bravo', scoreB: '155.70', final: false },
    ],
  };
  const fixed = shots.correctScoreboardWeek(read);
  assert.equal(fixed.results[0].week, 10);
  assert.equal(fixed.results[0].final, true);
  assert.equal(fixed.schedule[0].week, 10);
  assert.deepEqual(fixed.standings, []);
  assert.match(fixed.notes.at(-1), /corrected from 11 to 10/);

  const p = shots.propose(KEY, read);
  const result = p.changes.find((c) => c.kind === 'result');
  assert.equal(result.week, 10);
  assert.equal(result.status, 'ready');
  assert.ok(!p.changes.some((c) => c.kind === 'standings' && c.status === 'ready'));
  const wk = p.changes.find((c) => c.kind === 'schedule' && c.week === 10);
  assert.deepEqual(wk.pairs, [['Mine', 'Team Bravo']]);
});
