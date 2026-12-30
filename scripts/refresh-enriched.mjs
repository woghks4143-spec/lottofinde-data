/**
 * 당첨번호(enriched) 자동 갱신: GitHub Actions에서 매주 실행.
 * 1순위 동행복권 공식 사이트, 안 되면 2순위 smok95 공개 미러. 알고리즘/비공개 요소 없음.
 *
 * 추첨 날은 번호(20:41쯤) → 당첨금(20:49쯤) → 1등 판매점(21:00쯤) 차례로 올라온다. 나오는 대로 바로 저장한다.
 *
 * 이 저장소 루트에서 실행:
 *   node scripts/refresh-enriched.mjs                  새 회차 채우기
 *   node scripts/refresh-enriched.mjs --wait           추첨 직전이면 결과가 나올 때까지 기다렸다가 채우기
 *   node scripts/refresh-enriched.mjs --wait --publish 저장할 때마다 바로 커밋하고 올리기 (GitHub Actions 전용)
 *   node scripts/refresh-enriched.mjs --verify=1255    저장된 회차와 두 출처를 견주기만 하고 쓰지 않음
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ENR = path.join(process.cwd(), 'data', 'enriched');
const OFFICIAL = 'https://www.dhlottery.co.kr';
const MIRROR = 'https://smok95.github.io/lotto';

const FIRST_DAY = Date.UTC(2002, 11, 7);                    // 1회차 추첨일
const FIRST_DRAW = Date.UTC(2002, 11, 7, 20, 35) - 9 * 3600_000; // 토 20:35 KST
const DAY = 86_400_000;
const WEEK = 7 * DAY;
const LATE_AFTER = 90 * 60_000; // 추첨 뒤 이만큼 지나도 없으면 실패로 끝내 알림이 가게 한다
const LOOK_BACK = 5;            // 최근 이만큼은 빠진 회차·덜 찬 판매점을 다시 채운다

// --wait: GitHub 예약 실행은 보통 3~8시간 늦게 시작한다. 그래서 일찍 예약해 두고, 추첨 전에 시작되면 기다린다.
// 추첨 시각은 중계방송 때문에 바뀔 수 있다(1214회차는 밤 10시 30분쯤 추첨). 정해진 시각만 믿지 않고 앞뒤로 넉넉히 본다.
const PEEK_BEFORE = 2 * DAY;         // 추첨이 앞당겨졌을 수 있어 이만큼 전부터 다음 회차도 한 번 물어본다
const WAIT_BEFORE = 3 * 3600_000;    // 원래 시각 이만큼 전부터 기다린다(더 이르면 한 번만 보고 끝냄)
const WAIT_AFTER = 4.5 * 3600_000;   // 원래 시각 이만큼 뒤까지 계속 확인한다
const RUN_LIMIT = 5.6 * 3600_000;    // GitHub 한 번 실행 한도(6시간) 안에서 스스로 끝낸다
const STAGE_WAIT = 40 * 60_000;      // 번호나 당첨금을 받은 뒤 다음 자료를 이만큼 더 기다린다
const POLL_EARLY = 5 * 60_000;
const POLL = 60_000;

const METHOD = { 자동: 'auto', 수동: 'manual', 반자동: 'mixed' };

const drawDate = (n) => new Date(FIRST_DAY + (n - 1) * WEEK).toISOString().slice(0, 10);
const drawnAt = (n) => FIRST_DRAW + (n - 1) * WEEK;
const lastDrawn = (now = Date.now()) => Math.floor((now - FIRST_DRAW) / WEEK) + 1;

async function getJson(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { accept: 'application/json' } });
    if (!r.ok) { console.log(`  ${new URL(url).host} 응답 ${r.status}`); return null; }
    return JSON.parse(await r.text());
  } catch (e) {
    console.log(`  ${new URL(url).host} 실패: ${e.cause?.code ?? e.name}`);
    return null;
  }
}

const round6 = (v) => (typeof v === 'number' ? Math.round(v * 1e6) / 1e6 : v);

async function fromOfficial(n) {
  const main = await getJson(`${OFFICIAL}/lt645/selectPstLt645Info.do?srchLtEpsd=${n}`);
  const m = main?.data?.list?.find((x) => x.ltEpsd === n);
  if (!m) return null;
  // 당첨금이 나온 뒤에야 판매점이 올라온다
  const shops = m.rnk5WnNope > 0 && await getJson(`${OFFICIAL}/wnprchsplcsrch/selectLtWnShp.do?srchWnShpRnk=1&srchLtEpsd=${n}&srchShpLctn=`);
  const prize = (k) => ({ amount: m[`rnk${k}WnAmt`], winners: m[`rnk${k}WnNope`] });
  return {
    round: n,
    date: String(m.ltRflYmd).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3'),
    nums: [1, 2, 3, 4, 5, 6].map((i) => m[`tm${i}WnNo`]).sort((a, b) => a - b),
    bonus: m.bnsWnNo,
    firstWinAmount: m.rnk1WnAmt,
    firstWinners: m.rnk1WnNope,
    totalSales: m.wholEpsdSumNtslAmt ?? null,
    prizes: { first: prize(1), second: prize(2), third: prize(3), fourth: prize(4), fifth: prize(5) },
    methodCounts: { auto: m.winType1 ?? 0, manual: m.winType2 ?? 0, mixed: m.winType3 ?? 0 },
    topStores: (shops?.data?.list ?? []).filter((s) => s.draw === n && s.wnShpRnk === 1).map((s) => ({
      rank: 1, name: s.shpNm, address: s.shpAddr,
      method: METHOD[s.atmtPsvYnTxt] ?? 'unknown', lat: round6(s.shpLat), lng: round6(s.shpLot),
    })),
  };
}

async function fromMirror(n) {
  const res = await getJson(`${MIRROR}/results/${n}.json`);
  if (!res || !Array.isArray(res.numbers)) return null;
  const stores = await getJson(`${MIRROR}/winning-stores/${n}.json`);
  const d = res.divisions || [];
  const prize = (i) => (d[i] ? { amount: d[i].prize, winners: d[i].winners } : null);
  return {
    round: res.draw_no,
    date: (res.date || '').slice(0, 10),
    nums: res.numbers,
    bonus: res.bonus_no,
    firstWinAmount: d[0] ? d[0].prize : null,
    firstWinners: d[0] ? d[0].winners : null,
    totalSales: res.total_sales_amount ?? null,
    prizes: { first: prize(0), second: prize(1), third: prize(2), fourth: prize(3), fifth: prize(4) },
    methodCounts: {
      auto: res.winners_combination?.auto ?? 0,
      manual: res.winners_combination?.manual ?? 0,
      mixed: res.winners_combination?.semi_auto ?? 0,
    },
    topStores: Array.isArray(stores) ? stores.map((s) => ({
      rank: s.rank ?? 1, name: s.name, address: s.address,
      method: METHOD[s.combination] ?? s.method ?? 'unknown', lat: s.lat, lng: s.lng,
    })) : [],
  };
}

/** 어디까지 나왔나: 0 없음, 1 번호, 2 당첨금, 3 판매점까지 */
function levelOf(r) {
  if (!r) return 0;
  if (!(r.prizes?.fifth?.winners > 0)) return 1;
  return r.methodCounts && (r.topStores?.length ?? 0) >= (r.firstWinners ?? 0) ? 3 : 2;
}
const STAGE = ['', '번호', '당첨금', '1등 판매점'];

