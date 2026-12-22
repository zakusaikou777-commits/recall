/* ============================================================
   Recall — ほかの画面・ほかの PC の変更が重なったときのテスト（実ブラウザ）
     ・答え済みの項目を二重に数えない（集中復習・一覧）
     ・保存の最中に届いた変更が、あとから画面に出る
     ・「この日の状態から戻す」で、書き換わった項目も戻せる
   実行: node tests/e2e-live.mjs   （npm run test:e2e でも続けて走る。1分ほど）
   EXT=/別の場所 を付けると、その場所の拡張機能で試す（修正前との比べ用）
   ============================================================ */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EXT = process.env.EXT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function loadChromium() {
  for (const spec of ['playwright', '@playwright/test', 'playwright-core']) {
    try { const m = await import(spec); if (m.chromium) return m.chromium; if (m.default?.chromium) return m.default.chromium; } catch { /* 次を試す */ }
  }
  console.error('Playwright が見つかりません。プロジェクトのフォルダで次を実行してください:\n  npm install\n  npx playwright install chromium');
  process.exit(2);
}
const chromium = await loadChromium();

let pass = 0, fail = 0;
const errors = [];
const NET = /ERR_|Failed to load resource/;
const ok = (n, c, x) => { c ? pass++ : fail++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}` + (c || x === undefined ? '' : `\n      実際: ${JSON.stringify(x)}`)); };
const eq = (n, got, want) => ok(n, JSON.stringify(got) === JSON.stringify(want), got);
const section = (t) => console.log(`\n--- ${t} ---`);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true; } catch { /* まだ */ } await sleep(100); } return false; };

const ctx = await chromium.launchPersistentContext('', {
  headless: false, executablePath: process.env.RECALL_CHROME || undefined,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-sandbox']
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 20000 });
const base = `chrome-extension://${new URL(sw.url()).host}/library.html`;
const lib = await ctx.newPage();
let dialogs = [], answer = () => true;
lib.on('dialog', d => { dialogs.push(d.message()); (answer(d.message()) ? d.accept() : d.dismiss()).catch(() => {}); });
lib.on('pageerror', e => errors.push(e.message));
lib.on('console', m => { if (m.type() === 'error' && !NET.test(m.text())) errors.push('console: ' + m.text()); });

const T0 = Date.now();
let seq = 0;
/** 復習の時期が来ている項目（毎回ちがう id。前の節の保存がまだ同期に載る途中でも混ざらない） */
const mk = (title, more = {}) => ({ id: 'x' + (++seq), u: 'https://live.example/' + seq, t: title, n: '', c: 'c0', g: [], s: 1, f: 0, b: 1,
  d: T0 - 1000, cr: T0 - seq * 1000, rv: 2, iv: 0, kn: 0, knc: 0, up: T0 - 5000, ...more });
const start = async (list, hash) => {
  await lib.goto('about:blank');
  // 前の節の分を消す。裏の処理（同期に残っていた写しの取り込みなど）が途中だと戻ってくるので、
  // しばらく空のままなのを確かめてから入れる
  await until(async () => {
    await sw.evaluate(async () => { await chrome.storage.sync.clear(); await chrome.storage.local.clear(); });
    await sleep(700);
    return sw.evaluate(async () => {
      const [l, s] = [await chrome.storage.local.get(null), await chrome.storage.sync.get(null)];
      return !Object.keys(l).some(k => k.startsWith('L:')) && !Object.keys(s).some(k => k.startsWith('i:'));
    });
  }, 15000);
  await sw.evaluate(l => chrome.storage.local.set(Object.fromEntries(l.map(i => ['L:' + i.id, i]))), list);
  dialogs = []; answer = () => true;
  await lib.goto(`${base}#${hash}`);
  await until(async () => (await lib.locator('#list .card').count()) === list.length);
};
const get = (it) => sw.evaluate(async k => (await chrome.storage.local.get(k))[k], 'L:' + it.id);
/** 別の画面・ほかの PC で変わったことにする */
const elsewhere = (it, patch) => sw.evaluate(async ([k, p]) => {
  const x = (await chrome.storage.local.get(k))[k];
  await chrome.storage.local.set({ [k]: { ...x, ...p, up: Date.now() } });
}, ['L:' + it.id, patch]);
const ANSWERED = { rv: 3, b: 2, d: T0 + 7 * 86400000 };
const titles = () => lib.locator('#list .card a.title').allTextContents();
const card = (t) => lib.locator('#list .card', { hasText: t });
const focusTitle = async () => (await lib.locator('#focus').isVisible()) ? lib.locator('#fTitle').textContent() : '(終わり)';
const toast = async () => (await lib.locator('#toast').isVisible()) ? lib.locator('#toastMsg').textContent() : '';

