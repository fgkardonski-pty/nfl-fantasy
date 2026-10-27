/**
 * Update rosters from screenshots — for a league the app cannot sync yet.
 *
 * Paste or drop screenshots of the league platform, review what was read, tick
 * what is right, apply. The review step is the feature: a misread name applied
 * blind would corrupt every recommendation built on the roster it lands in.
 */
import { h, fill, api, loading, errorBox, badge, posEl, empty, ago } from '../util.js';

// Wide screenshots are scaled down by width only: a tall Recent Moves capture
// squeezed to fit a height limit would shrink every name past legibility.
const MAX_WIDTH = 1800;

// After an apply the page re-renders empty and ready for the next screenshot;
// this carries the result across that re-render so it can be confirmed once.
let flash = null;
// One paste listener for the page, replaced on every render — re-rendering in
// place must not stack a second one, or each paste would add every image twice.
let pasteHandler = null;

export async function render(root) {
  fill(root, loading());
  let status;
  try { status = await api('/api/import/status'); }
  catch (err) { fill(root, errorBox(err)); return; }

  const head = h('div.page-head', h('div',
    h('h2', 'Update league from screenshots'),
    h('div.sub', 'Until Yahoo’s API is connected, this is how the app learns about moves, records, waiver order and the schedule.')));

  if (!status.available) {
    return fill(root, head, empty('◇', 'This league syncs automatically', 'Screenshot updates are only for leagues entered by hand from a league file.'));
  }
  if (!status.readerEnabled) {
    return fill(root, head, errorBox({ message: 'Reading screenshots needs an Anthropic API key.', hint: 'Set ANTHROPIC_API_KEY in .env and restart the server.' }));
  }

  const images = [];
  const thumbs = h('div.shot-thumbs');
  const review = h('div');
  const readBtn = h('button.btn.primary', { disabled: true, onclick: () => read() }, 'Read screenshots');

  const addFile = (file) => {
    if (!file?.type?.startsWith('image/')) return;
    downscale(file).then((dataUrl) => {
      images.push(dataUrl);
      const idx = images.length - 1;
      thumbs.append(h('div.shot-thumb',
        h('img', { src: dataUrl, alt: `Screenshot ${idx + 1}` }),
        h('button.shot-remove', { title: 'Remove', onclick: (e) => { images[idx] = null; e.target.parentNode.remove(); sync(); } }, '✕')));
      sync();
    });
  };
  const sync = () => {
    const n = images.filter(Boolean).length;
    readBtn.disabled = !n;
    readBtn.textContent = n ? `Read ${n} screenshot${n === 1 ? '' : 's'}` : 'Read screenshots';
  };

  const fileInput = h('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true,
    onchange: (e) => { [...e.target.files].forEach(addFile); e.target.value = ''; } });
  const drop = h('div.drop-zone', {
    tabindex: 0,
    onclick: () => fileInput.click(),
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); },
    ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); [...e.dataTransfer.files].forEach(addFile); },
  },
  h('div.drop-big', 'Paste with Ctrl+V, drag screenshots here, or click to choose files'),
  h('div.small.mute', 'Works with Yahoo’s Recent Moves page, Standings (records, points and waiver order), the Schedule, matchup pages (full rosters) and waiver-report emails. Several at once is fine.'));

  // Snipping Tool copies to the clipboard, so pasting is the fast path.
  if (pasteHandler) document.removeEventListener('paste', pasteHandler);
  pasteHandler = (e) => {
    if (!root.isConnected || !location.hash.startsWith('#/update')) {
      document.removeEventListener('paste', pasteHandler); pasteHandler = null; return;
    }
    [...(e.clipboardData?.items ?? [])].filter((i) => i.type.startsWith('image/')).forEach((i) => addFile(i.getAsFile()));
  };
  document.addEventListener('paste', pasteHandler);

  // Start over without applying anything.
  const clearBtn = h('button.btn', { onclick: () => render(root) }, 'Clear');
  const onApplied = (r) => { flash = r; render(root); window.scrollTo(0, 0); };

  async function read() {
    const batch = images.filter(Boolean);
    readBtn.disabled = true;
    fill(review, loading(`reading ${batch.length} screenshot${batch.length === 1 ? '' : 's'}… this takes about a minute`));
    try {
      const proposal = await api('/api/import/screenshots', { method: 'POST', body: { images: batch.map((dataUrl) => ({ dataUrl })) } });
      fill(review, reviewList(proposal, status.week, onApplied));
    } catch (err) { fill(review, errorBox(err)); }
    sync();
  }

  const done = flash;
  flash = null;
  fill(root, head,
    done ? appliedCard(done) : null,
    lastUpdates(status.history),
    h('div.card', drop, fileInput, thumbs, h('div.row-flex.mt', readBtn, clearBtn,
      h('span.small.mute', 'Nothing changes until you review and apply.'))),
    review);
}

