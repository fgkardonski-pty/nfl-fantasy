/**
 * Update a hand-entered league from screenshots of the league platform.
 *
 * Three steps, and the middle one is the point. Claude reads the images into
 * structured data (extract); the app resolves every name against its own player
 * table and the league file, and turns the result into a list of proposed
 * changes (propose); only the changes the manager ticks are written (apply).
 * A misread name written straight into a roster would quietly corrupt every
 * recommendation built on it, so nothing reaches the league file unreviewed.
 *
 * Until the platform's API is available, this is how a manual league stays
 * current: a screenshot of Recent Moves, a matchup page or a waiver email.
 */
import Anthropic from '@anthropic-ai/sdk';
import fs from 'node:fs';
import config from './config.mjs';
import { all, get, meta } from './db/index.mjs';
import { normaliseName } from './providers/sleeper.mjs';
import { setupRealLeague } from './realdata.mjs';
import { httpError } from './server/router.mjs';
import { logger } from './util/log.mjs';

const log = logger('screenshots');
let client = null;
const api = () => (client ??= new Anthropic({
  apiKey: config.anthropicKey,
  defaultHeaders: config.anthropicWorkspaceId ? { 'anthropic-workspace-id': config.anthropicWorkspaceId } : undefined,
}));

export const configPathFor = (leagueKey) => meta.get(`league_config:${leagueKey}`) ?? null;

const POS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
const PLAYER = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Full name as shown; for a team defense, the team name (e.g. "Jets"). Empty string when there is no player.' },
    pos: { type: 'string', enum: [...POS, ''] },
    nfl: { type: 'string', description: 'NFL team abbreviation as shown (e.g. "NYJ", "Ari"); empty if not visible.' },
  },
  required: ['name', 'pos', 'nfl'],
  additionalProperties: false,
};

const SCHEMA = {
  type: 'object',
  properties: {
    screenshots: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['transactions', 'matchup', 'team_roster', 'waiver_report', 'standings', 'schedule', 'available_players', 'other'] },
          summary: { type: 'string' },
          moveRows: { type: 'integer', description: 'For a Recent Moves page: how many move rows (one per team per transaction time) are visible, counted BEFORE extracting. 0 for other pages.' },
        },
        required: ['kind', 'summary', 'moveRows'],
        additionalProperties: false,
      },
    },
    transactions: {
      type: 'array',
      description: 'Completed roster moves only. Denied waiver claims and players merely listed as available are NOT transactions.',
      items: {
        type: 'object',
        properties: {
          team: { type: 'string', description: 'Fantasy team that made the move, exactly as shown. Empty string if the name is cut off or hidden.' },
          add: PLAYER,
          drop: PLAYER,
          fromTeam: { type: 'string', description: 'For trades only: the fantasy team the added player came from. Otherwise empty.' },
          when: { type: 'string' },
        },
        required: ['team', 'add', 'drop', 'fromTeam', 'when'],
        additionalProperties: false,
      },
    },
    rosters: {
      type: 'array',
      description: 'Full rosters visible on matchup or team pages, one per fantasy team.',
      items: {
        type: 'object',
        properties: {
          team: { type: 'string' },
          record: { type: 'string', description: 'W-L-T as shown, e.g. "5-1-0"; empty if not visible.' },
          complete: { type: 'boolean', description: 'True only if every starter, bench and IR row for this team is visible.' },
          players: {
            type: 'array',
            items: {
              type: 'object',
              properties: { ...PLAYER.properties, slot: { type: 'string', description: 'Roster slot as shown: QB, RB, WR, TE, W/T, W/R, W/R/T, K, DEF, BN or IR.' } },
              required: ['name', 'pos', 'nfl', 'slot'],
              additionalProperties: false,
            },
          },
        },
        required: ['team', 'record', 'complete', 'players'],
        additionalProperties: false,
      },
    },
    standings: {
      type: 'array',
      description: 'One row per team from a standings table. Use empty strings for columns that are not shown.',
      items: {
        type: 'object',
        properties: {
          team: { type: 'string' },
          record: { type: 'string', description: 'W-L-T, e.g. "5-1-0".' },
          pointsFor: { type: 'string', description: 'Points for, as shown (e.g. "812.44"); empty if not shown.' },
          pointsAgainst: { type: 'string', description: 'Points against, as shown; empty if not shown.' },
          waiverPriority: { type: 'string', description: 'Waiver priority / waiver order number; empty if not shown.' },
        },
        required: ['team', 'record', 'pointsFor', 'pointsAgainst', 'waiverPriority'],
        additionalProperties: false,
      },
    },
    results: {
      type: 'array',
      description: 'Scores from a scoreboard or matchup page: one entry per head-to-head matchup.',
      items: {
        type: 'object',
        properties: {
          week: { type: 'integer', description: 'Fantasy week of this matchup. When the page does not show a week number, infer it from the records (see prompt) — never guess N+1 for a completed scoreboard whose records already total N.' },
          teamA: { type: 'string' },
          scoreA: { type: 'string', description: 'Actual points scored so far, as shown - NOT the projection.' },
          teamB: { type: 'string' },
          scoreB: { type: 'string' },
          final: { type: 'boolean', description: 'True when every matchup on the scoreboard is complete (real scores, no live/"players remaining" cue), even if the page never says the word Final. Live, in-progress or projected-only scores are not final.' },
        },
        required: ['week', 'teamA', 'scoreA', 'teamB', 'scoreB', 'final'],
        additionalProperties: false,
      },
    },
    schedule: {
      type: 'array',
      description: 'Head-to-head matchups by week, from a schedule page or a team\'s season schedule.',
      items: {
        type: 'object',
        properties: {
          week: { type: 'integer' },
          teamA: { type: 'string' },
          teamB: { type: 'string' },
        },
        required: ['week', 'teamA', 'teamB'],
        additionalProperties: false,
      },
    },
    notes: { type: 'array', items: { type: 'string' }, description: 'Anything unreadable, cut off or ambiguous.' },
  },
  required: ['screenshots', 'transactions', 'rosters', 'standings', 'schedule', 'results', 'notes'],
  additionalProperties: false,
};