section('答え済みの項目を二重に数えない');
{
  const [a, b, c, d] = [mk('一枚目'), mk('二枚目'), mk('三枚目'), mk('四枚目')];
  await start([a, b, c, d], 'review');
  await lib.click('#startReview');
  await until(async () => (await focusTitle()) === '一枚目');
  await elsewhere(b, ANSWERED);
  await sleep(700);
  await lib.click('#fOk');
  ok('まだ出ていない答え済みの項目は飛ばす', await until(async () => (await focusTitle()) === '三枚目', 4000), await focusTitle());
  eq('飛ばした項目の回数は、ほかで答えた1回だけ', (await get(b)).rv, 3);
  eq('この画面で答えた項目は1回数える', (await get(a)).rv, 3);
  // カードを出しているあいだに、ほかで答えられた
  if ((await focusTitle()) === '三枚目') {
    await elsewhere(c, ANSWERED);
    await sleep(700);
    await lib.click('#fOk');
    await until(async () => (await focusTitle()) === '四枚目', 4000);
  }
  await sleep(300);
  const c2 = await get(c);
  eq('出ているあいだに答え済みになった項目は、数えずに次へ', [c2.rv, c2.b, await focusTitle()], [3, 2, '四枚目']);
  ok('記録しなかったことを知らせる', /答え済み/.test(await toast()), await toast());
  // 集中復習の中の編集で状態を変えても、「ほかで答えた」とは扱わない
  await lib.click('#fEdit');
  await lib.fill('#eTitle', '四枚目（直した）');
  await lib.selectOption('#eStatus', '0');
  await lib.click('#eSave').catch(() => lib.keyboard.press('Enter'));
  await sleep(1500);
  eq('編集した項目には、そのまま答えられる', await focusTitle(), '四枚目（直した）');
  await lib.click('#fOk');
  ok('最後まで進むと閉じる', await until(async () => (await focusTitle()) === '(終わり)', 4000));
  eq('編集した項目の答えも数える', (await get(d)).rv, 3);
}
{
  // 一覧: 動画を見ている間は描き直さないので、カードは古いまま
  const [a, b] = [mk('動画の項目'), mk('古いカード')];
  await start([a, b], 'all');
  await lib.evaluate(() => { const x = document.createElement('div'); x.className = 'thumb playing'; document.getElementById('list').appendChild(x); });
  await elsewhere(b, { ...ANSWERED, n: 'ほかの PC で書いたメモ' });
  await sleep(700);
  await card('古いカード').getByRole('button', { name: '覚えた' }).click();
  await sleep(1300);
  const b2 = await get(b);
  eq('古いカードの「覚えた」で、二重に数えず、届いたメモも消さない', [b2.rv, b2.n], [3, 'ほかの PC で書いたメモ']);
  await lib.evaluate(() => { const x = document.createElement('div'); x.className = 'thumb playing'; document.getElementById('list').appendChild(x); });
  await elsewhere(a, { t: '動画の項目（直した）' });
  await sleep(700);
  await card('動画の項目').locator('.star').click();
  await sleep(1300);
  const a2 = await get(a);
  eq('古いカードの ☆ で、届いた題名を消さない', [a2.f, a2.t], [1, '動画の項目（直した）']);
}

section('保存の最中に届いた変更');
{
  const [a, b] = [mk('保存する方'), mk('届く方')];
  await start([a, b], 'all');
  await lib.evaluate(() => {                          // 同期への書き込みが遅いとき
    const s = chrome.storage.sync, set = s.set.bind(s);
    s.set = async (x) => { await new Promise(r => setTimeout(r, 1500)); return set(x); };
    window.__draws = 0;
    new MutationObserver(() => { window.__draws++; }).observe(document.getElementById('list'), { childList: true });
  });
  await card('保存する方').locator('.star').click();
  await sleep(500);
  await elsewhere(b, { t: '届いた題名' });
  ok('保存が終わったら、届いた変更が出る', await until(async () => (await titles()).includes('届いた題名'), 6000), await titles());
  eq('保存した方も残る', [(await get(a)).f, await card('保存する方').locator('.star').textContent()], [1, '★']);
  // 何も届いていなければ、保存のあとに描き直さない
  await sleep(2500);
  await lib.evaluate(() => { window.__draws = 0; });
  await card('保存する方').locator('.star').click();
  await sleep(1000);
  const during = await lib.evaluate(() => window.__draws);
  await sleep(1400);
  ok('自分の保存だけなら、保存の最中は一度しか描かない', during === 1, during);
}

