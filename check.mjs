import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const COMMUNITY_URL = 'https://portwatch-vi.xyz/data/community.json';
const TRACKER_URL = 'https://portwatch-vi.xyz/data/tracker.json';
const STATE_PATH = 'state.json';

const MIN_TESTERS = 25;
const LAB_RT = 'on';
const LADDER_SHARE = 30;
const LAB_PARTS = ['perf', 'render'];
const PART_FIELDS = { perf: ['fps'], render: ['render'] };
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const DRY_RUN = process.env.DRY_RUN === '1';
const NTFY_TOPIC = process.env.NTFY_TOPIC?.trim() || '';

if (!DRY_RUN && !NTFY_TOPIC) {
  console.error('Missing NTFY_TOPIC environment variable. Set it or run with DRY_RUN=1.');
  process.exit(1);
}

async function fetchJson(url) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(`${url}${sep}t=${Date.now()}`, {
    headers: { 'User-Agent': 'portwatch-notifier/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return res.json();
}

function modeEntry(entry, mode) {
  const m = entry?.modes?.[mode];
  if (m?.lab) return m;
  if (entry?.rt === mode && entry.lab) return entry;
  return m
    ? { lab: { playable: m.score >= LADDER_SHARE }, gta: { fps: m.fps, render: m.render } }
    : null;
}

function modeMissing(entry, mode) {
  const m = modeEntry(entry, mode);
  if (!m?.lab?.playable) return [];
  const has = (v) => v != null && v !== '' && Number.isFinite(+v);
  return LAB_PARTS.filter(
    (k) => !(PART_FIELDS[k].some((f) => has(m.gta?.[f])) || m.need?.[k] === 0)
  );
}

function modeTesters(entry, mode) {
  const m = entry?.modes?.[mode];
  return (entry.rt === mode ? m?.testers ?? entry.testers : m?.testers) || 0;
}

function modeUnderReview(entry, mode) {
  const m = entry?.modes?.[mode];
  return Boolean(m ? m.burst : entry?.rt === mode && entry.burst);
}

function modeCounts(entry, mode) {
  return (
    modeTesters(entry, mode) >= MIN_TESTERS &&
    !modeMissing(entry, mode).length &&
    !modeUnderReview(entry, mode)
  );
}

function viewForBuild(id, b) {
  const m = b.modes?.[LAB_RT];
  let score, testers, fps;

  if (b.rt === LAB_RT) {
    score = b.lab?.score;
    testers = m?.testers ?? b.testers;
    fps = b.fpsMedian ?? b.gta?.fps ?? m?.fpsMedian ?? m?.fps ?? null;
  } else if (m?.testers > 0) {
    score = m.lab?.score ?? m.score;
    testers = m.testers;
    fps = m.fpsMedian ?? m.gta?.fps ?? m.fps ?? null;
  } else {
    return null;
  }

  if (!Number.isFinite(score)) return null;
  if (!modeCounts(b, LAB_RT)) return null;

  // Qualify using the site's own combination filter: filters['NVIDIA+Windows'] only exists when
  // there are enough Windows+NVIDIA reports. Without filters, require both declared arrays to match.
  let hasWindows, hasNvidia, qualifies;
  if (b.filters && typeof b.filters === 'object') {
    qualifies = Boolean(b.filters['NVIDIA+Windows']);
    hasWindows = Boolean(b.filters.Windows || b.filters['NVIDIA+Windows']);
    hasNvidia = Boolean(b.filters.NVIDIA || b.filters['NVIDIA+Windows']);
  } else {
    hasWindows = Array.isArray(b.platforms) && b.platforms.includes('Windows');
    hasNvidia = Array.isArray(b.gpus) && b.gpus.includes('NVIDIA');
    qualifies = Boolean(hasWindows && hasNvidia);
  }

  return {
    id,
    name: b.name || id,
    repo: b.repo || '',
    score,
    testers: testers || 0,
    fps,
    qualifies,
    hasWindows,
    hasNvidia,
  };
}

function clickUrl(repo) {
  if (REPO_RE.test(repo || '')) return `https://github.com/${repo}`;
  return 'https://portwatch-vi.xyz/#race';
}

function formatMessage(b) {
  const fpsPart = Number.isFinite(b.fps) ? `${b.fps} fps` : 'fps n/a';
  const repoPart = b.repo || 'no repo';
  return `Lab ${b.score} · ${fpsPart} · ${b.testers} testers · ${repoPart}`;
}

async function sendNtfy(payload) {
  if (DRY_RUN) {
    console.log('[DRY_RUN] Notification:', JSON.stringify(payload, null, 2));
    return;
  }
  const res = await fetch('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: NTFY_TOPIC, ...payload }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`ntfy POST failed: HTTP ${res.status} ${body}`);
  }
  console.log(`Sent notification: "${payload.title}"`);
}

async function loadState() {
  if (!existsSync(STATE_PATH)) return null;
  const raw = await readFile(STATE_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  return {
    seenTop3: Array.isArray(parsed.seenTop3) ? parsed.seenTop3 : [],
    lastTop1: typeof parsed.lastTop1 === 'string' ? parsed.lastTop1 : null,
    checkedOn: typeof parsed.checkedOn === 'string' ? parsed.checkedOn : '',
  };
}

async function main() {
  let community, tracker;
  try {
    [community, tracker] = await Promise.all([
      fetchJson(COMMUNITY_URL),
      fetchJson(TRACKER_URL),
    ]);
  } catch (err) {
    console.warn(`Warning: failed to fetch PortWatch data (${err.message}). Exiting cleanly.`);
    process.exit(0);
  }

  if (!community?.builds || typeof community.builds !== 'object') {
    console.warn('Warning: community.json missing builds object. Exiting cleanly.');
    process.exit(0);
  }

  const nuked = new Set(
    (Array.isArray(tracker?.nukedBuilds) ? tracker.nukedBuilds : [])
      .map((n) => n?.lab)
      .filter(Boolean)
  );

  const ranked = [];
  for (const [id, b] of Object.entries(community.builds)) {
    if (!b || (b.status ?? 'testing') !== 'testing' || nuked.has(id)) continue;
    const view = viewForBuild(id, b);
    if (view) ranked.push(view);
  }

  ranked.sort((a, b) => b.score - a.score || b.testers - a.testers);

  console.log(`Top 5 (of ${ranked.length} counted builds):`);
  for (const [i, b] of ranked.slice(0, 5).entries()) {
    const q = b.qualifies ? 'WIN+NV' : `skip(${b.hasWindows ? 'WIN' : '-'}/${b.hasNvidia ? 'NV' : '-'})`;
    console.log(`  #${i + 1} ${b.name} (${b.id}) — score ${b.score}, ${b.testers} testers, ${q}`);
  }

  if (ranked.length === 0) {
    console.warn('Warning: ranked leaderboard is empty. Exiting cleanly.');
    process.exit(0);
  }

  const top3 = ranked.slice(0, 3);
  const currentTop1 = top3[0];
  const prevState = await loadState();
  const prevRaw = prevState ? await readFile(STATE_PATH, 'utf8') : null;
  const today = new Date().toISOString().slice(0, 10);

  if (!prevState) {
    const bestQualifyingIdx = top3.findIndex((b) => b.qualifies);
    const bestLine =
      bestQualifyingIdx >= 0
        ? `Best Windows+NVIDIA in top 3: ${top3[bestQualifyingIdx].name} (#${bestQualifyingIdx + 1}, ${top3[bestQualifyingIdx].score})`
        : 'No Windows+NVIDIA build in top 3';

    await sendNtfy({
      title: `PortWatch tracker is live — current #1: ${currentTop1.name} (${currentTop1.score})`,
      message: `${formatMessage(currentTop1)}\n${bestLine}`,
      priority: 3,
      tags: ['white_check_mark'],
      click: 'https://portwatch-vi.xyz/#race',
    });

    const nextState = {
      seenTop3: top3.map((b) => b.id),
      lastTop1: currentTop1.id,
      checkedOn: today,
    };
    await writeFile(STATE_PATH, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    console.log('Initialized state.json.');
    return;
  }

  const seenSet = new Set(prevState.seenTop3);
  const alerts = [];

  for (const [idx, b] of top3.entries()) {
    const rank = idx + 1;
    if (!b.qualifies) continue;

    if (rank === 1 && b.id !== prevState.lastTop1) {
      alerts.push({
        title: `🏆 New #1: ${b.name}`,
        message: formatMessage(b),
        priority: 4,
        tags: ['trophy'],
        click: clickUrl(b.repo),
      });
    } else if (rank >= 2 && !seenSet.has(b.id)) {
      alerts.push({
        title: `🔥 New in top 3 (#${rank}): ${b.name}`,
        message: formatMessage(b),
        priority: 3,
        tags: ['fire'],
        click: clickUrl(b.repo),
      });
    }
  }

  for (const alert of alerts) {
    await sendNtfy(alert);
  }
  if (alerts.length === 0) {
    console.log('No new alerts.');
  }

  for (const b of top3) seenSet.add(b.id);
  const nextState = {
    seenTop3: [...seenSet],
    lastTop1: currentTop1.id,
    checkedOn: today,
  };
  const nextRaw = JSON.stringify(nextState, null, 2) + '\n';
  if (nextRaw !== prevRaw) {
    await writeFile(STATE_PATH, nextRaw, 'utf8');
    console.log('Updated state.json.');
  } else {
    console.log('state.json unchanged.');
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