/** 아직 안 나온 칸은 비워 둔다. 앱은 methodCounts가 비어 있어야 나중에 다시 받아 간다. */
function settle(r, n) {
  if (levelOf(r) === 1) return { round: r.round, date: r.date, nums: r.nums, bonus: r.bonus, topStores: [] };
  // 하루가 지나도 판매점이 몇 곳 모자라면(578·634회차처럼) 있는 만큼 저장한다
  if (levelOf(r) === 2 && !(r.topStores.length && Date.now() - drawnAt(n) > DAY)) {
    const { methodCounts, ...rest } = r;
    return { ...rest, topStores: [] };
  }
  return r;
}

/** 이상한 값이면 이유를 돌려준다. */
function problem(r, n) {
  if (r.round !== n) return '회차가 다름';
  // 추첨이 다른 날로 옮겨질 수 있어 앞뒤 6일까지 받는다. 아직 오지 않은 날짜는 받지 않는다.
  const day = Date.parse(r.date);
  if (!(Math.abs(day - Date.parse(drawDate(n))) <= 6 * DAY) || day > Date.now() + 9 * 3600_000) return `추첨일이 이상함(${r.date})`;
  const all = [...r.nums, r.bonus];
  if (all.length !== 7 || new Set(all).size !== 7) return '번호 개수가 안 맞음';
  if (!all.every((v) => Number.isInteger(v) && v >= 1 && v <= 45)) return '번호가 1~45 밖';
  return null;
}