const PROMPT = `These are screenshots from a fantasy football league platform (usually Yahoo). Extract the roster information they contain.

- Before extracting anything from a Recent Moves page, count its move rows and report that number as moveRows. Then extract every one of those rows, top to bottom - do not skip a row because it looks similar to another. The count of transactions you return for that page must equal moveRows unless a row is a multi-player move (below).
- A row that adds two players, or drops two, becomes one transaction per player added (pair the drop with the first add; extra drops become drop-only transactions).
- Recent Moves / transactions pages: each row is one move by one fantasy team. "+" lines are adds, "-" lines are drops; a row may have both. "Waiver" and "Free Agent" describe how a player was added; "To Waivers" means dropped. The team name is on the right of the row - if a popup or the edge of the image hides it, leave team empty rather than guessing.
- Waiver report emails: only the SUCCESSFUL requests are transactions. Denied requests are not.
- Matchup and team pages: record the full roster of each team shown, with the slot of every player (starters by position slot, bench as BN, injured reserve as IR), and the team's record. Mark a roster complete only if no rows are cut off.
- Copy names exactly as shown, including suffixes like "Jr." and nicknames. Team defenses are listed by team name with position DEF.
- Standings pages: one row per team with its record (W-L-T), points for, points against and waiver priority, whichever of those columns are shown.
- Scoreboard / matchup pages: put each matchup in results with both teams' actual scores (never the projection) and whether it is final. A week still in progress - live scores, "players remaining", games yet to play - is NOT final. A scoreboard where every matchup already has real scores and there is no live/in-progress cue IS final, even if the page never says "Final". Every matchup on a scoreboard also goes in schedule (week and both teams), whether or not it has been played.
- When the week number is not shown on a scoreboard, infer it from the records beside the teams. On Yahoo those records INCLUDE every matchup on that scoreboard that has already finished: if every team's W+L+T equals N and the matchups have been played (non-zero scores), the week is N — never N+1. Only a not-yet-started scoreboard (scores empty/0.00, records all total N) is week N+1.
- Records next to teams on a scoreboard: for a final week they already include that week's result — leave standings empty (the result will update records). For a week that is not final, put the records in standings.
- Schedule pages: every matchup visible, as week number and the two teams. On a single team's schedule ("Week 8 vs The Sharks"), teamA is that team - its name is usually in the page header.
- List transactions in the order they appear: top to bottom within a screenshot, screenshots in the order given. Recent Moves pages show the newest move first.
- Yahoo writes NFL team abbreviations in mixed case (Ari, Atl, Was, Jax, LV). That is normal; copy them and do not mention it in notes. Use notes only for rows or values you could not read.
- Never invent a player, team or move that is not visible.`;

/** Read images into structured roster data. images: [{ dataUrl }] */
export async function extract(images) {
  if (!config.anthropicKey) throw httpError(503, 'Reading screenshots needs an Anthropic API key.', 'Set ANTHROPIC_API_KEY in .env and restart the server.');
  if (!images?.length) throw httpError(400, 'Add at least one screenshot.');
  if (images.length > 12) throw httpError(400, 'Up to 12 screenshots at a time.');
  const content = [];
  images.forEach((img, i) => {
    const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(img.dataUrl ?? '');
    if (!m) throw httpError(400, `Screenshot ${i + 1} is not a PNG, JPEG, GIF or WebP image.`);
    content.push({ type: 'text', text: `Screenshot ${i + 1}:` });
    content.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
  });
  content.push({ type: 'text', text: PROMPT });

  const stream = api().beta.messages.stream({
    model: config.chatModel,
    max_tokens: 64000,
    messages: [{ role: 'user', content }],
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });
  const reply = await stream.finalMessage();
  if (reply.stop_reason === 'refusal') throw httpError(422, 'The screenshots could not be read.', 'Try cropping them to the roster area.');
  if (reply.stop_reason === 'max_tokens') throw httpError(422, 'Too much in one batch to read.', 'Send fewer screenshots at a time.');
  const text = reply.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  try { return JSON.parse(text); }
  catch { throw httpError(502, 'The screenshot reader returned something unreadable.', 'Try again.'); }
}