/** The proposed changes, each with a checkbox; problems are shown but cannot be ticked. */
function reviewList(p, week, onApplied) {
  const ready = p.changes.filter((c) => c.status === 'ready');
  const boxes = new Map();
  const result = h('div');
  const weekBox = h('input', { type: 'checkbox' });
  const applyBtn = h('button.btn.primary', { onclick: async () => {
    const chosen = p.changes.filter((c) => boxes.get(c.id)?.checked);
    const seen = p.changes.filter((c) => c.kind === 'move');
    if (!chosen.length && !weekBox.checked && !seen.length) return;
    applyBtn.disabled = true;
    fill(result, loading('updating the league…'));
    try {
      const r = await api('/api/import/apply', { method: 'POST', body: { changes: chosen, currentWeek: weekBox.checked ? week + 1 : null, screenshots: p.screenshots,
        // Every move read, applied or not, so the history knows how far back the
        // screenshots already reached.
        seenMoves: p.changes.filter((c) => c.kind === 'move').map((c) => ({ when: c.when, team: c.team ?? c.readAs.team, add: c.readAs.add, drop: c.readAs.drop })) } });
      onApplied(r);
    } catch (err) { fill(result, errorBox(err)); applyBtn.disabled = false; }
  } }, ready.length ? 'Apply ticked changes' : 'Mark as checked');

  const row = (c) => {
    const box = h('input', { type: 'checkbox', checked: c.status === 'ready' || null, disabled: c.status !== 'ready' || null });
    boxes.set(c.id, box);
    return h('label.todo', { class: c.status === 'ready' ? '' : 'inactive' },
      box,
      h('div.todo-body',
        h('div.todo-title',
          c.kind === 'move' ? h('span.when', c.when || 'time hidden') : null,
          h('b', c.team ?? c.readAs.team ?? 'Unknown team'),
          ({ move: moveText, roster: rosterText, standings: standingsText, schedule: scheduleText, result: resultText })[c.kind]?.(c) ?? null),
        c.note ? h('div.small', { class: c.status === 'problem' ? 'warnc' : 'dim' }, c.note) : null));
  };

  // Moves newest first, the way Yahoo lists them; then standings, schedule
  // and full rosters.
  const KIND_ORDER = { move: 0, result: 1, standings: 2, schedule: 3, roster: 4 };
  const ordered = [...p.changes].sort((a, b) =>
    (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9)
    || (b.at ?? -Infinity) - (a.at ?? -Infinity)
    || (a.week ?? 0) - (b.week ?? 0));
  const group = (status) => ordered.filter((c) => c.status === status);
  const problems = group('problem');
  const already = group('already');

  return h('div',
    h('div.section-head', h('h3', 'What the screenshots show'),
      h('span.note', p.screenshots.length ? p.screenshots.map((x, i) => `${i + 1}. ${x.summary}`).join('  ·  ') : '')),
    p.rowCheck?.missing ? h('div.card.warn.mb',
      h('div.todo-title', `⚠ The screenshot shows ${p.rowCheck.counted} moves, but only ${p.rowCheck.read} were read`),
      h('div.small.dim', 'Compare the list below with Yahoo. Click Read again to retry, or crop the screenshot to just the moves you are missing and add it.')) : null,
    !p.changes.length ? empty('◇', 'No league changes found in these screenshots') : null,

    ready.length ? h('div',
      h('div.group-head', h('b', `New — will be applied (${ready.length})`), h('span.small.mute', 'not in the app yet · untick anything that looks wrong')),
      h('div.card.todos', ...group('ready').map(row))) : null,

    problems.length ? h('div',
      h('div.group-head', h('b.warnc', `Needs a look (${problems.length})`), h('span.small.mute', 'couldn’t be matched safely, so they won’t be applied — the reason is under each one')),
      h('div.card.todos', ...problems.map(row))) : null,

    already.length ? h('details.more', { style: { marginTop: '14px' } },
      h('summary', `Already in the app (${already.length}) — nothing to do`),
      h('div.small.mute.mb', 'These moves were uploaded before, or a newer move in these screenshots replaces them.'),
      h('div.card.todos', ...already.map(row))) : null,

    p.notes.length ? h('div.explainer.mt', h('b', 'Couldn’t read everything: '), p.notes.join(' ')) : null,
    h('label.row-flex.mt.small', weekBox, `Also move the league to week ${week + 1} (do this once the week’s games are over)`),
    h('div.row-flex.mt', applyBtn),
    result);
}

function moveText(c) {
  return [
    c.add ? [h('span.verb.add', 'ADD'), ' ', posEl(c.add.pos), ' ', c.add.name] : null,
    c.drop ? [h('span.verb.drop', 'DROP'), ' ', posEl(c.drop.pos), ' ', c.drop.name] : null,
    !c.add && !c.drop ? h('span.mute', `${c.readAs.add ?? ''} ${c.readAs.drop ?? ''}`) : null,
    c.fromTeam ? h('span.small.mute', `(from ${c.fromTeam})`) : null,
  ];
}

