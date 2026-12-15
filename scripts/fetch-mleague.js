// 抓取 M-League 前一日（日本时间）队伍及个人得分情况
// 数据源：M-League 官网数据接口（底层为麻雀王国API，无需鉴权、无反爬）
//   https://m-league.jp/api/mleague/data?kind=games    全季赛程与逐场结果（含每位选手素点pt与顺位）
//   https://m-league.jp/api/mleague/data?kind=ranking  最新队伍/个人总排名
// 有比赛时统计当日结果，写入 mleague.json 供页面展示；无比赛时 hasGames=false。
const fs = require('fs');
const path = require('path');

const API = 'https://m-league.jp/api/mleague/data?kind=';
const JST = 9 * 3600 * 1000; // 日本时间 UTC+9

// API 日期转日本时间日期（如 2026-11-23T15:00Z => 2026-11-24 JST）
const jstDate = (iso) => new Date(new Date(iso).getTime() + JST).toISOString().slice(0, 10);

const round1 = (n) => Math.round(n * 10) / 10;

// ---------- 队标本地镜像 ----------
// M-League 图标外链响应 cache-control:max-age=0，且偶发加载失败会导致图标不显示。
// 抓取时把队标下载到仓库本地（同源、可缓存），JSON 里改存相对路径。
const ASSET_DIR = 'assets/mleague';
const localAssetPath = (remotePath) =>
  `${ASSET_DIR}/${remotePath.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._-]+/g, '_')}`;

