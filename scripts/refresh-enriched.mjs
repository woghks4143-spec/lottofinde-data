/**
 * 당첨번호(enriched) 자동 갱신: GitHub Actions에서 매주 실행.
 * 1순위 동행복권 공식 사이트, 안 되면 2순위 smok95 공개 미러. 알고리즘/비공개 요소 없음.
 *
 * 이 저장소 루트에서 실행:
 *   node scripts/refresh-enriched.mjs                  새 회차 채우기
 *   node scripts/refresh-enriched.mjs --wait           추첨 직전이면 결과가 나올 때까지 기다렸다가 채우기
 *   node scripts/refresh-enriched.mjs --verify=1255    저장된 회차와 두 출처를 견주기만 하고 쓰지 않음
 */
import fs from 'node:fs';
import path from 'node:path';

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
const WAIT_BEFORE = 3 * 3600_000;  // 추첨 이만큼 전부터만 기다린다(더 이르면 그냥 끝냄)
const FIRST_TRY = 10 * 60_000;     // 추첨 뒤 첫 확인
const STORES_BY = 45 * 60_000;     // 판매점 목록은 이때까지만 기다린다
const POLL = 3 * 60_000;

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
  const shops = await getJson(`${OFFICIAL}/wnprchsplcsrch/selectLtWnShp.do?srchWnShpRnk=1&srchLtEpsd=${n}&srchShpLctn=`);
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

/** 이상한 값이면 이유를 돌려준다. 당첨금 집계 전이면 저장하지 않고 다음 실행에 맡긴다. */
function problem(r, n) {
  if (r.round !== n) return '회차가 다름';
  if (r.date !== drawDate(n)) return `추첨일이 다름(${r.date})`;
  const all = [...r.nums, r.bonus];
  if (all.length !== 7 || new Set(all).size !== 7) return '번호 개수가 안 맞음';
  if (!all.every((v) => Number.isInteger(v) && v >= 1 && v <= 45)) return '번호가 1~45 밖';
  if (!(r.prizes.fifth?.winners > 0)) return '당첨금 집계 전';
  return null;
}

/** 공식 → 미러 차례로 받아 쓸 수 있는 첫 결과. */
async function load(n) {
  for (const [name, get] of [['공식', fromOfficial], ['미러', fromMirror]]) {
    const r = await get(n);
    if (!r) { console.log(`  ${n}회차 ${name}: 자료 없음`); continue; }
    const bad = problem(r, n);
    if (bad) { console.log(`  ${n}회차 ${name}: ${bad}`); continue; }
    return { name, r };
  }
  return null;
}

const fileOf = (n) => path.join(ENR, `${n}.json`);
const read = (n) => JSON.parse(fs.readFileSync(fileOf(n), 'utf8'));
const complete = (r) => (r.topStores?.length ?? 0) >= (r.firstWinners ?? 1);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const save = (n, r) => fs.writeFileSync(fileOf(n), JSON.stringify(r, null, 2));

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
  const idxPath = path.join(ENR, 'index.json');
  const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  const set = new Set(idx.rounds);
  const wait = process.argv.includes('--wait');
  const next = lastDrawn() + 1;
  if (wait && drawnAt(next) - Date.now() <= WAIT_BEFORE) {
    console.log(`${next}회차 추첨을 기다립니다.`);
    await sleep(drawnAt(next) + FIRST_TRY - Date.now());
  }
  const last = lastDrawn();
  const late = [];
  const changed = new Set();

  for (let n = Math.min(Math.max(...set) + 1, last - LOOK_BACK + 1); n <= last; n++) {
    let old = set.has(n) && fs.existsSync(fileOf(n)) ? read(n) : null;
    const since = () => Date.now() - drawnAt(n);
    while (!old || !complete(old)) {
      const got = await load(n);
      if (got && (!old || got.r.topStores.length > old.topStores.length)) {
        old = got.r;
        save(n, old);
        set.add(n);
        changed.add(n);
        console.log(`::notice title=${n}회차 저장(${got.name})::${old.nums.join(', ')} + ${old.bonus}, 1등 판매점 ${old.topStores.length}곳`);
        continue;
      }
      if (!wait || since() > (old ? STORES_BY : LATE_AFTER)) break;
      await sleep(POLL);
    }
    if (!old && since() > LATE_AFTER) late.push(n);
  }

  if (changed.size) {
    idx.rounds = [...set].sort((a, b) => b - a);
    idx.updatedAt = new Date().toISOString();
    idx.source = 'dhlottery official, smok95/lotto mirror';
    fs.writeFileSync(idxPath, JSON.stringify(idx));
    console.log(`갱신 완료: ${changed.size}개 (최신 ${idx.rounds[0]})`);
  } else {
    console.log('새 회차 없음.');
  }
  if (late.length) {
    console.log(`::error title=당첨번호를 못 받음::${late.join(', ')}회차가 공식 사이트와 미러 어디에서도 안 받아집니다`);
    process.exitCode = 1;
  }
}

const v = process.argv.find((a) => a.startsWith('--verify='));
if (v) process.exitCode = (await verify(Number(v.split('=')[1]))) ? 0 : 1;
else await refresh();