/** 공식 → 미러 차례로 받아 쓸 수 있는 첫 결과. */
async function load(n) {
  for (const [name, get] of [['공식', fromOfficial], ['미러', fromMirror]]) {
    const r = await get(n);
    if (!r) { console.log(`  ${n}회차 ${name}: 자료 없음`); continue; }
    const bad = problem(r, n);
    if (bad) { console.log(`  ${n}회차 ${name}: ${bad}`); continue; }
    return { name, r: settle(r, n) };
  }
  return null;
}

const fileOf = (n) => path.join(ENR, `${n}.json`);
const read = (n) => JSON.parse(fs.readFileSync(fileOf(n), 'utf8'));
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const IDX = path.join(ENR, 'index.json');
const readIndex = () => JSON.parse(fs.readFileSync(IDX, 'utf8'));
const kst = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(11, 16);

function save(n, r) {
  fs.writeFileSync(fileOf(n), JSON.stringify(r, null, 2));
  const idx = readIndex();
  idx.rounds = [...new Set([...idx.rounds, n])].sort((a, b) => b - a);
  idx.updatedAt = new Date().toISOString();
  idx.source = 'dhlottery official, smok95/lotto mirror';
  fs.writeFileSync(IDX, JSON.stringify(idx));
}

const have = (n) => (fs.existsSync(fileOf(n)) && readIndex().rounds.includes(n) ? read(n) : null);

/** 더 많이 나온 자료인지. 판매점이 끝내 모자란 회차는 한 곳이라도 늘면 새로 저장한다. */
const isBetter = (r, old) => levelOf(r) > levelOf(old)
  || (levelOf(r) === levelOf(old) && (r.topStores?.length ?? 0) > (old?.topStores?.length ?? 0));

// --publish: 저장할 때마다 바로 올린다. 홈페이지 서버도 같은 저장소에 올리므로 파일을 합치지 않고,
// 늘 저장소의 최신 상태에서 다시 시작해 더 찬 쪽만 남긴다.
const publishing = process.argv.includes('--publish');
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const why = (e) => String(e.stderr || e.message).trim().split('\n')[0];
const fresh = new Map(); // 이번 실행에서 받은 회차

/** 새로 받은 자료를 저장한다(--publish면 바로 올린다). 저장소에 이미 같거나 더 찬 자료가 있으면 false */
async function store(n, r) {
  if (!publishing) { save(n, r); return true; }
  fresh.set(n, r);
  for (let i = 1; ; i++) {
    try { git('fetch', '-q'); git('reset', '-q', '--hard', '@{u}'); } catch (e) { console.log(`  최신 상태 받기 실패: ${why(e)}`); }
    const todo = [...fresh].filter(([k, v]) => isBetter(v, have(k)));
    if (!todo.length) return false;
    for (const [k, v] of todo) save(k, v);
    git('add', '-A', 'data');
    git('commit', '-q', '-m', `auto: ${n}회차 ${STAGE[levelOf(r)]} 갱신`);
    try { git('push', '-q'); return true; } catch (e) {
      if (i < 3) continue;
      console.log(`::warning title=바로 올리기 실패::${why(e)} (끝날 때 다시 올립니다)`);
      return true;
    }
  }
}

