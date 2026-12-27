#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// Rebuilds the profile from live sources. No dependencies, Node 20+.
//
//   GitHub API            → merged/open PRs, per-org counts, in_review
//   salman-ch.netlify.app → changelog + now.json (llms.txt), same data as the site
//   data/profile.json     → everything a human decides
//
// Outputs
//   assets/terminal-{dark,light}.svg   animated header
//   README.md                          regions between <!--x:start--> / <!--x:end-->
//
// Animations are SMIL with full-state base values, so renderers that don't
// animate (GitHub mobile, some previews) still show the finished frame.
// Files are only written when their content changes, so the daily job only
// commits when something real moved.
// ─────────────────────────────────────────────────────────────────────────────
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const root = new URL('..', import.meta.url);
const at = (p) => new URL(p, root);
const data = JSON.parse(await readFile(at('data/profile.json'), 'utf8'));
const lc = (s) => String(s).toLowerCase();

// ── sources ──────────────────────────────────────────────────────────────────
async function search(query) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': `${data.user}-profile` };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const q = encodeURIComponent(query);
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const res = await fetch(`https://api.github.com/search/issues?q=${q}&per_page=100&page=${page}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${await res.text()}`);
    const { items } = await res.json();
    for (const i of items) {
      out.push({
        repo: i.repository_url.split('/repos/')[1],
        number: i.number,
        title: i.title,
        url: i.html_url,
        state: i.pull_request?.merged_at ? 'merged' : i.state === 'open' ? 'open' : 'closed',
      });
    }
    if (items.length < 100) break;
  }
  return out;
}