const FIELD = { wins: 'W', losses: 'L', ties: 'T', pointsFor: 'points for', pointsAgainst: 'points against', waiverPriority: 'waiver priority' };
function standingsText(c) {
  const f = c.fields ?? {};
  const parts = [];
  if ('wins' in f) parts.push(`record ${f.wins}-${f.losses}${f.ties ? `-${f.ties}` : ''}`);
  for (const k of ['pointsFor', 'pointsAgainst', 'waiverPriority']) if (k in f) parts.push(`${FIELD[k]} ${f[k]}`);
  return h('span.dim', parts.length ? ` ${parts.join(' · ')}` : ' standings');
}

function resultText(c) {
  const fmt = (x) => (x == null ? '?' : Number(x).toFixed(2));
  const verdict = c.scoreA == null || c.scoreB == null ? '' : c.scoreA === c.scoreB ? ' — tie' : ` — ${c.scoreA > c.scoreB ? c.a : c.b} wins`;
  return h('span.dim', ` ${c.a ?? '?'} ${fmt(c.scoreA)} – ${fmt(c.scoreB)} ${c.b ?? '?'}${c.final ? verdict : ' (in progress)'}`);
}

function scheduleText(c) {
  return h('span.dim', ` ${c.pairs.map(([a, b]) => `${a} vs ${b}`).join(' · ')}`);
}

function rosterText(c) {
  const parts = [];
  if (c.added.length) parts.push(`+ ${c.added.join(', ')}`);
  if (c.removed.length) parts.push(`− ${c.removed.join(', ')}`);
  if (c.record) parts.push(`record ${c.record.wins}-${c.record.losses}${c.record.ties ? `-${c.record.ties}` : ''}`);
  return h('span.dim', ` roster${parts.length ? ': ' + parts.join(' · ') : ' and lineup slots'}`);
}

/** Scale very large screenshots down: smaller uploads, same legibility. */
function downscale(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_WIDTH / img.width);
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/png'));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

/**
 * What the app already knows, so the next screenshot starts where the last
 * one ended: the newest league move uploaded, then each past update.
 */
function lastUpdates(history) {
  const entries = history?.entries ?? [];
  const newest = history?.newestMove;
  if (!entries.length) {
    return h('div.explainer', h('b', 'No updates from this page yet. '),
      'After your first one, this shows the newest move the app has, so you know where to start the next screenshot.');
  }
  const moveText = (m) => `${m.team} ${[m.add ? `added ${m.add}` : null, m.drop ? `dropped ${m.drop}` : null].filter(Boolean).join(', ')}`;
  const when = (ts) => new Date(ts).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return h('div.card.mb',
    h('div.section-head', { style: { marginTop: 0 } }, h('h3', 'Last uploaded'),
      h('span.note', `last update ${ago(entries[0].at)}`)),
    newest
      ? h('div.todo-title', 'Newest league move in the app: ', h('b', newest.when), h('span.dim', ` — ${moveText(newest)}`))
      : h('div.small.dim', 'No dated moves uploaded yet (standings, schedules or rosters only).'),
    newest ? h('div.small.mute', `Next time, your Recent Moves screenshot only needs to reach back to ${newest.when}.`) : null,
    h('details.more', { style: { marginTop: '10px' } },
      h('summary', `Update history (${entries.length})`),
      h('div', ...entries.map((e) => h('div.history-entry',
        h('div.row-flex', h('b', when(e.at)), h('span.small.mute', e.applied.length ? `${e.applied.length} change${e.applied.length === 1 ? '' : 's'}` : 'checked — nothing new'),
          e.source === 'manual' ? badge('ENTERED BY HAND', 'dim') : null),
        e.screenshots?.length ? h('div.xs.mute', e.screenshots.join(' · ')) : null,
        h('ul.small.dim', e.applied.slice(0, 40).map((line) => h('li', line))),
        e.applied.length > 40 ? h('div.xs.mute', `…and ${e.applied.length - 40} more`) : null)))));
}

/** Shown once, at the top of the freshly reset page, after an apply. */
function appliedCard(r) {
  return h('div.card.accent.mb',
    h('div.todo-title', `✓ League updated — ${r.applied.length} change${r.applied.length === 1 ? '' : 's'}. Ready for the next screenshot.`),
    r.unmatched?.length ? h('div.small.warnc', `Not matched to a player: ${r.unmatched.join(', ')}`) : null,
    h('div.small.mute', 'What changed is in the update history below.'),
    h('a.btn.sm.mt-s', { href: '#/warroom' }, 'See this week’s plan →'));
}
