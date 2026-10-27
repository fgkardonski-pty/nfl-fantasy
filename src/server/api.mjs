/**
 * The API surface.
 *
 * Every endpoint returns fully-computed, explained answers rather than raw
 * rows: the client is a rendering layer, not a second copy of the model. That
 * keeps one source of truth for every number and means the CLI, the war room,
 * and the test suite cannot disagree.
 */
import { Router, httpError, redirect, html } from './router.mjs';
import config from '../config.mjs';
import { all, get, run, meta, j, upsertMany } from '../db/index.mjs';
import * as S from '../service.mjs';
import { generateDemoLeague } from '../demo.mjs';
import * as oauth from '../providers/yahoo/oauth.mjs';
import * as yahoo from '../providers/yahoo/client.mjs';
import * as sync from '../providers/yahoo/sync.mjs';
import { JOBS, addNews } from '../research/jobs.mjs';
import { daemon } from '../research/daemon.mjs';
import { recommendPick, snakePicks, nextContestedPick, rostersFromPickOrder, seatForPick } from '../engine/draft.mjs';
import { computeVor, tierize, tierSummary } from '../engine/vor.mjs';
import { evaluateOffer } from '../engine/trades.mjs';
import { optimalLineup, lineupMarginals } from '../engine/optimizer.mjs';
import { positionalNeed } from '../engine/opponent.mjs';
import { syncSleeperDraft } from '../realdata.mjs';
import { logger } from '../util/log.mjs';
import { actionPlan } from '../actions.mjs';
import * as chat from '../chat.mjs';
import * as screenshots from '../screenshots.mjs';

const log = logger('api');

/** Resolve the active league or fail with an actionable message. */
function requireLeague(query = {}) {
  const key = query.league ?? S.activeLeagueKey();
  const league = key ? S.getLeague(key) : null;
  if (!league) {
    throw httpError(404, 'No league loaded.', 'Run "node bin/oracle.mjs demo" to seed a demo league, or connect your Yahoo account.');
  }
  return league;
}

const int = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : d; };