// ---------------------------------------------------------------------------
// Resolution against the app's own data
// ---------------------------------------------------------------------------

const teamKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const NFL_FIX = { WSH: 'WAS', JAC: 'JAX', LA: 'LAR', ARZ: 'ARI' };
const nflAbbr = (s) => { const u = String(s ?? '').trim().toUpperCase(); return NFL_FIX[u] ?? u; };

let pool = null;
function playerPool() {
  if (pool && Date.now() - pool.at < 60_000) return pool;
  // Players without a current NFL team stay in: a released player still has
  // to be found to be dropped. Adds prefer players on a team.
  const rows = all("SELECT player_id, name, pos, nfl_team, status FROM players WHERE pos IN ('QB','RB','WR','TE','K','DEF')");
  pool = { at: Date.now(), rows, byName: new Map() };
  for (const p of rows) {
    const k = `${normaliseName(p.name)}|${p.pos}`;
    if (!pool.byName.has(k)) pool.byName.set(k, []);
    pool.byName.get(k).push(p);
  }
  return pool;
}

/**
 * The app's player for a name read off a screenshot. Defenses resolve by NFL
 * team; people by exact name and position, then — for nicknames like "Bam"
 * Knight — by surname, position and NFL team together, but only when exactly
 * one player fits.
 */
export function resolvePlayer(e) {
  if (!e?.name) return null;
  const { rows, byName } = playerPool();
  const pos = e.pos || null;
  const nfl = nflAbbr(e.nfl);
  if (pos === 'DEF' || (!pos && /defen|d\/st/i.test(e.name))) {
    const want = teamKey(e.name);
    return rows.find((p) => p.pos === 'DEF' && (p.nfl_team === nfl || (want && teamKey(p.name).includes(want)))) ?? null;
  }
  const n = normaliseName(e.name);
  const candidates = pos ? (byName.get(`${n}|${pos}`) ?? []) : rows.filter((p) => normaliseName(p.name) === n);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    return candidates.find((p) => p.nfl_team === nfl)
      ?? (candidates.filter((p) => p.nfl_team).length === 1 ? candidates.find((p) => p.nfl_team) : null);
  }
  const last = surname(e.name);
  const fuzzy = rows.filter((p) => (!pos || p.pos === pos) && p.nfl_team && p.nfl_team === nfl && surname(p.name) === last);
  return fuzzy.length === 1 ? fuzzy[0] : null;
}

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v']);
function surname(name) {
  const words = String(name ?? '').toLowerCase().replace(/[^a-z\s-]/g, ' ').split(/\s+/).filter((w) => w && !SUFFIXES.has(w));
  return words.pop() ?? '';
}

/** player_id for an entry already in the league file. */
function entryId(entry) { return resolvePlayer(entry)?.player_id ?? null; }