async function verify(n) {
  const near = (a, b) => (typeof a === 'number' && typeof b === 'number' && !Number.isInteger(a) ? Math.abs(a - b) < 1e-4 : a === b);
  const flat = (o, p = '') => Object.entries(o ?? {}).flatMap(([k, v]) => (v && typeof v === 'object' ? flat(v, `${p}${k}.`) : [[p + k, v]]));
  const saved = new Map(flat(read(n)));
  let ok = true;
  for (const [name, get] of [['공식', fromOfficial], ['미러', fromMirror]]) {
    const r = await get(n);
    if (!r) { console.log(`::warning title=${n}회차 ${name}::받지 못함`); if (name === '공식') ok = false; continue; }
    const got = new Map(flat(r));
    const diff = [...new Set([...saved.keys(), ...got.keys()])].filter((k) => !near(saved.get(k), got.get(k)));
    console.log(`::notice title=${n}회차 ${name}::${diff.length ? `다른 칸 ${diff.length}개: ${diff.slice(0, 5).map((k) => `${k} ${saved.get(k)}→${got.get(k)}`).join(', ')}` : '저장된 값과 모두 같음'}`);
    if (diff.length && name === '공식') ok = false;
  }
  return ok;
}

async function refresh() {
  const wait = process.argv.includes('--wait');
  const started = Date.now();
  const last = lastDrawn();
  const to = drawnAt(last + 1) - started <= PEEK_BEFORE ? last + 1 : last;
  const late = [];
  let changed = 0;

  for (let n = Math.min(Math.max(...readIndex().rounds) + 1, last - LOOK_BACK + 1); n <= to; n++) {
    let old = have(n);
    let gotAt = null; // 이번 실행에서 마지막으로 새 자료를 받은 시각
    while (levelOf(old) < 3) {
      const got = await load(n);
      if (got && isBetter(got.r, old)) {
        const stored = await store(n, got.r);
        old = stored ? got.r : have(n);
        gotAt = Date.now();
        if (stored) {
          changed++;
          console.log(`::notice title=${n}회차 ${STAGE[levelOf(old)]} 저장(${got.name}) ${kst()}::${old.nums.join(', ')} + ${old.bonus}, 1등 판매점 ${old.topStores.length}곳`);
          if (old.date !== drawDate(n)) console.log(`::warning title=${n}회차 추첨일이 평소와 다름::${old.date}`);
        }
        if (levelOf(old) === 3) break;
      }
      const now = Date.now();
      const since = now - drawnAt(n);
      const keep = (since >= -WAIT_BEFORE && since < WAIT_AFTER) || (gotAt !== null && now - gotAt < STAGE_WAIT);
      if (!wait || !keep || now - started > RUN_LIMIT) break;
      await sleep(!old && since < 0 ? Math.min(POLL_EARLY, -since) : POLL);
    }
    if (!old && Date.now() - drawnAt(n) > LATE_AFTER) late.push(n);
  }

  console.log(changed ? `갱신 완료 (최신 ${readIndex().rounds[0]})` : '새 회차 없음.');
  if (late.length) {
    console.log(`::error title=당첨번호를 못 받음::${late.join(', ')}회차가 공식 사이트와 미러 어디에서도 안 받아집니다`);
    process.exitCode = 1;
  }
}

const v = process.argv.find((a) => a.startsWith('--verify='));
if (v) process.exitCode = (await verify(Number(v.split('=')[1]))) ? 0 : 1;
else await refresh();