section('この日の状態から戻す');
{
  const [a, b, c, d] = [mk('書き換えた項目', { n: '大事なメモ', kn: 5, knc: 1 }), mk('変えていない項目'), mk('消した項目'), mk('あとから足した項目')];
  const backup = [a, b, c].map(x => ({ ...x, kn: 0, knc: 0 }));
  const now = [{ ...a, t: '別の題名', n: '', rv: 9, b: 4 }, b, d];
  const openBackups = async (reply2 = () => true) => {
    await start(now, 'all');
    answer = reply2;
    await lib.evaluate((items) => {                   // ドライブの代わりに返事をする
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      const reply = { driveStatus: { ready: true, on: true, state: { at: Date.now(), total: 3 } },
        driveBackups: { ok: true, backups: [{ id: 'f1', day: '2026-12-01', size: 2048 }] }, driveBackupGet: { ok: true, data: { app: 'recall', items, rich: {}, meta: null } } };
      chrome.runtime.sendMessage = (m, cb) => (m && reply[m.type]) ? cb && setTimeout(() => cb(reply[m.type]), 20) : (cb ? send(m, cb) : send(m));
    }, backup);
    await lib.click('#btnSettings');
    await until(() => lib.locator('#gdBackupBox').isVisible());
    await lib.locator('#gdBackupBox summary').click();
    await until(async () => (await lib.locator('#gdBackups button').count()) === 1);
    await lib.locator('#gdBackups button').click();
    await until(async () => { const t = await lib.locator('#gdMsg').textContent(); return t && !t.endsWith('…'); });
    await sleep(600);
    return lib.locator('#gdMsg').textContent();
  };
  const all = async () => (await sw.evaluate(async () => Object.entries(await chrome.storage.local.get(null)).filter(([k]) => k.startsWith('L:')).map(([, v]) => v)));
  let msg = await openBackups(), got = await all(), x = got.find(i => i.id === a.id);
  ok('変わった項目を戻すか尋ねる（変わったものだけを挙げる）', dialogs.length === 1 && /別の題名/.test(dialogs[0]) && !/変えていない項目/.test(dialogs[0]) && /1 件/.test(dialogs[0]), dialogs);
  eq('題名・メモ・復習の進み具合が、その日の内容に戻る', [x.t, x.n, x.rv, x.b], ['書き換えた項目', '大事なメモ', 2, 1]);
  eq('気になり帳へ送った印は、いまのまま（送り直して二重にしない）', [x.kn, x.knc], [5, 1]);
  ok('消した項目も戻り、あとから足した項目は残る', got.some(i => i.id === c.id) && got.some(i => i.id === d.id) && got.length === 4, got.map(i => i.t));
  eq('変えていない項目には触らない', got.find(i => i.id === b.id).up, b.up);
  ok('結果を伝える', /無くなっていた 1 件/.test(msg) && /変わっていた 1 件/.test(msg), msg);
  // キャンセル: 消えた項目だけを戻す
  msg = await openBackups(() => false);
  got = await all(); x = got.find(i => i.id === a.id);
  eq('キャンセルなら、変わった項目はいまのまま', [x.t, x.rv], ['別の題名', 9]);
  ok('無くなった項目だけは戻る', got.some(i => i.id === c.id) && got.length === 4, got.map(i => i.t));
  ok('変わったまま残したことを伝える', /1 件を読み込みました/.test(msg) && /うち 1 件は/.test(msg), msg);
}

await ctx.close();
console.log('\n--- ページ内エラー ---');
console.log(errors.length ? errors.join('\n') : '（なし）');
console.log(`\n${pass} 件成功 / ${fail} 件失敗 / ページ内エラー ${errors.length} 件`);
process.exit(fail || errors.length ? 1 : 0);