async function site() {
  try {
    const txt = await (await fetch(`${data.site}/llms.txt`, { signal: AbortSignal.timeout(15000) })).text();
    const sec = txt.split('## Changelog')[1]?.split('\n## ')[0] ?? '';
    const log = sec
      .split('\n')
      .map((l) => l.match(/^- (\d{4}-\d{2}(?:-\d{2})?) \[(\w+)\] (.*?)(?: (https?:\/\/\S+))?$/))
      .filter(Boolean)
      .map(([, date, type, text, href]) => ({ date, type, text, href }));
    const n = txt.match(/^Now: shipping (.+?); building (.+?); exploring (.+?)\. \(updated/m);
    return { log, now: n ? { shipping: n[1], building: n[2], exploring: n[3] } : null };
  } catch {
    return { log: [], now: null };
  }
}

// Lines in upstream release notes that credit this user, newest first.
// Uses data.releases alone if GitHub can't be reached.
async function credits() {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': `${data.user}-profile` };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const lists = await Promise.all(data.releaseRepos.map(async (repo) => {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`GitHub ${res.status} for ${repo} releases`);
    const name = repo.split('/')[1].replace(/-plugin$/, '');
    return (await res.json()).filter((r) => !r.draft).flatMap((r) => String(r.body ?? '')
      .split('\n')
      .filter((l) => lc(l).includes(`@${lc(data.user)}`) && /#\d+|\/pull\/\d+/.test(l))
      .map((l) => ({
        date: r.published_at,
        tag: `${name}-${r.tag_name.replace(`${name}-`, '').replace(/\.v[0-9a-f_]+$/, '')}`,
        text: l.trim().replace(/`/g, '').replace(/^[\s*-]+/, '').replace(/\s*(\(\[?#\d+.*|@\S+.*|by @.*|in https?:.*)$/, '').replace(/\s*\([^)]*\)$/, '').trim(),
      })));
  }));
  const live = lists.flat();
  // The API returns the latest 100 releases, so older credits stay listed in data.releases.
  const older = data.releases.filter((r) => !live.some((l) => l.tag === r.tag));
  return [...live, ...older].sort((a, b) => b.date.localeCompare(a.date));
}

const [prs, reviews] = await Promise.all([
  search(`author:${data.user} is:pr -user:${data.user}`),
  search(`reviewed-by:${data.user} is:pr -author:${data.user} -user:${data.user}`),
]).catch((e) => {
  console.error(`github: ${e.message}. Leaving files untouched.`);
  process.exit(0);
});
const fromSite = await site();
const notes = await credits().catch((e) => { console.error(`releases: ${e.message}. Using data.releases.`); return data.releases; });

const owner = (p) => lc(p.repo.split('/')[0]);
const isUpstream = (p) => owner(p) in data.upstream;
const upstream = prs.filter(isUpstream);
const merged = upstream.filter((p) => p.state === 'merged');
const inRepos = (p, repos) => repos.some((r) => lc(r) === lc(p.repo));
const count = (repos, state) => prs.filter((p) => inRepos(p, repos) && p.state === state).length;
const stats = {
  merged: merged.length,
  reviewed: reviews.filter(isUpstream).length,
  releases: new Set(notes.map((n) => n.tag)).size,
  orgs: [...new Set(merged.map((p) => data.upstream[owner(p)]))].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })),
  review: upstream.filter((p) => p.state === 'open').length,
};

// ── svg helpers ──────────────────────────────────────────────────────────────
const themes = {
  dark: { bg: '#0d1117', tile: '#161b22', glow: .13, panel: '#161b22', bar: '#1c2129', border: '#30363d', text: '#e6edf3', text2: '#b1bac4', muted: '#8b949e', faint: '#484f58', accent: '#2ec4b6', violet: '#a78bfa', amber: '#f5b544', green: '#4ade80', blue: '#79c0ff', rose: '#fb7185' },
  light: { bg: '#ffffff', tile: '#ffffff', glow: .09, panel: '#f6f8fa', bar: '#eaeef2', border: '#d0d7de', text: '#1f2328', text2: '#424a53', muted: '#656d76', faint: '#afb8c1', accent: '#0d9488', violet: '#7c3aed', amber: '#b45309', green: '#15803d', blue: '#0969da', rose: '#e11d48' },
};
const x = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const MONO = `ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace`;
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif`;
const f = (n) => +n.toFixed(3);

// ── header ───────────────────────────────────────────────────────────────────
function header(th) {
  const W = 880, H = 372, pad = 28;
  const up = (t, y) => `<animate attributeName="opacity" values="0;0;1" keyTimes="0;${f(t / (t + 0.4))};1" dur="${f(t + 0.4)}s" fill="freeze"/>${y ? `<animateTransform attributeName="transform" type="translate" values="0 ${y};0 ${y};0 0" keyTimes="0;${f(t / (t + 0.4))};1" dur="${f(t + 0.4)}s" fill="freeze"/>` : ''}`;

  const tiles = [
    [stats.merged, 'merged upstream PRs'],
    [stats.reviewed, 'pull requests reviewed'],
    [stats.releases, 'releases with my code'],
    [stats.orgs.length, 'open source projects'],
  ];
  const gap = 14, tw = (W - 2 * pad - gap * (tiles.length - 1)) / tiles.length;
  const tile = ([n, label], i) => {
    const tx = f(pad + i * (tw + gap));
    return `<g>${up(0.75 + i * 0.1, 8)}<rect x="${tx}" y="178" width="${f(tw)}" height="86" rx="10" fill="${th.tile}" stroke="${th.border}"/>
<text x="${f(tx + 18)}" y="220" font-size="34" font-weight="700" fill="url(#g)">${n}</text>
<text x="${f(tx + 18)}" y="246" font-size="14" fill="${th.muted}">${x(label)}</text></g>`;
  };

  // One chip per project, alphabetical, stretched to fill the row.
  const cg = 8, room = W - 2 * pad - cg * (stats.orgs.length - 1);
  const chars = stats.orgs.reduce((n, o) => n + o.length, 0);
  const size = Math.min(14, (room - stats.orgs.length * 16) / (chars * 0.6));
  const inner = (room - chars * size * 0.6) / stats.orgs.length;
  let cx = pad;
  const chips = stats.orgs.map((o) => {
    const w = o.length * size * 0.6 + inner;
    const s = `<rect x="${f(cx)}" y="280" width="${f(w)}" height="30" rx="15" fill="none" stroke="${th.border}"/><text x="${f(cx + w / 2)}" y="${f(295 + size * 0.35)}" font-size="${f(size)}" text-anchor="middle" fill="${th.text2}">${x(o)}</text>`;
    cx += w + cg;
    return s;
  });

  const cmd = 'whoami', px = pad + 14 * 8.4;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${x(`${data.name}. ${data.tagline} ${tiles.map((t) => t.join(' ')).join(', ')}: ${stats.orgs.join(', ')}.`)}">
<defs>
<linearGradient id="g" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="${th.accent}"/><stop offset="1" stop-color="${th.violet}"/></linearGradient>
<radialGradient id="a" cx="0" cy="0" r="1" gradientTransform="translate(90 40) scale(460 260)" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${th.accent}" stop-opacity="${th.glow}"/><stop offset="1" stop-color="${th.accent}" stop-opacity="0"/></radialGradient>
<radialGradient id="b" cx="0" cy="0" r="1" gradientTransform="translate(820 60) scale(420 260)" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="${th.violet}" stop-opacity="${th.glow}"/><stop offset="1" stop-color="${th.violet}" stop-opacity="0"/></radialGradient>
</defs>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="14" fill="${th.bg}"/>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="14" fill="url(#a)"/>
<rect x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="14" fill="url(#b)" stroke="${th.border}"/>
<circle cx="${pad + 6}" cy="27" r="5.5" fill="#ff5f57"/><circle cx="${pad + 25}" cy="27" r="5.5" fill="#febc2e"/><circle cx="${pad + 44}" cy="27" r="5.5" fill="#28c840"/>
<g font-family="${MONO}" font-size="14">
<text x="${pad}" y="70" fill="${th.accent}" xml:space="preserve">salman@env:~$</text>
<clipPath id="c"><rect x="${px}" y="54" height="24" width="90"><animate attributeName="width" values="0;0;90" keyTimes="0;.3;1" dur=".6s" fill="freeze"/></rect></clipPath>
<text x="${px}" y="70" fill="${th.text}" font-weight="600" clip-path="url(#c)">${cmd}</text>
</g>
<g font-family="${SANS}">
<g>${up(0.5, 6)}<text x="${pad}" y="118" font-size="38" font-weight="700" letter-spacing="-.5" fill="${th.text}">${x(data.name)}</text>
<text x="${pad}" y="150" font-size="17" fill="${th.text2}">${x(data.tagline)}</text></g>
${tiles.map(tile).join('\n')}
</g>
<g font-family="${MONO}">${up(1.2)}${chips.join('\n')}</g>
<g font-family="${SANS}" font-size="14">${up(1.35)}<circle cx="${pad + 5}" cy="339" r="4" fill="${th.green}"><animate attributeName="opacity" values="1;.35;1" dur="2.4s" repeatCount="indefinite"/></circle><text x="${pad + 18}" y="344" fill="${th.text2}">${x(data.now)}</text><text x="${W - pad}" y="344" text-anchor="end" fill="${th.muted}">${x(data.also)}</text></g>
</svg>`;
}

// ── README regions ───────────────────────────────────────────────────────────
const searchUrl = (repos, extra) => `https://github.com/search?type=pullrequests&q=${encodeURIComponent(`is:pr ${extra} author:${data.user} ${repos.map((r) => `repo:${r}`).join(' ')}`)}`;

function ossTable() {
  const lines = ['| &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp; | Project | Merged | What I did |', '| :-: | :-- | :-: | :-- |'];
  const covered = new Set();
  // Most merged first, so the order comes from the data.
  for (const o of [...data.oss].sort((a, b) => count(b.repos, 'merged') - count(a.repos, 'merged'))) {
    o.repos.forEach((r) => covered.add(lc(r)));
    const m = count(o.repos, 'merged');
    const open = count(o.repos, 'open');
    const cell = m ? `[${m}](${searchUrl(o.repos, 'is:merged')})` : open ? `[in&nbsp;review](${searchUrl(o.repos, 'is:open')})` : '–';
    lines.push(`| <img src="https://github.com/${o.avatar}.png?size=64" width="20" height="20" alt=""> | [**${o.name.replace(/ /g, '&nbsp;')}**](${o.href}) | ${cell} | ${o.what} |`);
  }
  const rest = merged.filter((p) => !covered.has(lc(p.repo)));
  const repos = [...new Set(rest.map((p) => p.repo))];
  if (repos.length) lines.push('', `<sub>Plus ${rest.length} more in ${repos.map((r) => `[${r}](https://github.com/${r})`).join(', ')}.</sub>`);
  return lines.join('\n');
}

function statsLine() {
  return `**${stats.merged}** merged upstream PRs across **${stats.orgs.length}** projects · **${stats.review}** in review · code in **Jenkins Weekly 2.565** and **LTS 2.568.1**`;
}

function changelog() {
  const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16).padStart(8, '0').slice(0, 7); };
  const verb = { ship: 'feat', merge: 'merge', win: 'win', role: 'chore', write: 'docs' };
  const top = [...fromSite.log].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
  if (!top.length) return null;
  const body = top.map((e) => `* ${fnv(e.date + e.text)}  ${e.date.padEnd(10)}  ${(verb[e.type] ?? e.type).padEnd(5)}  ${e.text}`).join('\n');
  return '```text\n$ git log --oneline --graph -8\n' + body + '\n```';
}

function region(src, name, content) {
  if (content == null) return src;
  const re = new RegExp(`(<!--${name}:start-->)[\\s\\S]*?(<!--${name}:end-->)`);
  return re.test(src) ? src.replace(re, `$1\n${content}\n$2`) : src;
}

// ── write ────────────────────────────────────────────────────────────────────
async function put(path, content) {
  const url = at(path);
  const old = await readFile(url, 'utf8').catch(() => null);
  if (old === content) return false;
  await writeFile(url, content);
  console.log(`wrote ${path}`);
  return true;
}

await mkdir(at('assets'), { recursive: true });
for (const [name, th] of Object.entries(themes)) {
  await put(`assets/terminal-${name}.svg`, header(th));
}
let readme = await readFile(at('README.md'), 'utf8');
readme = region(readme, 'stats', statsLine());
readme = region(readme, 'oss', ossTable());
readme = region(readme, 'log', changelog());
await put('README.md', readme);
console.log(`merged=${stats.merged} reviewed=${stats.reviewed} releases=${stats.releases} orgs=${stats.orgs.length} review=${stats.review} changelog=${fromSite.log.length}`);