export function buildApi() {
  const r = new Router();

  // ---- Health & config ----------------------------------------------------

  r.get('/api/health', () => ({
    ok: true,
    version: '1.0.0',
    node: process.version,
    uptimeSec: Math.round(process.uptime()),
    ...S.healthReport(),
    daemon: daemon.status().running,
  }));

  r.get('/api/leagues', () => ({
    active: S.activeLeagueKey(),
    leagues: S.listLeagues(),
  }));

  r.post('/api/leagues/active', ({ body }) => {
    const key = body?.league_key;
    if (!key) throw httpError(400, 'league_key is required');
    if (!get('SELECT league_key FROM leagues WHERE league_key = ?', [key])) {
      throw httpError(404, `Unknown league ${key}`);
    }
    meta.set('active_league', key);
    S.invalidateOutlook();
    return { active: key };
  });

  r.get('/api/league', ({ query }) => {
    const league = requireLeague(query);
    return {
      ...league,
      teams: S.getTeams(league.league_key),
      myTeam: S.myTeam(league.league_key),
    };
  });

  /** Let the operator correct which team is theirs when Yahoo's flag is absent. */
  r.post('/api/league/my-team', ({ body, query }) => {
    const league = requireLeague(query);
    const key = body?.team_key;
    if (!key) throw httpError(400, 'team_key is required');
    run('UPDATE teams SET is_mine = 0 WHERE league_key = ?', [league.league_key]);
    run('UPDATE teams SET is_mine = 1 WHERE league_key = ? AND team_key = ?', [league.league_key, key]);
    S.invalidateOutlook();
    return { myTeam: S.myTeam(league.league_key) };
  });

  // ---- The war room -------------------------------------------------------

  r.get('/api/actions', ({ query }) => ({ ...actionPlan(requireLeague(query)), automaticRefresh: daemon.status().running }));

  r.get('/api/chat/status', () => ({ enabled: chat.isEnabled() }));

  // Update a hand-entered league from screenshots: read and propose, then
  // apply only what the manager ticked.
  r.get('/api/import/status', ({ query }) => {
    const league = requireLeague(query);
    return {
      available: Boolean(screenshots.configPathFor(league.league_key)), readerEnabled: chat.isEnabled(), week: league.current_week,
      history: screenshots.updateHistory(league.league_key),
    };
  });
  r.post('/api/import/screenshots', async ({ query, body }) => {
    const league = requireLeague(query);
    const extracted = await screenshots.extract(body?.images ?? []);
    return screenshots.propose(league.league_key, extracted);
  });
  r.post('/api/import/apply', ({ query, body }) => {
    const league = requireLeague(query);
    return screenshots.apply(league.league_key, {
      changes: body?.changes ?? [], currentWeek: body?.currentWeek ?? null, screenshots: body?.screenshots ?? [], seenMoves: body?.seenMoves ?? [],
    });
  });

  /**
   * Ask the assistant about a recommendation. Streams newline-delimited JSON so
   * the answer appears as it is written rather than after a long silence.
   */
  r.post('/api/chat', async ({ query, body, res }) => {
    const league = requireLeague(query);
    if (!chat.isEnabled()) {
      throw httpError(503, 'The assistant needs an Anthropic API key.', 'Set ANTHROPIC_API_KEY in .env and restart the server.');
    }
    if (!body?.message || typeof body.message !== 'string') throw httpError(400, 'Ask a question.');
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    const emit = (e) => { if (!res.writableEnded) res.write(JSON.stringify(e) + '\n'); };
    try {
      await chat.ask(league, { conversationId: body.conversationId ?? null, message: body.message }, emit);
    } catch (err) {
      logger('chat').warn(`chat failed: ${err.message}`);
      emit({ type: 'error', message: chat.describeError(err) });
    }
    res.end();
  });

  r.get('/api/warroom', ({ query }) => {
    const league = requireLeague(query);
    const week = int(query.week, league.current_week);
    const sims = Math.min(int(query.sims, config.sims.week), 60000);
    return S.warRoom(league, { week, sims });
  });

  r.get('/api/outlook', ({ query }) => {
    const league = requireLeague(query);
    const fresh = query.fresh === '1';
    const outlook = fresh ? S.seasonOutlook(league) : S.cachedOutlook(league);
    return {
      week: league.current_week,
      playoffTeams: league.num_playoff_teams,
      playoffStartWeek: league.playoff_start_week,
      standings: outlook.results,
      ready: outlook.ready !== false,
      reason: outlook.reason ?? null,
      note: outlook.note ?? null,
      teamsWithRosters: outlook.teamsWithRosters ?? null,
    };
  });

  // ---- Waivers ------------------------------------------------------------

  r.get('/api/waivers', ({ query }) => {
    const league = requireLeague(query);
    return S.waiverBoard(league, {
      week: int(query.week, league.current_week),
      limit: Math.min(int(query.limit, 25), 100),
    });
  });

  r.get('/api/rosters', ({ query }) => {
    const league = requireLeague(query);
    return S.rosterCompleteness(league, { week: int(query.week, league.current_week) });
  });

  r.get('/api/stream', ({ query }) => {
    const league = requireLeague(query);
    return S.streamDefenses(league, {
      week: int(query.week, league.current_week),
      limit: Math.min(int(query.limit, 12), 32),
    });
  });

  // ---- Trades -------------------------------------------------------------

  r.get('/api/trades', ({ query }) => {
    const league = requireLeague(query);
    return S.tradeBoard(league, {
      week: int(query.week, league.current_week),
      limit: Math.min(int(query.limit, 12), 40),
    });
  });

  /** Evaluate an offer that landed in your inbox. */
  r.post('/api/trades/evaluate', ({ body, query }) => {
    const league = requireLeague(query);
    const week = int(body?.week, league.current_week);
    const me = S.myTeam(league.league_key);
    const myRoster = S.project(league, S.rosterOf(league.league_key, me.team_key, week), week);
    const sendIds = new Set(body?.send ?? []);
    const receiveIds = body?.receive ?? [];
    if (!sendIds.size && !receiveIds.length) throw httpError(400, 'Provide send[] and receive[] player ids');

    const send = myRoster.filter((p) => sendIds.has(p.player_id));
    const receivePlayers = receiveIds
      .map((id) => get('SELECT * FROM players WHERE player_id = ?', [id]))
      .filter(Boolean);
    const receive = S.project(league, receivePlayers, week);

    return {
      ...evaluateOffer({
        myRoster, send, receive,
        rosterSlots: league.rosterSlots,
        weeksRemaining: Math.max(1, league.playoff_start_week - week),
      }),
      send: send.map((p) => ({ player_id: p.player_id, name: p.name, pos: p.pos, seasonMean: p.seasonMean })),
      receive: receive.map((p) => ({ player_id: p.player_id, name: p.name, pos: p.pos, seasonMean: p.seasonMean })),
    };
  });

  // ---- Opponent intelligence ---------------------------------------------

  r.get('/api/intel', ({ query }) => {
    const league = requireLeague(query);
    return S.intel(league, { week: int(query.week, league.current_week) });
  });

  r.get('/api/intel/:teamKey', ({ params, query }) => {
    const league = requireLeague(query);
    const week = int(query.week, league.current_week);
    const full = S.intel(league, { week });
    const dossier = full.dossiers.find((d) => d.team_key === params.teamKey);
    if (!dossier) throw httpError(404, `No dossier for team ${params.teamKey}`);
    const roster = S.project(league, S.rosterOf(league.league_key, params.teamKey, week), week);
    const { lineup } = optimalLineup(roster, league.slots, (p) => p.mean);
    return {
      ...dossier,
      ...positionalNeed(league.league_key, params.teamKey, league.rosterSlots, week),
      lineup,
      roster: roster.sort((a, b) => b.mean - a.mean),
      transactions: all(
        `SELECT t.*, p.name, p.pos FROM transactions t LEFT JOIN players p ON p.player_id = t.player_id
         WHERE t.league_key = ? AND t.team_key = ? ORDER BY t.ts DESC LIMIT 40`,
        [league.league_key, params.teamKey]
      ),
    };
  });

  // ---- Players ------------------------------------------------------------

  r.get('/api/players', ({ query }) => {
    const league = requireLeague(query);
    return S.playerBoard(league, {
      week: int(query.week, league.current_week),
      pos: query.pos || null,
      q: query.q || null,
      limit: Math.min(int(query.limit, 100), 400),
      availableOnly: query.available === '1',
    });
  });

  r.get('/api/player/:id', ({ params, query }) => {
    const league = requireLeague(query);
    const detail = S.playerDetail(league, params.id, { week: int(query.week, league.current_week) });
    if (!detail) throw httpError(404, `No player ${params.id}`);
    return detail;
  });

  // ---- Draft --------------------------------------------------------------

  r.get('/api/draft/board', ({ query }) => {
    const league = requireLeague(query);
    const week = 1;
    const numTeams = league.num_teams;
    const slot = Math.max(1, Math.min(numTeams, int(query.slot, 1)));
    const rounds = int(query.rounds, league.allSlots.length || 16);
    const pickNumber = int(query.pick, snakePicks(slot, numTeams, rounds)[0]);
    // The horizon is the next pick opponents choose BEFORE, not simply my next
    // pick: at the turn of a snake those are consecutive, and treating them as
    // two separate decisions leaves the board with no scarcity signal at all.
    const nextPick = nextContestedPick(pickNumber, slot, numTeams, rounds);

    // Everyone already drafted in this league's stored draft is off the board;
    // in a live draft the client posts the picks as they happen via `drafted`
    // (anyone taken) and `mine` (which of those went to MY roster). Without
    // `mine`, roster-need scoring silently has nothing to work with — every
    // live draft run through the UI would score every pick as if my roster
    // were still empty, which understates how much a position is already
    // covered as the draft goes on.
    const drafted = new Set(
      (query.drafted ? String(query.drafted).split(',') : [])
        .concat(all('SELECT player_id FROM draft_picks WHERE league_key = ? AND pick < ?', [league.league_key, pickNumber]).map((d) => d.player_id))
        .filter(Boolean)
    );
    const myKeys = new Set(
      (query.mine ? String(query.mine).split(',') : [])
        .concat(all('SELECT player_id FROM draft_picks WHERE league_key = ? AND team_key = ? AND pick < ?',
          [league.league_key, query.team_key ?? '', pickNumber]).map((d) => d.player_id))
        .filter(Boolean)
    );

    // One read of the player table, and one valuation pass over it. Both were
    // being done twice per board, and the second valuation re-ran the whole
    // positional-rank setup to price the handful of players already on my
    // roster.
    const allPlayers = all('SELECT * FROM players');
    const valued = S.draftValues(league, allPlayers);
    const projected = valued.filter((p) => !drafted.has(p.player_id));
    const myRoster = valued.filter((p) => myKeys.has(p.player_id));

    const opponents = S.getTeams(league.league_key)
      .filter((t) => !t.is_mine)
      .map((t) => ({ team_key: t.team_key, bias: {} }));

    const result = recommendPick({
      available: projected,
      myRoster,
      rosterSlots: league.rosterSlots,
      numTeams,
      pickNumber,
      nextPickNumber: nextPick,
      opponents,
      sims: Math.min(int(query.sims, config.sims.draft), 1500),
      limit: Math.min(int(query.limit, 15), 60),
    });

    // `all` is the entire scored player universe and `tiers` carries a full
    // copy of every player inside every tier — together roughly half a megabyte
    // the client never reads. Send the board and a tier SUMMARY instead.
    const { all: scoredAll, tiers, board: fullBoard, ...rest } = result;

    // Position filter. The board is the top N by score across every position,
    // so late in a draft the position you actually still need can be missing
    // from it entirely — and the filtering has to happen against the whole
    // scored universe, not against those top N, or asking for a kicker in
    // round three returns nothing at all.
    const posFilter = String(query.pos ?? '').trim().toUpperCase();
    const boardLimit = Math.min(int(query.limit, 15), 60);
    const board = posFilter && posFilter !== 'ALL'
      ? scoredAll.filter((p) => p.pos === posFilter).slice(0, boardLimit)
      : fullBoard;

    // Live-draft search. The board only shows the top N, but opponents
    // routinely take players well outside it — especially in later rounds and
    // whenever someone reaches. Without a way to find and mark those players,
    // the board keeps recommending people who are already gone, which is worse
    // than no board at all. Search covers the FULL scored pool, not the board.
    const q = String(query.q ?? '').trim().toLowerCase();
    const matches = q.length >= 2
      ? scoredAll
        .filter((p) => p.name.toLowerCase().includes(q))
        .slice(0, 25)
        .map((p) => ({
          player_id: p.player_id, name: p.name, pos: p.pos, nfl_team: p.nfl_team,
          posRank: p.posRank, tier: p.tier, status: p.status,
          mean: p.mean, vor: p.vor, vona: p.vona, adp: p.adp,
          score: p.score, survivalToNextPick: p.survivalToNextPick,
        }))
      : [];
    return {
      ...rest,
      board,
      posFilter: posFilter || null,
      // The starting lineup this league actually plays. Flex slots do not
      // appear in roster need — their demand is distributed across the
      // positions eligible to fill them — so without this the panel looks like
      // it has simply forgotten they exist.
      startingSlots: league.slots,
      pickNumber,
      nextPickNumber: nextPick,
      // Trimmed, not the full projection object — the client only renders name/pos.
      myRoster: myRoster.map((p) => ({ player_id: p.player_id, name: p.name, pos: p.pos })),
      matches,
      poolSize: scoredAll.length,
      // Without ADP the archetype curves have no positional rank to key off, so
      // every player at a position collapses to the same value and the board
      // silently becomes a meaningless list. That is far more dangerous than an
      // empty board, because it still looks authoritative — so say it loudly.
      adpCoverage: (() => {
        const ranked = scoredAll.filter((p) => p.adp != null).length;
        const startersNeeded = numTeams * league.slots.length;
        return {
          ranked,
          pool: scoredAll.length,
          needed: startersNeeded,
          sufficient: ranked >= startersNeeded,
        };
      })(),
      tierSummary: Object.fromEntries(
        Object.entries(tiers ?? {}).map(([pos, list]) => [
          pos,
          list.slice(0, 8).map((t) => ({ tier: t.tier, size: t.size, high: t.high, low: t.low, cliff: t.cliff })),
        ])
      ),
    };
  });

  /**
   * The whole draftable pool, small enough to search in the browser.
   *
   * Marking an opponent's pick previously cost a debounce plus a server round
   * trip per keystroke batch, which is far too slow when picks land every few
   * seconds — and a draft nobody can keep up with marking is a draft the board
   * is wrong about. Sent once, filtered locally, so search is instantaneous.
   *
   * Deliberately only the fields needed to FIND a player. Everything used to
   * value one still comes from the board endpoint, which knows what has already
   * been taken.
   */
  r.get('/api/draft/pool', ({ query }) => {
    const league = requireLeague(query);
    const season = league.season;
    const adp = new Map(
      all('SELECT player_id, adp FROM adp WHERE season = ?', [season]).map((r) => [r.player_id, r.adp])
    );
    const players = all('SELECT player_id, name, pos, nfl_team FROM players')
      .map((p) => ({
        i: p.player_id,
        n: p.name,
        p: p.pos,
        t: p.nfl_team ?? '',
        a: adp.get(p.player_id) ?? null,
      }))
      // Ranked players first, so a two-letter search surfaces someone
      // draftable rather than the alphabetically luckiest practice-squad body.
      .sort((x, y) => (x.a ?? 1e9) - (y.a ?? 1e9) || x.n.localeCompare(y.n));
    return { season, count: players.length, players };
  });

  /**
   * Commit a finished draft to the database.
   *
   * The draft room keeps its picks in the browser so it can stay instant under
   * a pick clock. That is the right place for them DURING a draft and the wrong
   * place afterwards: every season-long view — the war room, waivers, trades,
   * opponent dossiers — reads rosters from the database, so until this runs
   * they cannot see the team at all. Browser storage is also one cleared cache
   * away from losing a whole draft.
   *
   * Idempotent: committing twice replaces the same week's roster rather than
   * doubling it.
   */
  r.post('/api/draft/commit', ({ body, query }) => {
    const league = requireLeague(query);
    const week = int(body?.week, league.current_week ?? 1);
    const mine = Array.isArray(body?.mine) ? body.mine.filter(Boolean) : [];
    const drafted = Array.isArray(body?.drafted) ? body.drafted.filter(Boolean) : [];
    if (!mine.length) throw httpError(400, 'No players to save.', 'Mark your own picks with "I took" first.');

    const me = S.myTeam(league.league_key);
    if (!me) {
      throw httpError(400, 'No team is flagged as yours.',
        'Set one on the Data & Yahoo page, or run: node bin/oracle.mjs real league --file <league.json>');
    }

    const players = all('SELECT * FROM players').filter((p) => mine.includes(p.player_id));
    if (!players.length) throw httpError(400, 'None of those players are in the database.');

    // Record who starts, so the season views open on a legal lineup rather than
    // an unassigned pile.
    const valued = S.draftValues(league, players);
    const { lineup } = optimalLineup(valued, league.rosterSlots, (p) => p.mean);
    const slotOf = new Map();
    for (const s of lineup) {
      if (s.player && !s.player.__phantom) slotOf.set(s.player.player_id, s.slot);
    }

    run('DELETE FROM rosters WHERE league_key = ? AND team_key = ? AND week = ?',
      [league.league_key, me.team_key, week]);
    upsertMany('rosters',
      ['league_key', 'team_key', 'player_id', 'week', 'slot', 'is_starter', 'acquired'],
      players.map((p) => ({
        league_key: league.league_key,
        team_key: me.team_key,
        player_id: p.player_id,
        week,
        slot: slotOf.get(p.player_id) ?? 'BN',
        is_starter: slotOf.has(p.player_id) ? 1 : 0,
        acquired: 'draft',
      }),
      ), ['league_key', 'team_key', 'player_id', 'week']);

    // Every OTHER team's roster, rebuilt from the pick order.
    //
    // A snake draft's seat is fully determined by pick number and league size,
    // so the ordered pick log is enough to reconstruct all sixteen rosters. This
    // is what makes the rest of the platform work at all: without opponents
    // there is nothing to simulate a matchup against, no league to price a trade
    // in, and no field to compute playoff odds over — every one of those screens
    // was reporting zeroes.
    //
    // It needs the seat-to-manager map, which only the operator has. Without it
    // the seats are real but anonymous, and guessing which name sat where would
    // put the wrong roster on our week 1 opponent.
    const mySeat = int(body?.slot, 0) || null;
    const order = S.draftOrder(league.league_key);
    let opponents = { written: 0, teams: 0, skipped: null, verified: null };

    if (drafted.length && mySeat) {
      const rebuilt = rostersFromPickOrder(drafted, league.num_teams, { mySeat, mine });
      opponents.verified = rebuilt.verified;
      opponents.mismatch = rebuilt.mismatch;

      if (rebuilt.verified === false) {
        // A single unmarked pick shifts every later pick by one seat, so an
        // incomplete log yields sixteen rosters that are wrong in a way nothing
        // downstream can detect. Our own roster is known directly and is kept.
        opponents.skipped = 'pick-log-inconsistent';
      } else if (!order) {
        opponents.skipped = 'no-draft-order';
      } else {
        const teamByName = new Map(S.getTeams(league.league_key).map((t) => [t.name, t]));
        const known = new Set(all('SELECT player_id FROM players').map((r) => r.player_id));
        const rows = [];
        for (const [seat, ids] of rebuilt.seats) {
          const name = order[seat - 1];
          const team = name ? teamByName.get(name) : null;
          if (!team || team.team_key === me.team_key) continue;
          run('DELETE FROM rosters WHERE league_key = ? AND team_key = ? AND week = ?',
            [league.league_key, team.team_key, week]);
          const roster = ids.filter((id) => known.has(id))
            .map((id) => all('SELECT * FROM players WHERE player_id = ?', [id])[0]).filter(Boolean);
          if (!roster.length) continue;
          // Each opponent gets a legal starting lineup too, so their projection
          // reflects a lineup a manager would actually field.
          const oppValued = S.draftValues(league, roster);
          const oppLineup = optimalLineup(oppValued, league.rosterSlots, (x) => x.mean);
          const oppSlot = new Map();
          for (const sl of oppLineup.lineup) {
            if (sl.player && !sl.player.__phantom) oppSlot.set(sl.player.player_id, sl.slot);
          }
          for (const pl of roster) {
            rows.push({
              league_key: league.league_key, team_key: team.team_key, player_id: pl.player_id,
              week, slot: oppSlot.get(pl.player_id) ?? 'BN',
              is_starter: oppSlot.has(pl.player_id) ? 1 : 0, acquired: 'draft',
            });
          }
          opponents.teams++;
        }
        if (rows.length) {
          upsertMany('rosters',
            ['league_key', 'team_key', 'player_id', 'week', 'slot', 'is_starter', 'acquired'],
            rows, ['league_key', 'team_key', 'player_id', 'week']);
        }
        opponents.written = rows.length;
      }
    } else if (drafted.length) {
      opponents.skipped = 'no-slot';
    }

    // The full pick order, so "who else took whom" survives too. Now attributed
    // to the seat that actually made each pick rather than only to us.
    if (drafted.length) {
      const teamByName = order ? new Map(S.getTeams(league.league_key).map((t) => [t.name, t])) : null;
      const attribute = (i) => {
        if (mine.includes(drafted[i])) return me.team_key;
        if (!mySeat || opponents.verified === false || !teamByName) return null;
        const name = order[seatForPick(i + 1, league.num_teams) - 1];
        return teamByName.get(name)?.team_key ?? null;
      };
      run('DELETE FROM draft_picks WHERE league_key = ?', [league.league_key]);
      upsertMany('draft_picks', ['league_key', 'pick', 'round', 'team_key', 'player_id', 'cost'],
        drafted.map((id, i) => ({
          league_key: league.league_key,
          pick: i + 1,
          round: Math.floor(i / Math.max(1, league.num_teams)) + 1,
          team_key: attribute(i),
          player_id: id,
          cost: null,
        })), ['league_key', 'pick']);
    }

    S.invalidateOutlook();
    const starters = players.filter((p) => slotOf.has(p.player_id)).length;
    return {
      saved: players.length,
      starters,
      bench: players.length - starters,
      draftPicks: drafted.length,
      team: me.name,
      week,
      opponents,
    };
  });

  /**
   * Live draft state, read from Sleeper.
   *
   * The Yahoo draft needed every pick typed in under a thirty-second clock.
   * For a Sleeper league that whole step disappears: the board asks who has
   * been taken and gets an authoritative answer, including which picks are
   * ours and which seat we hold.
   */
  r.get('/api/draft/sync', async ({ query }) => {
    const league = requireLeague(query);
    const id = league.league_id;
    if (!league.league_key.startsWith('sleeper.')) {
      throw httpError(400, 'Live sync is only available for Sleeper leagues.',
        'A Yahoo draft has no public feed, so picks are marked by hand in the board.');
    }
    const r_ = await syncSleeperDraft(id, { username: meta.get(`sleeper_username:${league.league_key}`) ?? meta.get('sleeper_username') });
    if (!r_.ok) throw httpError(502, r_.note);
    return r_;
  });

  r.get('/api/draft/tiers', ({ query }) => {
    const league = requireLeague(query);
    const pos = query.pos || null;
    const pool = pos ? all('SELECT * FROM players WHERE pos = ?', [pos]) : all('SELECT * FROM players');
    const projected = S.draftValues(league, pool);
    const { players, levels, meta: m } = computeVor(projected, league.rosterSlots, league.num_teams);
    // Tier summaries carry their members, but only the fields a board needs.
    const tiers = tierSummary(tierize(players)).slice(0, 14).map((t) => ({
      tier: t.tier, size: t.size, high: t.high, low: t.low, cliff: t.cliff,
      players: t.players.map((p) => ({
        player_id: p.player_id, name: p.name, pos: p.pos, nfl_team: p.nfl_team,
        mean: Math.round(p.mean * 10) / 10, vor: Math.round(p.vor * 10) / 10,
        posRank: p.posRank, adp: p.adp,
      })),
    }));
    return { replacementLevels: levels, replacementMeta: m, tiers };
  });

  // ---- Yahoo --------------------------------------------------------------

  r.get('/api/yahoo/status', () => oauth.connectionStatus());

  // Browser-facing: a person clicking "Connect Yahoo" must never be shown raw
  // JSON. Every failure on this route renders a page that says what to do.
  r.get('/auth/yahoo', ({ res, query }) => {
    if (!config.secret) {
      html(res, 400, page('Set ORACLE_SECRET first', `
        <p>Yahoo refresh tokens are long-lived credentials to your real account, so this
        platform encrypts them at rest and refuses to store them without a key.</p>
        <p>Generate one and put it in your <code>.env</code> as <code>ORACLE_SECRET</code>:</p>
        <pre><code>node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"</code></pre>
        <p>Then restart the server and <a href="/auth/yahoo">try again</a>.</p>`));
      return;
    }
    if (!config.yahoo.configured) {
      html(res, 400, page('Yahoo is not configured', `
        <p>Create an app at
        <a href="https://developer.yahoo.com/apps/create/" target="_blank" rel="noopener">developer.yahoo.com</a>
        with the <strong>Fantasy Sports</strong> permission, then set
        <code>YAHOO_CLIENT_ID</code> and <code>YAHOO_CLIENT_SECRET</code> in your
        <code>.env</code>.</p>
        <p>The app's redirect URI must be exactly:</p>
        <pre><code>${escapeHtml(config.yahoo.redirectUri)}</code></pre>
        <p>Then restart the server and <a href="/auth/yahoo">try again</a>.</p>`));
      return;
    }
    try {
      const { url } = oauth.authorizeUrl({ access: query.write === '1' ? 'write' : 'read' });
      redirect(res, url);
    } catch (err) {
      html(res, 400, page('Could not start the Yahoo connection', `<code>${escapeHtml(err.message)}</code>`));
    }
  });

  r.get('/auth/yahoo/callback', async ({ res, query }) => {
    if (query.error) {
      html(res, 400, page('Yahoo declined',
        `<p><code>${escapeHtml(query.error)}</code></p>`
        + `<pre style="white-space:pre-wrap">${escapeHtml(oauth.explainOAuthError(query.error, query.error_description))}</pre>`));
      return;
    }
    if (!query.code) { html(res, 400, page('Missing code', 'Yahoo did not return an authorisation code.')); return; }
    try {
      await oauth.exchangeCode(query.code, query.state);
      const leagues = await yahoo.myLeagues().catch(() => []);
      const list = leagues.length
        ? `<ul>${leagues.map((l) => `<li><strong>${escapeHtml(l.name)}</strong> — ${l.num_teams} teams, week ${l.current_week} <code>${escapeHtml(l.league_key)}</code></li>`).join('')}</ul>`
        : '<p>No NFL leagues found on this account for the current season.</p>';
      html(res, 200, page('Yahoo connected', `<p>Your Yahoo account is connected and the credentials are encrypted at rest.</p>${list}<p><a href="/">Return to the war room</a> and run a sync.</p>`));
    } catch (err) {
      html(res, 400, page('Connection failed', `<code>${escapeHtml(err.message)}</code>`));
    }
  });

  /**
   * Manual connection, for when Yahoo will not redirect to a plain-HTTP
   * localhost callback. Returns the authorisation URL; the operator approves in
   * the browser and pastes back whatever the address bar ends up showing.
   */
  r.post('/api/yahoo/manual/start', ({ body }) => {
    if (!config.secret) {
      throw httpError(400, 'ORACLE_SECRET is not set.',
        'Credentials are encrypted at rest and refuse to be stored without a key.');
    }
    const { url, state } = oauth.authorizeUrl({ access: body?.write ? 'write' : 'read' });
    return { url, state, expiresInMinutes: 15 };
  });

  r.post('/api/yahoo/manual/finish', async ({ body }) => {
    const pasted = body?.pasted ?? body?.code;
    if (!pasted) throw httpError(400, 'Paste the redirect URL, or just the code.');
    const { code, state } = oauth.parseCallbackInput(pasted);
    if (!code) {
      throw httpError(400, 'No authorisation code found in that input.',
        'Paste the whole address bar contents from after you approved access — it contains "code=".');
    }
    await oauth.exchangeCode(code, state);
    const leagues = await yahoo.myLeagues().catch(() => []);
    return { connected: true, leagues };
  });

  r.post('/api/yahoo/disconnect', () => oauth.disconnect());

  r.get('/api/yahoo/leagues', async () => ({ leagues: await yahoo.myLeagues() }));

  r.post('/api/yahoo/sync', async ({ body }) => {
    const key = body?.league_key ?? S.activeLeagueKey();
    if (!key) throw httpError(400, 'league_key is required');
    const report = await sync.syncLeague(key, {
      includePlayers: body?.includePlayers !== false,
      includeHistory: body?.includeHistory !== false,
    });
    S.invalidateOutlook();
    return report;
  });

  // ---- Research -----------------------------------------------------------

  r.get('/api/research/status', () => ({
    ...daemon.status(),
    llm: Boolean(config.anthropicKey),
    odds: Boolean(config.oddsApiKey),
    provenance: all('SELECT source, endpoint, status, ok, ms, fetched_at FROM provenance ORDER BY fetched_at DESC LIMIT 30'),
    jobs: all('SELECT job, started_at, ended_at, ok, detail FROM job_runs ORDER BY started_at DESC LIMIT 25'),
  }));

  r.post('/api/research/run', async ({ body }) => {
    const job = body?.job;
    if (job && !JOBS[job]) throw httpError(400, `Unknown job ${job}. Known: ${Object.keys(JOBS).join(', ')}`);
    const results = job ? [await JOBS[job]()] : await Promise.all(Object.values(JOBS).map((f) => f()));
    S.invalidateOutlook();
    return { results };
  });

  r.post('/api/research/daemon', ({ body }) => {
    if (body?.action === 'start') daemon.start();
    else if (body?.action === 'stop') daemon.stop();
    else throw httpError(400, 'action must be "start" or "stop"');
    return daemon.status();
  });

  r.post('/api/news', ({ body }) => {
    if (!body?.headline) throw httpError(400, 'headline is required');
    return { id: addNews(body) };
  });

  // ---- Demo ---------------------------------------------------------------

  r.post('/api/demo/seed', ({ body }) => {
    const d = generateDemoLeague({
      season: int(body?.season, config.season),
      currentWeek: int(body?.week, 9),
      numTeams: int(body?.numTeams, 12),
      seed: int(body?.seed, config.seed),
    });
    S.invalidateOutlook();
    return { league_key: d.league.league_key, players: d.players.length, week: d.league.current_week };
  });

  return r;
}

function page(title, bodyHtml) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)} · Gridiron Oracle</title>
<style>body{background:#0a0e14;color:#d6deeb;font:15px/1.6 ui-sans-serif,system-ui,sans-serif;max-width:46rem;margin:8vh auto;padding:0 1.5rem}
h1{font-size:1.4rem;color:#7ee787}code{background:#141b26;padding:.15em .4em;border-radius:4px;color:#79c0ff;font-size:.9em}
a{color:#79c0ff}li{margin:.35em 0}
pre{background:#141b26;padding:.9rem 1rem;border-radius:6px;overflow-x:auto;border:1px solid #1e2938}
pre code{background:none;padding:0;color:#7ee787}p{margin:.9em 0}</style></head><body><h1>${escapeHtml(title)}</h1>${bodyHtml}</body></html>`;
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