async function mirrorTeamImages(remotePaths) {
  const map = {};
  fs.mkdirSync(ASSET_DIR, { recursive: true });
  for (const remotePath of remotePaths) {
    if (!remotePath || !remotePath.startsWith('/')) continue;
    const local = localAssetPath(remotePath);
    const dest = path.join(process.cwd(), local);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      map[remotePath] = local; // 已下载过则跳过
      continue;
    }
    try {
      const res = await fetch(`https://m-league.jp${remotePath}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('空文件');
      fs.writeFileSync(dest, buf);
      map[remotePath] = local;
    } catch (e) {
      console.log(`队标下载失败 ${remotePath}：${e.message}（保留外链）`);
    }
  }
  return map;
}

async function getJSON(kind) {
  const res = await fetch(API + kind, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`kind=${kind} HTTP ${res.status}`);
  const j = await res.json();
  if (j.stale) throw new Error(`kind=${kind} 数据暂不可用`);
  return j;
}

// ---------- 麻雀ウォッチ（mj-news.net）逐把明细 ----------
// 每场比赛的スタッツ页（https://mj-news.net/mleague/games/日期-a1 等）含：
//   内嵌 JSON：四人座位顺序与每局结束持点（相邻差值即该把得点失点）
//   <li> 明细：每把和了者/ツモ・ロン/点数/役/符翻，或流局与テンパイ名单
const MJW = { headers: { 'User-Agent': 'Mozilla/5.0' } };
const normName = (s) => s.replace(/\s+/g, '');

// 从月度日程页找指定日期所有比赛的スタッツ页链接
async function mjStatsLinks(date) {
  const html = await fetch(`https://mj-news.net/mleague/schedule/${date.slice(0, 7)}`, MJW).then((r) => r.text());
  const out = [];
  for (const m of html.matchAll(/href="(https:\/\/mj-news\.net\/mleague\/games\/(\d{4}-\d{2}-\d{2})-[ab]\d)"/g)) {
    if (m[2] === date && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

// 解析一场比赛的逐把数据
function parseMJStats(html) {
  const pm =
    html.match(/<div class="progwrap">[\s\S]*?<script type=['"]application\/json['"]>([\s\S]*?)<\/script>/) ||
    html.match(/<script type=['"]application\/json['"]>([\s\S]*?)<\/script>/);
  if (!pm) return null;
  const prog = JSON.parse(pm[1]);
  const seats = prog.teams.map((t) => t[0]); // 東南西北座位顺序
  const hands = [];
  for (let k = 1; k < prog.v.length; k++) {
    hands.push({ kyoku: prog.dates[k] || `#${k}`, delta: prog.v[k].map((x, i) => x - prog.v[k - 1][i]) });
  }

  // 逐把明细（和了/流局），按局名归组（ダブロン时同一局有多条）
  const byKyoku = {};
  for (const lm of html.matchAll(/<li>([\s\S]*?)<\/li>/g)) {
    const seg = lm[1];
    const hl = seg.match(/class="hl">([^<]+)</);
    if (!hl) continue;
    const ev = {};
    const winner = seg.match(/<b>([^<]+)<\/b>/);
    const hend = (seg.match(/class="hend[^"]*">([^<]+)</) || [])[1];
    if (winner) {
      ev.winner = winner[1];
      ev.type = hend || '';
      const hpt = seg.match(/class="hpt">([^<]+)</);
      if (hpt) ev.points = parseInt(hpt[1].replace(/,/g, ''), 10);
      const hy = seg.match(/class="hy">([\s\S]*?)<\/small>/);
      if (hy) {
        const yaku = [...hy[1].matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1]);
        if (yaku.length) ev.yaku = yaku.join('・');
        const hf = hy[1].match(/class="hf">([^<]+)</);
        if (hf) ev.fu = hf[1];
      }
    } else {
      ev.type = hend || '流局';
      const htp = seg.match(/class="htp">([^<]+)</);
      if (htp) ev.tenpai = htp[1].replace(/^テンパイ\s*/, '');
    }
    (byKyoku[hl[1]] ||= []).push(ev);
  }
  for (const h of hands) if (byKyoku[h.kyoku]) h.events = byKyoku[h.kyoku];

  return {
    nameKey: seats.map(normName).sort().join('|'),
    seats,
    hands,
  };
}

// 为官方当日比赛匹配逐把明细（按四位选手姓名集合匹配）
async function attachPerHand(games, date) {
  let links;
  try {
    links = await mjStatsLinks(date);
  } catch (e) {
    console.log(`mj-news 日程页获取失败：${e.message}（跳过逐把明细）`);
    return;
  }
  const parsed = [];
  for (const url of links) {
    try {
      const html = await fetch(url, MJW).then((r) => r.text());
      const st = parseMJStats(html);
      if (st) parsed.push({ url, ...st });
    } catch (e) {
      console.log(`mj-news スタッツ页获取失败 ${url}：${e.message}`);
    }
  }
  let matched = 0;
  for (const g of games) {
    const key = (g.players || []).map((p) => normName(p.name)).sort().join('|');
    const hit = parsed.find((s) => s.nameKey === key);
    if (hit) {
      Object.assign(g, { statsUrl: hit.url, seats: hit.seats, hands: hit.hands });
      matched++;
    }
  }
  return matched;
}

(async () => {
  const games = await getJSON('games');
  const ranking = await getJSON('ranking');

  // 目标日：取最近一个“当天所有比赛都已结束”的日本时间日期。
  // 不能只固定抓“昨天”，也不能逐日追赶缺口——M-League 有连续无比赛的日子
  // （例如 12-12、12-13），逐日推进会让页面停在没有比赛的日期上，
  // 真正有结果的最近一天迟迟不刷新。
  const stored = fs.existsSync('mleague.json') ? JSON.parse(fs.readFileSync('mleague.json', 'utf8')) : null;
  const byDate = {};
  for (const g of games.games || []) {
    if (!g.date) continue;
    const d = jstDate(g.date);
    (byDate[d] ||= []).push(g);
  }
  const completeDates = Object.keys(byDate)
    .filter((d) => byDate[d].length && byDate[d].every((g) => g.complete))
    .sort();
  const target =
    completeDates[completeDates.length - 1] ||
    new Date(Date.now() + JST).toISOString().slice(0, 10);

  const dayGames = (games.games || [])
    .filter((g) => g.complete && g.date && jstDate(g.date) === target)
    .sort((a, b) => (a.desk - b.desk) || (a.no - b.no)); // 先按卓位再按局次

  // 当日各队得分汇总
  const teams = {};
  for (const g of dayGames) {
    for (const p of g.players || []) {
      const t = (teams[p.team] ||= { team: p.team, img: p.teamImage || '', points: 0, games: 0, tops: 0, lasts: 0 });
      t.points += p.point;
      t.games += 1;
      if (p.rank === 1) t.tops += 1;
      if (p.rank === 4) t.lasts += 1;
    }
  }
  const teamDay = Object.values(teams)
    .map((t) => ({ ...t, points: round1(t.points) }))
    .sort((a, b) => b.points - a.points);

  // 逐把明细（麻雀ウォッチ，失败时自动跳过，不影响主数据）
  const matched = (await attachPerHand(dayGames, target)) || 0;
  if (matched) console.log(`已匹配 ${matched} 场逐把明细`);

  // 当日个人最佳（单局最高得分）
  const allPlayers = dayGames.flatMap((g) =>
    (g.players || []).map((p) => ({ ...p, desk: g.desk, no: g.no }))
  );
  const mvp = allPlayers.slice().sort((a, b) => b.point - a.point)[0] || null;

  // 最新总排名（groups 里第一组为个人スコア排名）
  const r = ranking.ranking || {};
  const scoreGroup = (r.groups || []).find((g) => /個人スコア/.test(g.name)) || (r.groups || [])[0];

  // 个人排名的 API 数据不含队伍，从全年比赛记录建选手→队伍映射补齐
  // 同时统计每位选手各顺位（1着/2着/3着/4着）的获得次数
  const playerTeam = {};
  const playerRanks = {};
  for (const g of games.games || []) {
    for (const p of g.players || []) {
      if (!p.name) continue; // 未开赛场次可能无选手信息
      playerTeam[normName(p.name)] = { team: p.team, img: p.teamImage || '' };
      if (!g.complete || !p.rank) continue;
      const rank = Number(p.rank);
      const rk = (playerRanks[normName(p.name)] ||= { first: 0, second: 0, third: 0, fourth: 0 });
      if (rank === 1) rk.first += 1;
      else if (rank === 2) rk.second += 1;
      else if (rank === 3) rk.third += 1;
      else if (rank === 4) rk.fourth += 1;
    }
  }

  const out = {
    fetchedAt: new Date().toISOString(),
    date: target, // 日本时间
    hasGames: dayGames.length > 0,
    gamesCount: dayGames.length,
    games: dayGames.map((g) => ({
      id: g.id,
      desk: g.desk, // 0=A卓 1=B卓
      no: g.no, // 当日第几局
      players: (g.players || [])
        .slice()
        .sort((a, b) => a.rank - b.rank)
        .map((p) => ({ rank: p.rank, name: p.name, team: p.team, img: p.teamImage || '', point: round1(p.point) })),
      ...(g.hands ? { statsUrl: g.statsUrl, seats: g.seats, hands: g.hands } : {}),
    })),
    teamDay,
    dayMVP: mvp && { name: mvp.name, team: mvp.team, img: mvp.teamImage || '', point: round1(mvp.point) },
    standings: {
      teams: (r.teams || []).map((t) => ({ rank: t.rank, name: t.name, img: t.image || '', points: t.points, games: t.games })),
      players: ((scoreGroup && scoreGroup.rows) || []).map((p) => {
        const t = playerTeam[normName(p.name)] || {};
        const rk = playerRanks[normName(p.name)] || {};
        return {
          rank: p.rank,
          name: p.name,
          team: t.team || '',
          img: t.img || '',
          points: p.value,
          first: rk.first || 0,
          second: rk.second || 0,
          third: rk.third || 0,
          fourth: rk.fourth || 0,
        };
      }),
    },
  };

  // 队标镜像到仓库本地（同源、可缓存），下载失败的保留外链
  const imgPaths = new Set();
  for (const g of games.games || []) for (const p of g.players || []) if (p.teamImage) imgPaths.add(p.teamImage);
  for (const t of r.teams || []) if (t.image) imgPaths.add(t.image);
  const imgMap = await mirrorTeamImages(imgPaths);
  const toLocal = (img) => (img && imgMap[img]) || img;
  for (const g of out.games) for (const p of g.players) p.img = toLocal(p.img);
  for (const t of out.teamDay) t.img = toLocal(t.img);
  if (out.dayMVP) out.dayMVP.img = toLocal(out.dayMVP.img);
  for (const t of out.standings.teams) t.img = toLocal(t.img);
  for (const p of out.standings.players) p.img = toLocal(p.img);

  // 内容与已存数据完全一致（忽略 fetchedAt 时间戳）时不写文件，
  // 避免 CI 每次运行都产生无变化的提交
  if (stored && stored.date === target && JSON.stringify({ ...stored, fetchedAt: undefined }) === JSON.stringify({ ...out, fetchedAt: undefined })) {
    console.log('数据无变化，跳过写入 mleague.json');
    return;
  }
  fs.writeFileSync('mleague.json', JSON.stringify(out, null, 2) + '\n');
  console.log(`日本时间 ${target}：${dayGames.length} 场比赛`);
  if (out.hasGames) {
    console.log('当日队伍得分:');
    for (const t of teamDay) console.log(`  ${t.team} ${t.points > 0 ? '+' : ''}${t.points}（${t.tops}着/${t.lasts}着）`);
    if (out.dayMVP) console.log(`当日最佳: ${out.dayMVP.name}（${out.dayMVP.team}）${out.dayMVP.point > 0 ? '+' : ''}${out.dayMVP.point}`);
  }
  console.log('已写入 mleague.json');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});