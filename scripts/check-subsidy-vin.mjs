#!/usr/bin/env node
/*
 * check-subsidy-vin.mjs
 *
 * 앱 사용자가 등록한 차대번호(VIN)로 무공해차 통합누리집 "전기자동차 보조금 지급여부 확인"을
 * 조회해 처리상태·지급 여부·지급 기관을 Supabase(subsidy_vin_checks)에 넣는다.
 * Oracle 서버가 매시 돌리고, 행마다 확인 주기가 지난 것만 다시 본다.
 *
 * - 요청·응답이 사이트 자체 암호화(pnp4web)라 실제 브라우저로 팝업을 열어 표를 읽는다.
 * - 기록이 없을 수도 있다 (보통 출고·등록 무렵 지급 신청이 들어가야 생김) → found=false.
 * - 사이트에 부담 주지 않게 한 번에 최대 MAX_PER_RUN 대, 사이사이 쉰다.
 *
 * env: SUPABASE_URL, SUPABASE_SECRET_KEY
 * 로컬 확인: node scripts/check-subsidy-vin.mjs --vin <VIN>  (Supabase 안 씀, 결과만 출력)
 */
import { chromium } from 'playwright';

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SECRET_KEY;
const PAGE_URL = 'https://ev.or.kr/nportal/buySupprt/initPsLocalInquiriesAction.do';
const MAX_PER_RUN = 40;
const HOUR = 3_600_000;
// 아직 지급 전이면 3시간마다, 지급까지 확인됐으면 하루 한 번만.
const RECHECK_MS = { pending: 3 * HOUR, paid: 24 * HOUR };

async function sb(path, init = {}) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`supabase ${path} ${res.status}: ${await res.text()}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

/** "지급" 이 들어가고 "미지급"·"미" 로 시작하지 않으면 지급된 것으로 본다. */
export function isPaid(text) {
  const t = String(text ?? '').replace(/\s/g, '');
  if (!t) return false;
  if (/^(미|N$|아니)/.test(t) || t.includes('미지급')) return false;
  return t === 'Y' || t.includes('지급') || t === '예';
}

async function openPage(browser) {
  const page = await browser.newPage({ locale: 'ko-KR' });
  await page.goto(PAGE_URL, { waitUntil: 'networkidle', timeout: 90_000 });
  await page.locator('button[data-target="modalPaymentCheck"]').first().click();
  await page.locator('#searchVhId').waitFor({ state: 'visible', timeout: 20_000 });
  return page;
}

async function lookup(page, vin) {
  const input = page.locator('#searchVhId');
  await input.fill('');
  await input.fill(vin);
  const resp = page.waitForResponse((r) => r.url().includes('PaymentList'), { timeout: 30_000 });
  await page.locator('#btnPaymentSearch').click();
  await resp;
  // 응답을 받은 뒤 표를 다시 그릴 시간.
  await page.waitForTimeout(800);
  const rows = await page.$$eval('#modalPaymentCheck table tbody tr', (trs) =>
    trs.map((tr) => [...tr.querySelectorAll('td')].map((td) => td.innerText.trim())),
  );
  const records = rows
    .filter((cells) => cells.length >= 5)
    .map(([vinCell, plate, status, paid, agency]) => ({ vin: vinCell, plate, status, paid, agency }));
  if (records.length === 0) {
    const text = rows.flat().join(' ');
    if (!/조회된 내용이 없습니다/.test(text)) throw new Error(`표를 못 읽었어요: ${text.slice(0, 80)}`);
  }
  return records;
}

function toRow(records) {
  const now = new Date().toISOString();
  if (records.length === 0) {
    return { checked_at: now, found: false, plate: null, status: null, paid: false, paid_text: null, agency: null, records: [], last_error: null };
  }
  // 같은 VIN 이 여러 줄이면 지급된 줄을 우선.
  const best = records.find((r) => isPaid(r.paid)) ?? records[0];
  return {
    checked_at: now,
    found: true,
    plate: best.plate || null,
    status: best.status || null,
    paid: isPaid(best.paid),
    paid_text: best.paid || null,
    agency: best.agency || null,
    records,
    last_error: null,
  };
}

function due(row, now) {
  if (!row.checked_at) return true;
  const age = now - Date.parse(row.checked_at);
  return age >= (row.paid ? RECHECK_MS.paid : RECHECK_MS.pending);
}

async function main() {
  const vinArg = process.argv.indexOf('--vin');
  if (vinArg > 0) {
    const browser = await chromium.launch();
    try {
      const page = await openPage(browser);
      console.log(JSON.stringify(toRow(await lookup(page, process.argv[vinArg + 1])), null, 2));
    } finally {
      await browser.close();
    }
    return;
  }

  if (!SB_URL || !SB_KEY) throw new Error('SUPABASE_URL / SUPABASE_SECRET_KEY 가 없어요');
  const all = (await sb('subsidy_vin_checks?select=user_id,vin,checked_at,paid&order=checked_at.asc.nullsfirst')) ?? [];
  const now = Date.now();
  const todo = all.filter((r) => due(r, now)).slice(0, MAX_PER_RUN);
  if (todo.length === 0) {
    console.log(`등록 ${all.length}대 · 확인할 차 없음`);
    return;
  }

  const browser = await chromium.launch();
  let ok = 0;
  let found = 0;
  try {
    let page = await openPage(browser);
    for (const r of todo) {
      try {
        const row = toRow(await lookup(page, r.vin));
        await sb(`subsidy_vin_checks?user_id=eq.${r.user_id}`, { method: 'PATCH', body: JSON.stringify(row) });
        ok++;
        if (row.found) found++;
      } catch (e) {
        console.warn(`${r.user_id.slice(0, 8)} 실패: ${e.message}`);
        await sb(`subsidy_vin_checks?user_id=eq.${r.user_id}`, {
          method: 'PATCH',
          body: JSON.stringify({ last_error: String(e.message).slice(0, 200) }),
        }).catch(() => {});
        // 팝업이 꼬였을 수 있으니 페이지를 새로 연다.
        await page.close().catch(() => {});
        page = await openPage(browser);
      }
      await new Promise((res) => setTimeout(res, 1500));
    }
  } finally {
    await browser.close();
  }
  console.log(`등록 ${all.length}대 · 확인 ${todo.length} · 성공 ${ok} · 기록 있음 ${found}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