function loadConfig(leagueKey) {
  const file = configPathFor(leagueKey);
  if (!file || !fs.existsSync(file)) {
    throw httpError(409, 'This league was not set up from a league file, so it cannot be updated from screenshots.',
      'Import it once with: node bin/oracle.mjs real league --file <your-league>.json');
  }
  return { file, cfg: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

const describe = (p) => p ? { name: p.name, pos: p.pos, nfl: p.nfl_team } : null;

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** "Oct 21, 4:43 am" -> epoch ms in the given season, or null. */
function parseWhen(when, season) {
  const m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{1,2}):(\d{2})\s*([ap])m/i.exec(when ?? '');
  if (!m || MONTHS[m[1].toLowerCase()] == null) return null;
  const month = MONTHS[m[1].toLowerCase()];
  let hour = Number(m[3]) % 12;
  if (m[5].toLowerCase() === 'p') hour += 12;
  // Jan-Feb moves belong to the year after the season started.
  return Date.UTC(season + (month < 2 ? 1 : 0), month, Number(m[2]), hour, Number(m[4]));
}

/**
 * Moves newest first, by their timestamps. Page order alone is wrong as soon
 * as screenshots are taken out of sequence, and a whole waiver run shares one
 * timestamp — within it, a row that drops a player must be newer than the row
 * that added him, since nobody drops a player they do not have yet. A row
 * whose time is hidden takes the time of the row above it.
 */
function newestFirst(transactions, season) {
  let last = null;
  const rows = transactions.map((t, i) => {
    const at = parseWhen(t.when, season) ?? last;
    last = at;
    return { t, i, at: at ?? -Infinity };
  });
  const key = (x) => normaliseName(x?.name ?? '');
  return rows.sort((a, b) => {
    if (a.at !== b.at) return b.at - a.at;
    const aDropsBAdd = a.t.drop?.name && key(a.t.drop) === key(b.t.add);
    const bDropsAAdd = b.t.drop?.name && key(b.t.drop) === key(a.t.add);
    if (aDropsBAdd && !bDropsAAdd) return -1;
    if (bDropsAAdd && !aDropsBAdd) return 1;
    return a.i - b.i;
  });
}

/**
 * Yahoo's completed scoreboard shows records that already include that week's
 * result. When the week number is missing, the reader often still reports
 * week = gamesPlayed + 1. Rewrite that to gamesPlayed when every scored
 * matchup agrees and the records on the page all total the same N.
 */
export function correctScoreboardWeek(extracted) {
  const parseGames = (record) => {
    const m = /^(\d+)-(\d+)(?:-(\d+))?/.exec(String(record ?? '').trim());
    if (!m) return null;
    return Number(m[1]) + Number(m[2]) + Number(m[3] ?? 0);
  };
  const records = [
    ...(extracted.standings ?? []).map((r) => parseGames(r.record)),
    ...(extracted.rosters ?? []).map((r) => parseGames(r.record)),
  ].filter((n) => n != null && n > 0);
  if (!records.length) return extracted;
  const games = records[0];
  if (!records.every((n) => n === games)) return extracted;

  const results = extracted.results ?? [];
  if (!results.length) return extracted;
  const weeks = [...new Set(results.map((r) => r.week))];
  if (weeks.length !== 1 || weeks[0] !== games + 1) return extracted;

  // A not-started week correctly uses week = games+1 with records totaling
  // games and empty/zero scores — leave that alone.
  const num = (x) => {
    const v = Number(String(x ?? '').replace(/[^0-9.]/g, ''));
    return Number.isFinite(v) ? v : 0;
  };
  if (!results.some((r) => num(r.scoreA) > 0 || num(r.scoreB) > 0)) return extracted;

  const week = games;
  const notes = [...(extracted.notes ?? []),
    `Week corrected from ${games + 1} to ${week}: records on a completed scoreboard already include that week's result.`];
  return {
    ...extracted,
    // All teams at N games means every matchup for week N is done.
    results: results.map((r) => ({ ...r, week, final: true })),
    schedule: (extracted.schedule ?? []).map((m) => (m.week === games + 1 ? { ...m, week } : m)),
    // Final week's records already include the result; applying them next to
    // the result would double-count wins. Results alone update W-L.
    standings: [],
    notes,
  };
}

/** Turn extracted data into reviewable changes against the league file. */
export function propose(leagueKey, extracted) {
  extracted = correctScoreboardWeek(extracted);
  const { cfg } = loadConfig(leagueKey);
  const teams = Object.keys(cfg.rosters ?? {});
  const findTeam = (name) => {
    const k = teamKey(name);
    if (!k) return null;
    return teams.find((t) => teamKey(t) === k) ?? teams.find((t) => teamKey(t).includes(k) || k.includes(teamKey(t))) ?? null;
  };
  // Who holds each player in the league file right now.
  const owner = new Map();
  for (const [team, entries] of Object.entries(cfg.rosters ?? {})) {
    for (const e of entries) { const id = entryId(e); if (id) owner.set(id, team); }
  }

  const changes = [];
  // Recent Moves lists the newest move first. A player picked up and dropped
  // again within the batch must end up dropped, so for each player only the
  // newest move counts; older halves are marked superseded, and moves are
  // applied oldest first.
  // seen: player -> the newer move about him, so an older half can say why it
  // no longer counts. pickedUp: player -> when he was added within the batch,
  // so a later drop of the same player can say the two cancel out.
  const seen = new Map();
  const pickedUp = new Map();
  const later = (m) => `${m.verb} again ${m.when ? `on ${m.when}` : 'later in these screenshots'}`;
  const txs = newestFirst(extracted.transactions ?? [], cfg.season).map(({ t, i, at }) => {
    const add = t.add?.name ? resolvePlayer(t.add) : null;
    const drop = t.drop?.name ? resolvePlayer(t.drop) : null;
    const addStale = add && seen.get(add.player_id);
    const dropStale = drop && seen.get(drop.player_id);
    if (add) seen.set(add.player_id, { when: t.when, verb: 'picked up' });
    if (drop) seen.set(drop.player_id, { when: t.when, verb: 'dropped' });
    if (add) pickedUp.set(add.player_id, t.when);
    const superseded = [
      addStale && `${add.name} was ${later(addStale)}, so this pickup no longer changes anything.`,
      dropStale && `${drop.name} was ${later(dropStale)}, so this drop no longer changes anything.`,
    ].filter(Boolean);
    return { t, i, at: Number.isFinite(at) ? at : null, rawAdd: add, rawDrop: drop, add: addStale ? null : add, drop: dropStale ? null : drop, superseded };
  }).reverse();
  // Who holds whom as the batch plays out, oldest move first. A hidden team
  // name is recovered from this, not just from the saved rosters: the team
  // that drops a player picked up earlier in the same batch is the team that
  // picked him up.
  const sim = new Map(owner);
  txs.forEach(({ t, i, at, rawAdd, rawDrop, add, drop, superseded }) => {
    let team = findTeam(t.team);
    let note = superseded.join(' ');
    if (!team && rawAdd && sim.has(rawAdd.player_id) && owner.get(rawAdd.player_id) === sim.get(rawAdd.player_id)) {
      team = sim.get(rawAdd.player_id); note = `${note} Team inferred: ${team} has ${rawAdd.name}.`.trim();
    }
    if (!team && rawDrop && sim.has(rawDrop.player_id)) { team = sim.get(rawDrop.player_id); note = `${note} Team inferred: ${team} held ${rawDrop.name}.`.trim(); }
    if (team) {
      if (rawDrop && sim.get(rawDrop.player_id) === team) sim.delete(rawDrop.player_id);
      if (rawAdd) sim.set(rawAdd.player_id, team);
    }
    if (!team && !add && !drop && superseded.length) { changes.push({ id: `t${i}`, kind: 'move', at, when: t.when, team: null, readAs: { team: t.team, add: t.add?.name || null, drop: t.drop?.name || null }, add: null, drop: null, status: 'already', note }); return; }
    const issues = [];
    const lost = (side) => t[side]?.name && !superseded.length && !(side === 'add' ? add : drop);
    if (lost('add')) issues.push(`can't find "${t.add.name}"${t.add.pos ? ` (${t.add.pos})` : ''}`);
    if (lost('drop')) issues.push(`can't find "${t.drop.name}"${t.drop.pos ? ` (${t.drop.pos})` : ''}`);
    if (!add && !drop && superseded.length) { changes.push({ id: `t${i}`, kind: 'move', at, team, readAs: { team: t.team, add: t.add?.name || null, drop: t.drop?.name || null }, add: null, drop: null, status: 'already', note }); return; }
    if (!team) issues.push(t.team ? `no team called "${t.team}"` : 'team name not visible');
    const applied = team && (!add || owner.get(add.player_id) === team) && (!drop || owner.get(drop.player_id) !== team);
    // Why a drop changes nothing: either it is already in the app, or the
    // player was picked up earlier in these same screenshots and the two cancel.
    const alreadyWhy = (d, tm) => d && pickedUp.has(d.player_id) && pickedUp.get(d.player_id) !== t.when && owner.get(d.player_id) !== tm
      ? `${d.name} was picked up ${pickedUp.get(d.player_id) ? `on ${pickedUp.get(d.player_id)}` : 'earlier in these screenshots'} and dropped here — the two cancel out, so the roster doesn't change.`
      : 'Already in the app.';
    changes.push({
      id: `t${i}`, kind: 'move', at, team, readAs: { team: t.team, add: t.add?.name || null, drop: t.drop?.name || null },
      add: describe(add), addId: add?.player_id ?? null, drop: describe(drop), dropId: drop?.player_id ?? null,
      fromTeam: add && owner.has(add.player_id) && owner.get(add.player_id) !== team ? owner.get(add.player_id) : null,
      when: t.when, status: issues.length ? 'problem' : applied ? 'already' : 'ready',
      note: [note, issues.join('; '), applied ? alreadyWhy(drop, team) : ''].filter(Boolean).join(' '),
    });
  });

  (extracted.rosters ?? []).forEach((r, i) => {
    const team = findTeam(r.team);
    const resolved = r.players.map((p) => ({ read: p, player: resolvePlayer(p), slot: (p.slot || 'BN').toUpperCase() }));
    const unresolved = resolved.filter((x) => !x.player).map((x) => x.read.name);
    const current = new Set((cfg.rosters?.[team] ?? []).map(entryId).filter(Boolean));
    const next = new Set(resolved.filter((x) => x.player).map((x) => x.player.player_id));
    const added = resolved.filter((x) => x.player && !current.has(x.player.player_id)).map((x) => x.player.name);
    const removed = (cfg.rosters?.[team] ?? []).filter((e) => { const id = entryId(e); return id && !next.has(id); }).map((e) => e.name);
    const rec = /^(\d+)-(\d+)(?:-(\d+))?/.exec(r.record ?? '');
    const cfgTeam = (cfg.teams ?? []).find((t) => t.name === team);
    const recordChange = rec && cfgTeam && (Number(rec[1]) !== (cfgTeam.wins ?? 0) || Number(rec[2]) !== (cfgTeam.losses ?? 0) || Number(rec[3] ?? 0) !== (cfgTeam.ties ?? 0))
      ? { wins: Number(rec[1]), losses: Number(rec[2]), ties: Number(rec[3] ?? 0) } : null;
    const issues = [];
    if (!team) issues.push(`no team called "${r.team}"`);
    if (!r.complete) issues.push('some rows were cut off, so the roster is not replaced (moves on it can still come from Recent Moves)');
    if (unresolved.length) issues.push(`can't find: ${unresolved.join(', ')}`);
    const rosterUsable = team && r.complete && !unresolved.length;
    changes.push({
      id: `r${i}`, kind: 'roster', team, readAs: { team: r.team },
      players: rosterUsable ? resolved.map((x) => ({ ...describe(x.player), id: x.player.player_id, slot: x.slot })) : null,
      added, removed, record: recordChange,
      status: !team ? 'problem' : (!rosterUsable && !recordChange) ? 'problem' : (!added.length && !removed.length && !recordChange && rosterUsable) ? 'already' : 'ready',
      note: [issues.join('; '), rosterUsable && !added.length && !removed.length ? 'Roster already matches; lineup slots will be refreshed.' : ''].filter(Boolean).join(' '),
    });
  });

  // Standings: one change per team whose record, points or waiver spot differ.
  (extracted.standings ?? []).forEach((row, i) => {
    const team = findTeam(row.team);
    const cfgTeam = (cfg.teams ?? []).find((t) => t.name === team);
    const rec = /^(\d+)-(\d+)(?:-(\d+))?/.exec(row.record ?? '');
    const num = (x) => { const v = Number(String(x ?? '').replace(/[^0-9.]/g, '')); return String(x ?? '').trim() && Number.isFinite(v) ? v : null; };
    const next = {};
    if (rec) Object.assign(next, { wins: Number(rec[1]), losses: Number(rec[2]), ties: Number(rec[3] ?? 0) });
    if (num(row.pointsFor) != null) next.pointsFor = num(row.pointsFor);
    if (num(row.pointsAgainst) != null) next.pointsAgainst = num(row.pointsAgainst);
    if (num(row.waiverPriority) != null) next.waiverPriority = Math.round(num(row.waiverPriority));
    const changed = cfgTeam ? Object.fromEntries(Object.entries(next).filter(([k, v]) => (cfgTeam[k] ?? null) !== v)) : next;
    // A record travels whole: 5-1 -> 6-1 changes only "wins", but "6-?" is
    // not something anyone can review.
    if (['wins', 'losses', 'ties'].some((k) => k in changed)) Object.assign(changed, { wins: next.wins, losses: next.losses, ties: next.ties });
    changes.push({
      id: `s${i}`, kind: 'standings', team, readAs: { team: row.team }, fields: changed,
      status: !team ? 'problem' : Object.keys(changed).length ? 'ready' : 'already',
      note: !team ? `no team called "${row.team}"` : Object.keys(changed).length ? '' : 'Already matches the app.',
    });
  });

  // Results: one change per matchup. A final result moves both records and
  // both points totals; it is stored per week, so the same scoreboard read
  // twice is recognised and never counts a win twice.
  (extracted.results ?? []).forEach((m, i) => {
    const a = findTeam(m.teamA), b = findTeam(m.teamB);
    const num = (x) => { const v = Number(String(x ?? '').replace(/[^0-9.]/g, '')); return Number.isFinite(v) ? v : null; };
    const sa = num(m.scoreA), sb = num(m.scoreB);
    // A week not yet started is a schedule, not a result: nothing to review.
    if (!m.final && !sa && !sb) return;
    const known = (cfg.results?.[m.week] ?? []).find((r) => (r.a === a && r.b === b) || (r.a === b && r.b === a));
    const issues = [];
    if (!a || !b) issues.push(`not a team in this league: ${[!a && m.teamA, !b && m.teamB].filter(Boolean).join(', ')}`);
    if (!m.final) issues.push('Not final yet - the week is still being played. Upload the scoreboard again once every game is over.');
    if (sa == null || sb == null) issues.push('score not readable');
    changes.push({
      id: `x${i}`, kind: 'result', team: null, week: m.week, readAs: { team: `Week ${m.week}` },
      a, b, scoreA: sa, scoreB: sb, final: !!m.final,
      status: issues.length ? 'problem' : known ? 'already' : 'ready',
      note: issues.length ? issues.join(' ') : known ? 'Result already recorded.' : '',
    });
  });

  // Schedule: one change per week, with every pairing read for it.
  const byWeek = new Map();
  // A scoreboard's pairings are schedule too, played or not: a "not started
  // yet" week 8 scoreboard is exactly where the week 8 opponents come from.
  const scheduleRows = [
    ...(extracted.schedule ?? []),
    ...(extracted.results ?? []).map((r) => ({ week: r.week, teamA: r.teamA, teamB: r.teamB })),
  ];
  for (const m of scheduleRows) {
    if (!Number.isInteger(m.week) || m.week < 1) continue;
    if (!byWeek.has(m.week)) byWeek.set(m.week, []);
    byWeek.get(m.week).push(m);
  }
  for (const [week, rows] of [...byWeek.entries()].sort((a, b) => a[0] - b[0])) {
    const pairs = [];
    const unknown = [];
    for (const m of rows) {
      const a = findTeam(m.teamA), b = findTeam(m.teamB);
      if (!a) unknown.push(m.teamA);
      if (!b) unknown.push(m.teamB);
      if (a && b && a !== b && !pairs.some(([x, y]) => [x, y].includes(a) || [x, y].includes(b))) pairs.push([a, b]);
    }
    const known = cfg.schedule?.[week] ?? [];
    const same = (p, q) => (p[0] === q[0] && p[1] === q[1]) || (p[0] === q[1] && p[1] === q[0]);
    const fresh = pairs.filter((p) => !known.some((q) => same(p, q)));
    changes.push({
      id: `w${week}`, kind: 'schedule', team: null, week, readAs: { team: `Week ${week}` }, pairs,
      status: unknown.length && !pairs.length ? 'problem' : fresh.length ? 'ready' : 'already',
      note: [unknown.length ? `not a team in this league: ${[...new Set(unknown)].join(', ')}` : '',
        !fresh.length && pairs.length ? 'Already in the app.' : '',
        week < (cfg.currentWeek ?? 1) ? 'A week already played.' : ''].filter(Boolean).join(' '),
    });
  }

  return {
    file: configPathFor(leagueKey),
    currentWeek: cfg.currentWeek ?? 1,
    screenshots: extracted.screenshots ?? [],
    notes: extracted.notes ?? [],
    // The reader counts rows before extracting; fewer moves than rows means it
    // skipped something, and that must be visible rather than silently lost.
    rowCheck: (() => {
      const counted = (extracted.screenshots ?? []).reduce((a, x) => a + (Number.isInteger(x.moveRows) ? x.moveRows : 0), 0);
      const read = (extracted.transactions ?? []).length;
      return counted ? { counted, read, missing: Math.max(0, counted - read) } : null;
    })(),
    changes,
  };
}

/** Write the accepted changes to the league file and re-import it. */
export function apply(leagueKey, { changes = [], currentWeek = null, screenshots = [], seenMoves = [] } = {}) {
  const { file, cfg } = loadConfig(leagueKey);
  const log_ = [];
  const findEntry = (team, id) => (cfg.rosters[team] ?? []).findIndex((e) => entryId(e) === id);
  const entryFor = (id, slot) => {
    const p = all('SELECT name, pos, nfl_team FROM players WHERE player_id = ?', [id])[0];
    return { name: p.name, pos: p.pos, slot, nfl: p.nfl_team };
  };

  for (const c of changes) {
    if (c.kind === 'move' && c.team && cfg.rosters[c.team]) {
      let slot = 'BN';
      if (c.dropId) {
        const i = findEntry(c.team, c.dropId);
        if (i >= 0) {
          const [gone] = cfg.rosters[c.team].splice(i, 1);
          // The newcomer inherits the slot when it is the same position, or a
          // bench/IR spot; a different-position starter slot is left for the
          // lineup optimiser rather than guessed at.
          if (c.add && (gone.pos === c.add.pos || ['BN', 'IR'].includes(gone.slot))) slot = gone.slot ?? 'BN';
          log_.push(`${c.team}: dropped ${gone.name}`);
        }
      }
      if (c.addId) {
        // Remove him wherever he is first — a trade, or a stale entry elsewhere.
        for (const [team, entries] of Object.entries(cfg.rosters)) {
          const i = entries.findIndex((e) => entryId(e) === c.addId);
          if (i >= 0 && team !== c.team) { entries.splice(i, 1); log_.push(`${team}: ${c.add.name} moved to ${c.team}`); }
        }
        if (findEntry(c.team, c.addId) < 0) { cfg.rosters[c.team].push(entryFor(c.addId, slot)); log_.push(`${c.team}: added ${c.add.name}`); }
        cfg.claimedElsewhere = (cfg.claimedElsewhere ?? []).filter((e) => entryId(e) !== c.addId);
      }
    }
    if (c.kind === 'roster' && c.team && cfg.rosters[c.team]) {
      if (c.players) {
        for (const p of c.players) {
          for (const [team, entries] of Object.entries(cfg.rosters)) {
            if (team === c.team) continue;
            const i = entries.findIndex((e) => entryId(e) === p.id);
            if (i >= 0) { entries.splice(i, 1); log_.push(`${team}: ${p.name} is now on ${c.team}`); }
          }
        }
        cfg.rosters[c.team] = c.players.map((p) => entryFor(p.id, p.slot));
        log_.push(`${c.team}: roster replaced (${c.players.length} players)`);
      }
      if (c.record) {
        const t = (cfg.teams ?? []).find((x) => x.name === c.team);
        if (t) { Object.assign(t, c.record); log_.push(`${c.team}: record ${c.record.wins}-${c.record.losses}${c.record.ties ? `-${c.record.ties}` : ''}`); }
      }
    }
  }
  // Absolute W-L from a standings row already includes this week's result; a
  // final result in the same batch must not also increment that team's record.
  const absoluteRecord = new Set(changes
    .filter((c) => c.kind === 'standings' && c.team && c.fields && 'wins' in c.fields)
    .map((c) => c.team));
  for (const c of changes) {
    if (c.kind === 'standings' && c.team) {
      const t = (cfg.teams ?? []).find((x) => x.name === c.team);
      if (t && c.fields && Object.keys(c.fields).length) {
        Object.assign(t, c.fields);
        log_.push(`${c.team}: ${Object.entries(c.fields).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      }
    }
    if (c.kind === 'result' && c.final && c.a && c.b && c.scoreA != null && c.scoreB != null) {
      cfg.results ??= {};
      const list = (cfg.results[c.week] ??= []);
      if (!list.some((r) => (r.a === c.a && r.b === c.b) || (r.a === c.b && r.b === c.a))) {
        list.push({ a: c.a, scoreA: c.scoreA, b: c.b, scoreB: c.scoreB });
        const ta = (cfg.teams ?? []).find((x) => x.name === c.a);
        const tb = (cfg.teams ?? []).find((x) => x.name === c.b);
        const credit = (t, own, opp) => {
          if (!t) return;
          if (!absoluteRecord.has(t.name)) {
            t.wins = (t.wins ?? 0) + (own > opp ? 1 : 0);
            t.losses = (t.losses ?? 0) + (own < opp ? 1 : 0);
            t.ties = (t.ties ?? 0) + (own === opp ? 1 : 0);
          }
          t.pointsFor = Math.round(((t.pointsFor ?? 0) + own) * 100) / 100;
          t.pointsAgainst = Math.round(((t.pointsAgainst ?? 0) + opp) * 100) / 100;
        };
        credit(ta, c.scoreA, c.scoreB);
        credit(tb, c.scoreB, c.scoreA);
        const winner = c.scoreA === c.scoreB ? 'tie' : `${c.scoreA > c.scoreB ? c.a : c.b} wins`;
        log_.push(`week ${c.week}: ${c.a} ${c.scoreA} - ${c.scoreB} ${c.b} (${winner})`);
      }
    }
    if (c.kind === 'schedule' && Number.isInteger(c.week) && c.pairs?.length) {
      cfg.schedule ??= {};
      // A pairing read for a week replaces whatever those two teams had that
      // week; pairings for teams not in the screenshot are kept.
      const inRead = new Set(c.pairs.flat());
      const kept = (cfg.schedule[c.week] ?? []).filter(([a, b]) => !inRead.has(a) && !inRead.has(b));
      cfg.schedule[c.week] = [...kept, ...c.pairs];
      log_.push(`week ${c.week}: ${c.pairs.map(([a, b]) => `${a} vs ${b}`).join('; ')}`);
    }
  }
  if (currentWeek && Number(currentWeek) !== cfg.currentWeek) {
    log_.push(`week ${cfg.currentWeek} → ${currentWeek}`);
    cfg.currentWeek = Number(currentWeek);
  }
  if (!log_.length) {
    // Nothing new, but the screenshots were still checked this far.
    if (seenMoves.length) recordUpdate(leagueKey, cfg.season, { changes, applied: [], screenshots, seenMoves });
    return { ok: true, applied: [], note: 'Nothing to change.' };
  }

  cfg._rosters = `${cfg._rosters ?? ''} ${new Date().toISOString().slice(0, 10)}: updated from screenshots in the app (${log_.length} changes).`.trim();
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
  const r = setupRealLeague(cfg);
  log.info(`applied ${log_.length} screenshot changes to ${file}`);
  recordUpdate(leagueKey, cfg.season, { changes, applied: log_, screenshots, seenMoves });
  return {
    ok: true, applied: log_,
    unmatched: r.rosters?.unmatched ?? [], contested: (r.rosters?.contested ?? []).map((x) => x.player),
  };
}

// ---------------------------------------------------------------------------
// Update history
// ---------------------------------------------------------------------------

const HISTORY_KEEP = 25;
const historyKey = (leagueKey) => `import_log:${leagueKey}`;

/**
 * Remember what each update applied, and the newest league move it carried.
 * That newest move is where the next screenshot of Recent Moves needs to
 * reach back to — anything older is already in. Kept in the app database,
 * not the league file, so it stays out of the repository like the rosters.
 */
function recordUpdate(leagueKey, season, { changes, applied, screenshots, seenMoves = [] }) {
  // The newest move READ, not just the newest one applied: a move that changed
  // nothing (a pickup and drop that cancel out, or one already in the app) is
  // still covered by the screenshot, and the next one need not reach past it.
  const moves = [
    ...seenMoves.map((m) => ({ when: m.when, team: m.team, add: m.add, drop: m.drop })),
    ...changes.filter((c) => c.kind === 'move' && (c.add || c.drop))
      .map((c) => ({ when: c.when, team: c.team, add: c.add?.name ?? null, drop: c.drop?.name ?? null })),
  ];
  const timed = moves.map((c) => ({ c, at: parseWhen(c.when, season) })).filter((x) => x.at != null).sort((a, b) => b.at - a.at);
  const newest = timed[0]?.c ?? null;
  const entry = {
    at: Date.now(),
    applied,
    kinds: [...new Set(changes.map((c) => c.kind))],
    screenshots: (screenshots ?? []).map((s) => s.summary).filter(Boolean).slice(0, 12),
    newestMove: newest ? {
      when: newest.when, team: newest.team,
      add: newest.add ?? null, drop: newest.drop ?? null,
    } : null,
  };
  let log_ = [];
  try { log_ = JSON.parse(meta.get(historyKey(leagueKey)) ?? '[]'); } catch { /* start over */ }
  meta.set(historyKey(leagueKey), JSON.stringify([entry, ...log_].slice(0, HISTORY_KEEP)));
}

/** Past updates, newest first, and the newest league move seen across them. */
export function updateHistory(leagueKey) {
  let entries = [];
  try { entries = JSON.parse(meta.get(historyKey(leagueKey)) ?? '[]'); } catch { /* none */ }
  const season = Number(get('SELECT season FROM leagues WHERE league_key = ?', [leagueKey])?.season) || new Date().getFullYear();
  const newestMove = entries.map((e) => e.newestMove).filter(Boolean)
    .map((m) => ({ ...m, at: parseWhen(m.when, season) })).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0] ?? null;
  return { entries, newestMove };
}
