/* ============================================================
   Recall — ロジックのテスト（ブラウザ不要）
   chrome API をスタブして store.js を直接検証する。
   ============================================================ */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* 本物の chrome.storage は、書いた値の写しを、オブジェクトのキーを名前順に並べ替えて返す（配列の順番は保つ）。
   同じにしておかないと、「そのまま JSON にして比べる」「キーの順番を当てにする」不具合を見逃す（1.11.1 で実際に見逃していた） */
const asStored = (v) => {
  if (Array.isArray(v)) return v.map(x => (x === undefined ? null : asStored(x)));
  if (!v || typeof v !== 'object') return v;
  return Object.fromEntries(Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => [k, asStored(v[k])]));
};

/* Chrome のストレージを再現するスタブ（sync は本物と同じ上限を課す） */
function makeArea(limits) {
  const mem = {};
  const size = (k, v) => new TextEncoder().encode(k + JSON.stringify(v)).length;
  // latency を入れると、読み書きの途中に別の処理が割り込む状況（同期が遅いとき）を作れる
  const area = {
    _mem: mem,
    latency: 0,
    errors: [],                                  // 握りつぶされた書き込みエラーも後から確かめられるように
    get: async (k) => {
      if (area.latency) await new Promise(r => setTimeout(r, area.latency));
      if (k === null || k === undefined) return asStored(mem);
      const keys = [].concat(k);
      const out = {};
      for (const key of keys) if (key in mem) out[key] = mem[key];
      return asStored(out);
    },
    set: async (obj) => {
      if (area.latency) await new Promise(r => setTimeout(r, area.latency));
      const fail = (msg) => { area.errors.push(msg); throw new Error(msg); };
      for (const [k, v] of Object.entries(obj)) {
        if (size(k, v) > limits.perItem) fail('QUOTA_BYTES_PER_ITEM quota exceeded');
      }
      const next = { ...mem, ...obj };
      let total = 0;
      for (const [k, v] of Object.entries(next)) total += size(k, v);
      if (total > limits.total) fail('QUOTA_BYTES quota exceeded');
      if (Object.keys(next).length > limits.maxItems) fail('MAX_ITEMS quota exceeded');
      Object.assign(mem, obj);
    },
    remove: async (keys) => {
      if (area.latency) await new Promise(r => setTimeout(r, area.latency));
      for (const k of [].concat(keys)) delete mem[k];
    },
    clear: async () => { for (const k of Object.keys(mem)) delete mem[k]; },
    getBytesInUse: async () => Object.entries(mem).reduce((n, [k, v]) => n + size(k, v), 0)
  };
  return area;
}
const syncArea = makeArea({ perItem: 8192, total: 102400, maxItems: 512 });
const localArea = makeArea({ perItem: Infinity, total: Infinity, maxItems: Infinity });
const localAreaB = makeArea({ perItem: Infinity, total: Infinity, maxItems: Infinity });   // もう1台の PC
/** 「もう1台の PC」で実行する（store.js は呼ばれるたびに chrome.storage.local を見る） */
async function onPcB(fn) {
  chrome.storage.local = localAreaB;
  try { return await fn(); } finally { chrome.storage.local = localArea; }
}
let scriptingResult = null;   // collectPageMeta のテスト用
/* 気になり帳への送信を試すための最小限のブラウザ側スタブ */
const fakeBrowser = {
  createFails: false,        // タブを開けない（送信先URLが不正など）
  hasPermission: true,       // 保存の確認ができるか
  savedFlag: true,           // 気になり帳が保存を終えたか
  tabs: new Map(),
  nextTabId: 1,
  created: [],
  attempts: 0,               // タブを開こうとした回数（失敗も数える）
  onCreate: null,            // タブを開いた瞬間に割り込む処理（送信中の削除など）
  alarms: new Map(),
  reply: undefined,          // 気になり帳の返事（{saved, status}）。未設定なら savedFlag（古い版の気になり帳）
  tabStatus: undefined,      // tabs.get が返す読み込み状態（'complete' など）
  queryTabs: null,           // tabs.query が返すタブ（開いているタブ）
  removed: [],               // 閉じたタブ
  // 気になり帳と合わせる（window.__kininariRecall）。null なら受け口の無い気になり帳（古い版・まだ読み込み中）
  knApi: null,               // (payload, tabId) => result
  knFrame: 0,                // 受け口のあるフレーム（0 = ページ本体。結合アプリでは iframe の中）
  knCalls: [],               // apply を呼んだ記録 { tabId, payload }
  knProbes: 0,               // 受け口を探しに行った回数
  reset() {
    this.createFails = false; this.hasPermission = true; this.savedFlag = true; this.reply = undefined; this.tabs.clear();
    this.created = []; this.attempts = 0; this.onCreate = null; this.tabStatus = undefined; this.queryTabs = null; this.removed = [];
    this.knApi = null; this.knFrame = 0; this.knCalls = []; this.knProbes = 0;
  }
};
const sessionMem = {};
globalThis.chrome = {
  runtime: { getURL: (p) => 'chrome-extension://test' + p },
  storage: {
    sync: syncArea, local: localArea,
    session: {
      get: async (k) => {
        const out = {};
        for (const key of [].concat(k)) if (key in sessionMem) out[key] = sessionMem[key];
        return out;
      },
      set: async (o) => Object.assign(sessionMem, o),
      remove: async (k) => { for (const x of [].concat(k)) delete sessionMem[x]; }
    }
  },
  scripting: {
    executeScript: async (opts) => {
      if (opts && opts.func && opts.func.name === 'runKininariApply') {
        // 全フレームに送られる。受け口のあるフレームだけが apply を呼んで返事をする
        fakeBrowser.knProbes++;
        const tabId = opts.target && opts.target.tabId;
        if (!fakeBrowser.tabs.has(tabId)) throw new Error('No tab with id: ' + tabId);
        const frames = [0, 3].map(frameId => ({ frameId, result: { found: false } }));
        if (fakeBrowser.knApi) {
          fakeBrowser.knCalls.push({ tabId, payload: structuredClone(opts.args[0]) });
          const result = await fakeBrowser.knApi(opts.args[0], tabId);
          frames.find(f => f.frameId === fakeBrowser.knFrame).result = { found: true, result };
        }
        return frames;
      }
      if (opts && opts.world === 'MAIN') return [{ result: fakeBrowser.reply !== undefined ? fakeBrowser.reply : fakeBrowser.savedFlag }];
      if (scriptingResult instanceof Error) throw scriptingResult;
      return [{ result: scriptingResult }];
    }
  },
  permissions: { contains: async () => fakeBrowser.hasPermission },
  tabs: {
    create: async ({ url }) => {
      fakeBrowser.attempts++;
      if (fakeBrowser.onCreate) await fakeBrowser.onCreate(url);
      if (fakeBrowser.createFails) throw new Error('タブを開けませんでした');
      const id = fakeBrowser.nextTabId++;
      fakeBrowser.tabs.set(id, url);
      fakeBrowser.created.push(url);
      return { id, url };
    },
    get: async (id) => {
      if (!fakeBrowser.tabs.has(id)) throw new Error('no tab');
      return fakeBrowser.tabStatus ? { id, status: fakeBrowser.tabStatus, url: fakeBrowser.tabs.get(id) } : { id, url: fakeBrowser.tabs.get(id) };
    },
    remove: (id, cb) => { fakeBrowser.tabs.delete(id); fakeBrowser.removed.push(id); if (cb) cb(); },
    query: async () => fakeBrowser.queryTabs || []
  },
  alarms: {
    get: async (n) => fakeBrowser.alarms.get(n) || null,
    create: (n, o) => fakeBrowser.alarms.set(n, o || {}),
    clear: async (n) => fakeBrowser.alarms.delete(n)
  },
  runtime: { getURL: (p) => 'chrome-extension://test' + p, lastError: null }
};

const S = await import(pathToFileURL(path.join(ROOT, 'store.js')).href);
const PM = await import(pathToFileURL(path.join(ROOT, 'pagemeta.js')).href);
const CL = await import(pathToFileURL(path.join(ROOT, 'changelog.js')).href);
const KN = await import(pathToFileURL(path.join(ROOT, 'kininari.js')).href);

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  // オブジェクトのキーの順番は問わない（本物の chrome.storage が並べ替えて返すため）
  const ok = JSON.stringify(asStored(got)) === JSON.stringify(asStored(want));
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}` + (ok ? '' : `\n      実際: ${JSON.stringify(got)}\n      期待: ${JSON.stringify(want)}`));
};
const ok = (name, cond) => eq(name, !!cond, true);

const meta = structuredClone(S.DEFAULT_META);
const DAY = 86400000;
const days = (ts) => Math.round((new Date(ts).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / DAY);

console.log('--- URL の正規化 ---');
eq('utm を除去する', S.normalizeUrl('https://a.com/x?utm_source=z&b=1'), 'https://a.com/x?b=1');
eq('末尾スラッシュを揃える', S.normalizeUrl('https://a.com/x/'), S.normalizeUrl('https://a.com/x'));
eq('通常のハッシュは除去する', S.normalizeUrl('https://a.com/x#sec'), 'https://a.com/x');
eq('ホスト名は小文字にする', S.normalizeUrl('https://WWW.Example.COM/A'), 'https://www.example.com/A');
ok('パスの大文字小文字は区別する', S.normalizeUrl('https://bit.ly/aBcDeF') !== S.normalizeUrl('https://bit.ly/abcdef'));
ok('SPA のハッシュルートは別ページ扱い',
  S.normalizeUrl('https://ex.com/app#/notes/1') !== S.normalizeUrl('https://ex.com/app#/notes/2'));
eq('ドメイン抽出', S.domainOf('https://www.example.co.jp/a/b'), 'example.co.jp');

console.log('\n--- 保存できる URL ---');
ok('http は保存できる', S.isSavableUrl('http://a.com'));
ok('https は保存できる', S.isSavableUrl('https://a.com'));
ok('chrome:// は保存しない', !S.isSavableUrl('chrome://extensions'));
ok('file:// は保存しない', !S.isSavableUrl('file:///Users/me/a.pdf'));
ok('空は保存しない', !S.isSavableUrl(''));

console.log('\n--- タグ ---');
eq('区切り文字で分割', S.normalizeTags('#js, react  vue、css'), ['js', 'react', 'vue', 'css']);
eq('重複を除去', S.normalizeTags(['a', 'a', 'b']), ['a', 'b']);
ok('個数の上限', S.normalizeTags(Array.from({ length: 30 }, (_, i) => 't' + i)).length === S.LIMITS.tags);

console.log('\n--- 忘却曲線 ---');
let it = S.makeItem({ u: 'https://a.com', t: 'A' }, meta);
eq('初回は1日後', days(it.d), 1);
eq('初期状態は未読', it.s, S.STATUS.NEW);
it = S.review(it, 'ok', meta);    eq('1回目OK → 3日後', days(it.d), 3);
eq('状態は学習中', it.s, S.STATUS.LEARNING);
it = S.review(it, 'ok', meta);    eq('2回目OK → 7日後', days(it.d), 7);
it = S.review(it, 'again', meta); eq('まだ → 最初に戻る', days(it.d), 1);
eq('box もリセット', it.b, 0);
it = S.review(it, 'later', meta); eq('あとで → 明日', days(it.d), 1);
eq('あとでは学習中のまま', it.s, S.STATUS.LEARNING);

let z = S.makeItem({ u: 'https://z.com' }, meta);
for (let i = 0; i < S.DEFAULT_STEPS.length; i++) z = S.review(z, 'ok', meta);
eq('全ステップ通過で完了', z.s, S.STATUS.DONE);
eq('完了は期限なし', z.d, 0);

const m2 = structuredClone(meta); m2.s.againMode = 'back';
let y = S.makeItem({ u: 'https://y.com' }, m2);
y = S.review(y, 'ok', m2); y = S.review(y, 'ok', m2);
y = S.review(y, 'again', m2);
eq('back モードは1段階だけ戻る', days(y.d), 3);

let f = S.makeItem({ u: 'https://f.com', iv: 7 }, meta);
eq('固定間隔の初回', days(f.d), 7);
f = S.review(f, 'ok', meta);    eq('固定間隔OK', days(f.d), 7);
f = S.review(f, 'again', meta); eq('固定間隔まだ→短縮', days(f.d), 2);

const m3 = structuredClone(meta); m3.s.steps = [2, 5, 20];
let c = S.makeItem({ u: 'https://c.com' }, m3);
c = S.review(c, 'ok', m3); eq('カスタムステップ', days(c.d), 5);

console.log('\n--- 回帰: ステップを短くしても壊れない ---');
// 以前は steps[b] が undefined になり、次回日時が NaN → null になって永久に復習に出なくなった
const mShort = structuredClone(meta); mShort.s.steps = [1, 3, 7]; mShort.s.againMode = 'back';
const advanced = { ...S.makeItem({ u: 'https://old.com' }, meta), b: 6, s: S.STATUS.LEARNING };
const afterAgain = S.review(advanced, 'again', mShort);
ok('「まだ」で次回日時が有効な数値になる', Number.isFinite(afterAgain.d) && afterAgain.d > 0);
eq('box が範囲内に丸められる', afterAgain.b, 1);
// 既に新しいステップ数を超えて復習済みの項目は、次の「覚えた」で完了になるのが正しい
const afterOk = S.review(advanced, 'ok', mShort);
eq('ステップを超えていた項目は完了になる', afterOk.s, S.STATUS.DONE);
eq('完了なので期限は 0（null や NaN にならない）', afterOk.d, 0);
const midway = S.review({ ...advanced, b: 0 }, 'ok', mShort);
ok('途中の項目は次回日時が有効', Number.isFinite(midway.d) && midway.d > 0);
eq('途中の項目は学習中のまま', midway.s, S.STATUS.LEARNING);
eq('box のクランプ', S.clampBox(99, [1, 2, 3]), 2);
eq('負の box もクランプ', S.clampBox(-5, [1, 2, 3]), 0);

console.log('\n--- 回帰: 不正な日数でも壊れない ---');
ok('undefined 日でも有効な日付', Number.isFinite(S.dueAfterDays(undefined)));
ok('NaN 日でも有効な日付', Number.isFinite(S.dueAfterDays(NaN)));
ok('文字列でも有効な日付', Number.isFinite(S.dueAfterDays('3')));
eq('月をまたぐ加算', new Date(S.dueAfterDays(1, 9, new Date(2026, 0, 31, 12).getTime())).getDate(), 1);

console.log('\n--- 回帰: 状態と期限の整合 ---');
const doneItem = S.makeItem({ u: 'https://d.com', s: S.STATUS.DONE, d: Date.now() + DAY }, meta);
eq('完了なら期限は 0', doneItem.d, 0);
const archived = S.makeItem({ u: 'https://ar.com', s: S.STATUS.ARCHIVED, d: Date.now() + DAY }, meta);
eq('アーカイブなら期限は 0', archived.d, 0);
const broken = S.makeItem({ u: 'https://b.com', d: NaN }, meta);
ok('壊れた期限は入れ直される', broken.d > 0);
const resumed = S.resume(archived, meta, 0);
ok('復帰すると期限が入る', resumed.d > 0);
eq('復帰すると学習中', resumed.s, S.STATUS.LEARNING);
ok('復帰した項目は復習対象', S.isDue(resumed));

console.log('\n--- 期限判定 ---');
ok('期限切れは対象', S.isDue({ s: 1, d: Date.now() - 1000 }));
ok('未来は対象外', !S.isDue({ s: 1, d: Date.now() + DAY }));
ok('完了は対象外', !S.isDue({ s: S.STATUS.DONE, d: 1 }));
ok('期限 null は対象外', !S.isDue({ s: 1, d: null }));

console.log('\n--- 検索 ---');
const sample = { t: 'React Hooks 入門', u: 'https://ja.react.dev/learn', n: 'useEffect の依存配列', g: ['react', 'js'] };
ok('タイトル', S.matches(sample, 'hooks'));
ok('メモ', S.matches(sample, 'useeffect'));
ok('タグ', S.matches(sample, 'react'));
ok('URL', S.matches(sample, 'react.dev'));
ok('AND 検索', S.matches(sample, 'react 入門'));
ok('不一致', !S.matches(sample, 'vue'));

console.log('\n--- バージョンと更新履歴 ---');
const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(ROOT, 'manifest.json'), 'utf8'));
eq('manifest のバージョンと履歴の先頭が一致する', CL.CHANGELOG[0].v, manifest.version);
// 数字ごとに比べる（つなげた文字列で比べると 1.10.0 が 1.9.0 より古いことになる）
const verCmp = (a, b) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};
ok('履歴が新しい順に並んでいる', CL.CHANGELOG.every((r, i) => i === 0 || verCmp(CL.CHANGELOG[i - 1].v, r.v) > 0));
ok('（確認）2桁の版も正しく比べる', verCmp('1.10.0', '1.9.0') > 0 && verCmp('1.9.0', '1.10.0') < 0);
ok('すべての版に日付がある', CL.CHANGELOG.every(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date)));
ok('すべての版に中身がある', CL.CHANGELOG.every(r => (r.added || r.changed || r.fixed || []).length > 0));
ok('バージョンが重複していない', new Set(CL.CHANGELOG.map(r => r.v)).size === CL.CHANGELOG.length);
eq('現在のバージョンを引ける', CL.currentVersion(), manifest.version);
ok('その版の内容を引ける', CL.entryFor(manifest.version) !== null);
eq('無い版は null', CL.entryFor('0.0.1'), null);
eq('初版が最後にある', CL.CHANGELOG[CL.CHANGELOG.length - 1].v, '1.0.0');

console.log('\n--- 気になり帳へ送る内容 ---');
const knMeta = structuredClone(S.DEFAULT_META);
knMeta.s.knOn = true; knMeta.s.knUrl = 'https://example.com/app/kininari.html'; knMeta.s.knCat = '調べる';
knMeta.cats = [{ id: 'c0', name: '未分類', color: '#000' }, { id: 'c4', name: '技術', color: '#000' }];

ok('設定がそろえば有効', KN.clipEnabled(knMeta));
ok('URLが空なら無効', !KN.clipEnabled({ s: { knOn: true, knUrl: '' } }));
ok('オフなら無効', !KN.clipEnabled({ s: { knOn: false, knUrl: 'https://a.com' } }));
eq('オリジンを取り出す', KN.originOf('https://a.com/app/kininari.html'), 'https://a.com/*');
eq('http 以外は null', KN.originOf('chrome-extension://abc/x.html'), null);

const knItem = S.makeItem({ u: 'https://youtu.be/dQw4w9WgXcQ', t: '動画のタイトル', n: '本題は12:40から', g: ['react', '動画'], c: 'c4' }, knMeta);
eq('メモの後ろにタグを並べる', KN.clipNote(knItem), '本題は12:40から\n\n#react #動画');
eq('メモが無ければタグだけ', KN.clipNote({ n: '', g: ['a'] }), '#a');
eq('どちらも無ければ空', KN.clipNote({ n: '', g: [] }), '');
ok('長すぎるメモは切る', KN.clipNote({ n: 'あ'.repeat(5000), g: [] }).length <= KN.CLIP_LIMITS.note);

const fields = KN.clipFieldsFor(knItem, knMeta, null);
eq('Recall のカテゴリがフォルダになる', fields.folder, '技術');
eq('気になり帳のカテゴリは設定どおり', fields.category, '調べる');
eq('YouTube はサムネイルURLを組み立てて送る', fields.image, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');

const built = KN.buildClipUrl(knMeta.s.knUrl, fields);
ok('#knadd= 付きのURLになる', built.url.startsWith('https://example.com/app/kininari.html#knadd='));
const decoded = JSON.parse(decodeURIComponent(built.url.split('#knadd=')[1]));
eq('タイトルが入る', decoded.t, '動画のタイトル');
eq('URLが入る', decoded.u, 'https://youtu.be/dQw4w9WgXcQ');
eq('メモとタグが入る', decoded.n, '本題は12:40から\n\n#react #動画');
eq('画像が入る', decoded.img, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
eq('カテゴリが入る', decoded.c, '調べる');
eq('フォルダが入る', decoded.f, '技術');
eq('タグを項目として送る', decoded.tags, ['react', '動画']);
ok('復習の進み具合を送る', decoded.srs && typeof decoded.srs === 'object');
eq('未読は st=0', decoded.srs.st, 0);
eq('段位を送る', decoded.srs.b, 0);

// 復習の状態の対応
const learning = { ...knItem, s: S.STATUS.LEARNING, b: 3, rv: 5, d: Date.now() + 86400000, iv: 0 };
eq('学習中は st=1', KN.srsFor(learning).st, 1);
eq('段位と回数を引き継ぐ', [KN.srsFor(learning).b, KN.srsFor(learning).rv], [3, 5]);
const done = { ...knItem, s: S.STATUS.DONE, d: 0 };
eq('完了は st=2', KN.srsFor(done).st, 2);
eq('完了は期限なし', KN.srsFor(done).d, 0);
eq('アーカイブは復習に入れない', KN.srsFor({ ...knItem, s: S.STATUS.ARCHIVED }), null);
const archivedFields = KN.clipFieldsFor({ ...knItem, s: S.STATUS.ARCHIVED }, knMeta, null);
const archivedUrl = KN.buildClipUrl(knMeta.s.knUrl, archivedFields);
ok('アーカイブでは srs を送らない',
  JSON.parse(decodeURIComponent(archivedUrl.url.split('#knadd=')[1])).srs === undefined);
ok('元のURLのハッシュは引き継がない',
  KN.buildClipUrl('https://a.com/k.html#old', fields).url.startsWith('https://a.com/k.html#knadd='));

const badCat = KN.buildClipUrl(knMeta.s.knUrl, { ...fields, category: '存在しない分類' });
eq('知らないカテゴリは「調べる」になる', JSON.parse(decodeURIComponent(badCat.url.split('#knadd=')[1])).c, '調べる');
const badImg = KN.buildClipUrl(knMeta.s.knUrl, { ...fields, image: 'javascript:alert(1)' });
eq('http(s) 以外の画像は送らない', JSON.parse(decodeURIComponent(badImg.url.split('#knadd=')[1])).img, '');

// 長すぎるときは 画像 → メモ の順に削る
const longNote = KN.buildClipUrl(knMeta.s.knUrl, { ...fields, note: 'あ'.repeat(1500) });
ok('URLの上限を超えない', longNote.url.length <= KN.CLIP_LIMITS.url);
ok('先に画像を落とす', longNote.cutImg === true);
const decodedLong = JSON.parse(decodeURIComponent(longNote.url.split('#knadd=')[1]));
ok('画像は落ちている', decodedLong.img === '');
ok('メモは残っている（削られても中身はある）', decodedLong.n.length > 0);
const tooLong = KN.buildClipUrl(knMeta.s.knUrl, { ...fields, title: 'あ'.repeat(200), note: 'い'.repeat(2000) });
ok('削っても収まるなら送る', tooLong.url.length > 0 && tooLong.url.length <= KN.CLIP_LIMITS.url);

// 二重送信の印
ok('未送信は印なし', !KN.alreadyClipped(knItem));
const marked = KN.markClipped(knItem);
ok('送ると印が付く', KN.alreadyClipped(marked));
ok('印は時刻', marked.kn > 0);
ok('保存しても印が保たれる', S.makeItem(marked, knMeta).kn === marked.kn);

console.log('\n--- 回帰: 送信の信頼性 ---');
await S.wipeAll();
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), cats: knMeta.cats,
  s: { ...S.DEFAULT_META.s, knOn: true, knUrl: 'https://example.com/kininari.html', knCat: '調べる' } });
const qItem = S.makeItem({ u: 'https://example.com/q1', t: '送信テスト', c: 'c4' }, knMeta);
await S.putItems([qItem]);

// 送信に失敗したとき
fakeBrowser.reset();
fakeBrowser.createFails = true;
await KN.enqueueClip(qItem.id);
let flush = await KN.flushClips({ force: true });
eq('失敗したら送信数は0', flush.sent, 0);
eq('待ち行列に残る', flush.left, 1);
let stored = (await S.getAll()).items.find(i => i.id === qItem.id);
eq('回帰: 失敗したら「送信済み」にしない', stored.kn, 0);
let q = await KN.queueSummary();
eq('失敗の回数が記録される', q.entries[0].tries, 1);
eq('失敗の理由が残る', q.entries[0].status, 'failed');
eq('状態は「送信待ち」', KN.clipStateOf(stored, q.entries[0]).key, 'pending');

// 何度も失敗すると自動での送り直しを止める
// （自動の再送は5分ごとのアラーム { retry: true } が担う。起き直しのたびには送らない — 下の回帰テスト）
for (let i = 0; i < KN.MAX_TRIES + 2; i++) await KN.flushClips({ retry: true });
q = await KN.queueSummary();
ok('自動再送を止める', q.entries[0].tries >= KN.MAX_TRIES);
eq('止めた分を数えられる', q.stuck, 1);
eq('状態は「送れていません」', KN.clipStateOf(stored, q.entries[0]).key, 'stuck');
const beforeForce = fakeBrowser.created.length;
await KN.flushClips();
eq('放っておいても送りに行かない', fakeBrowser.created.length, beforeForce);

// 送信先が直ったら送れる
fakeBrowser.createFails = false;
await KN.resetQueueTries();
flush = await KN.flushClips();
eq('復旧すると送れる', flush.sent, 1);
eq('待ち行列が空になる', flush.left, 0);
stored = (await S.getAll()).items.find(i => i.id === qItem.id);
ok('送信済みの印が付く', stored.kn > 0);
eq('確認できたので confirmed', stored.knc, 1);
eq('状態は「送信済み」', KN.clipStateOf(stored, null).key, 'sent');
ok('送った内容は最新の項目から作る', fakeBrowser.created[fakeBrowser.created.length - 1].includes('%E9%80%81%E4%BF%A1%E3%83%86%E3%82%B9%E3%83%88'));

console.log('\n--- 回帰: 失敗した送信は間をあけて送り直す（Service Worker の起き直しごとに送らない） ---');
// 以前は起き直すたび（タブの更新でも起きる）に送り直し、裏タブが何度も開いて5回の試行をすぐ使い切っていた
fakeBrowser.reset();
fakeBrowser.createFails = true;
const gapItem = S.makeItem({ u: 'https://example.com/gap', t: '間をあける' }, knMeta);
await S.putItems([gapItem]);
await KN.enqueueClip(gapItem.id);
await KN.flushClips({ force: true });
eq('1回目の失敗', fakeBrowser.attempts, 1);
await KN.flushClips();                         // 起き直したときの送り直し
await KN.flushClips();
eq('失敗したばかりの分は、起き直しても送らない', fakeBrowser.attempts, 1);
await KN.flushClips({ retry: true });          // 5分ごとの再送アラーム
eq('再送アラームでは送る', fakeBrowser.attempts, 2);
await KN.flushClips({ force: true });          // 「今すぐ送る」
eq('「今すぐ送る」では送る', fakeBrowser.attempts, 3);
await chrome.storage.local.set({ [KN.QUEUE_KEY]: (await KN.getQueue()).map(e => ({ ...e, at: Date.now() - KN.RETRY_GAP_MS - 1000 })) });
await KN.flushClips();
eq('前回から間があいていれば、起き直したときにも送る', fakeBrowser.attempts, 4);
const fresh1 = S.makeItem({ u: 'https://example.com/gap-new', t: '新しく保存' }, knMeta);
await S.putItems([fresh1]);
await KN.enqueueClip(fresh1.id);
const before1 = fakeBrowser.attempts;
await KN.flushClips();
eq('新しく保存した分は待たずに送る（失敗中の分は待たせたまま）', fakeBrowser.attempts, before1 + 1);
await KN.removeFromQueue(gapItem.id);
await KN.removeFromQueue(fresh1.id);

console.log('\n--- 回帰: 送っている間に消された項目は、送った印を控えておく ---');
// 「元に戻す」で戻したときに印が無いと、もう一度送られて気になり帳に二重にできる
fakeBrowser.reset();
const goneItem = S.makeItem({ u: 'https://example.com/gone-while-sending', t: '送信中に削除' }, knMeta);
await S.putItems([goneItem]);
await KN.enqueueClip(goneItem.id);
fakeBrowser.onCreate = async () => { fakeBrowser.onCreate = null; await S.removeItems([goneItem.id]); };
flush = await KN.flushClips({ force: true });
eq('送信は済んでいる', flush.sent, 1);
eq('待ち行列からは外れる', (await KN.queueSummary()).entries.filter(e => e.id === goneItem.id).length, 0);
const goneMark = await KN.takeSentWhileGone([goneItem.id]);
ok('送った印が控えてある', goneMark[goneItem.id] && goneMark[goneItem.id].kn > 0 && goneMark[goneItem.id].knc === 1);
eq('控えは一度だけ使う', await KN.takeSentWhileGone([goneItem.id]), {});
eq('控えが無ければ空', await KN.takeSentWhileGone(['nothing']), {});

// 保存の確認を許可していないときは「未確認」
fakeBrowser.reset();
fakeBrowser.hasPermission = false;
const qItem2 = S.makeItem({ u: 'https://example.com/q2', t: '未確認テスト', c: 'c4' }, knMeta);
await S.putItems([qItem2]);
await KN.enqueueClip(qItem2.id);
// 確認できないときは 8 秒待ってから閉じるので、ここでは待ち行列に載ることだけ見る
eq('待ち行列に載る', (await KN.queueSummary()).total, 1);
eq('未確認は送信済みと区別する', KN.clipStateOf({ kn: Date.now(), knc: 0 }, null).key, 'unconfirmed');
eq('未送信の表示', KN.clipStateOf({ kn: 0, knc: 0 }, null).key, 'none');
await KN.removeFromQueue(qItem2.id);

// 保存先URLが http/https でないときは、開けても「送れた」ことにしない
fakeBrowser.reset();
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), cats: knMeta.cats,
  s: { ...S.DEFAULT_META.s, knOn: true, knUrl: 'data:text/html,kininari', knCat: '調べる' } });
const badUrlItem = S.makeItem({ u: 'https://example.com/badurl', t: 'URL間違い' }, knMeta);
await S.putItems([badUrlItem]);
await KN.enqueueClip(badUrlItem.id);
flush = await KN.flushClips({ force: true });
eq('おかしなURLでは送らない', flush.sent, 0);
eq('タブも開かない', fakeBrowser.created.length, 0);
eq('回帰: 印を付けない', (await S.getAll()).items.find(i => i.id === badUrlItem.id).kn, 0);
ok('理由が残る', (await KN.queueSummary()).entries.some(e => e.status === 'badurl'));
await KN.removeFromQueue(badUrlItem.id);
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), cats: knMeta.cats,
  s: { ...S.DEFAULT_META.s, knOn: true, knUrl: 'https://example.com/kininari.html', knCat: '調べる' } });

// 消された項目は待ち行列から落とす
fakeBrowser.reset();
const gone = S.makeItem({ u: 'https://example.com/gone', t: '消える項目' }, knMeta);
await S.putItems([gone]);
await KN.enqueueClip(gone.id);
await S.removeItems([gone.id]);
flush = await KN.flushClips();
eq('消された項目は待ち行列から消える', (await KN.queueSummary()).total, 0);
eq('その分は送らない', flush.sent, 0);

// 二重に並ばない
await KN.enqueueClip(qItem.id);
await KN.enqueueClip(qItem.id);
eq('同じ項目は1つだけ並ぶ', (await KN.queueSummary()).total, 1);
await KN.removeFromQueue(qItem.id);

// 送信がオフのときは送らない（待ち行列は残す）
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), s: { ...S.DEFAULT_META.s, knOn: false } });
await KN.enqueueClip(qItem.id);
flush = await KN.flushClips();
eq('オフなら送らない', flush.reason, 'off');
eq('待ち行列は残す', (await KN.queueSummary()).total, 1);
await KN.removeFromQueue(qItem.id);
await S.wipeAll();
await S.replaceMeta(meta);

console.log('\n--- ページ情報の取り込み ---');
scriptingResult = { th: 'https://example.com/og.png', si: 'テストメディア', au: '山田太郎', du: 'PT18M22S', title: 'OGPのタイトル', desc: '説明' };
let page = await PM.collectPageMeta(1, 'https://example.com/article');
eq('サムネイルURLを取り込む', page.rich.th, 'https://example.com/og.png');
eq('サイト名を取り込む', page.rich.si, 'テストメディア');
eq('著者を取り込む', page.rich.au, '山田太郎');
eq('タイトルを返す', page.title, 'OGPのタイトル');

page = await PM.collectPageMeta(1, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
ok('YouTube はサムネイルURLを保存しない（IDから導けるため）', page.rich.th === undefined);
eq('YouTube でもチャンネル名は保存する', page.rich.au, '山田太郎');
eq('YouTube でも再生時間は保存する', page.rich.du, 'PT18M22S');

scriptingResult = { th: 'javascript:alert(1)', si: 'x' };
page = await PM.collectPageMeta(1, 'https://example.com/a');
ok('http(s) 以外のサムネイルURLは取り込まない', page.rich.th === undefined);

scriptingResult = { th: 'https://example.com/' + 'a'.repeat(900), si: 'あ'.repeat(200), au: 'い'.repeat(200) };
page = await PM.collectPageMeta(1, 'https://example.com/a');
ok('長すぎるサムネイルURLは切り詰める', page.rich.th.length <= PM.RICH_LIMITS.th);
ok('長すぎるサイト名も切り詰める', page.rich.si.length <= PM.RICH_LIMITS.si);
ok('長すぎる著者名も切り詰める', page.rich.au.length <= PM.RICH_LIMITS.au);

scriptingResult = new Error('Cannot access contents of the page');
page = await PM.collectPageMeta(1, 'https://example.com/a');
eq('読み取れないページでは空を返す（保存は続けられる）', page, { rich: {}, title: '', desc: '' });
scriptingResult = {};
eq('タブIDが無ければ何もしない', await PM.collectPageMeta(null, 'https://a.com'), { rich: {}, title: '', desc: '' });

console.log('\n--- ID ---');
const ids = new Set(Array.from({ length: 5000 }, () => S.newId()));
eq('5000個生成しても衝突しない', ids.size, 5000);

console.log('\n--- YouTube ---');
eq('watch から ID', S.youtubeId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42'), 'dQw4w9WgXcQ');
eq('youtu.be から ID', S.youtubeId('https://youtu.be/dQw4w9WgXcQ?si=abc'), 'dQw4w9WgXcQ');
eq('shorts から ID', S.youtubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
eq('embed から ID', S.youtubeId('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
eq('m.youtube から ID', S.youtubeId('https://m.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
eq('YouTube 以外は空', S.youtubeId('https://vimeo.com/12345'), '');
eq('動画一覧ページは空', S.youtubeId('https://www.youtube.com/feed/subscriptions'), '');
ok('同じ動画はまとめる（時間指定・プレイリスト違い）',
  S.normalizeUrl('https://youtu.be/dQw4w9WgXcQ?t=90') ===
  S.normalizeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLx&index=3'));
ok('別の動画は別扱い',
  S.normalizeUrl('https://youtu.be/dQw4w9WgXcQ') !== S.normalizeUrl('https://youtu.be/aQw4w9WgXcX'));
eq('サムネイルは ID から導ける',
  S.thumbOf({ u: 'https://youtu.be/dQw4w9WgXcQ' }, null),
  'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
eq('YouTube 以外は保存済みURLを使う', S.thumbOf({ u: 'https://a.com' }, { th: 'https://a.com/og.png' }), 'https://a.com/og.png');
eq('サムネイルが無ければ空', S.thumbOf({ u: 'https://a.com' }, null), '');
eq('再生時間 4分13秒', S.fmtDuration('PT4M13S'), '4:13');
eq('再生時間 1時間超', S.fmtDuration('PT1H2M3S'), '1:02:03');
eq('再生時間 秒のみ', S.fmtDuration('PT45S'), '0:45');
eq('画面表示そのままの形式も通す', S.fmtDuration('12:34'), '12:34');
eq('不正な値は空', S.fmtDuration('abc'), '');

console.log('\n--- ストレージ（ハイブリッド） ---');
await S.replaceMeta(meta);
await S.putItems([
  S.makeItem({ u: 'https://one.com', t: 'One', g: ['x'] }, meta),
  S.makeItem({ u: 'https://two.com', t: 'Two' }, meta)
], { });
const all = await S.getAll();
eq('2件保存できる', all.items.length, 2);
ok('meta が読める', all.meta.cats.length === 6);
const found = await S.findByUrl('https://one.com/?utm_source=q');
ok('正規化して重複検出', found && found.t === 'One');
eq('タグ集計', S.tagCounts(all.items), [['x', 1]]);
const u = await S.usage();
ok('件数と同期件数が取れる', u.total === 2 && u.synced === 2);
ok('本体はローカルにある', Object.keys(localArea._mem).filter(k => k.startsWith('L:')).length === 2);
ok('同期側にも載っている', Object.keys(syncArea._mem).filter(k => k.startsWith('i:')).length === 2);

const withRich = S.makeItem({ u: 'https://rich.com', t: 'サムネ付き' }, meta);
await S.putItem(withRich, { th: 'https://rich.com/og.png', si: 'Rich', au: '著者', du: 'PT2M' });
const afterRich = await S.getAll();
ok('サムネイル情報が読み出せる', afterRich.rich[withRich.id].th === 'https://rich.com/og.png');
ok('サムネイル情報は同期に載せない',
  !Object.keys(syncArea._mem).some(k => JSON.stringify(syncArea._mem[k]).includes('rich.com/og.png')));

const del = await S.removeItems([all.items[0].id]);
ok('削除は {ok:true} を返す', del.ok === true);
eq('実際に削除される', (await S.getAll()).items.length, 2);
ok('削除の記録が同期に残る', (syncArea._mem.del || []).some(d => d.i === all.items[0].id));

console.log('\n--- 回帰: サムネイル情報の扱い ---');
const keepRich = S.makeItem({ u: 'https://keep.example/a', t: '保持テスト' }, meta);
await S.putItem(keepRich, { th: 'https://keep.example/og.png', si: 'Keep' });
// 付随情報を渡さずに本体だけ更新しても、サムネイルは消えない
await S.putItem({ ...keepRich, t: 'タイトルだけ変更' });
let g = await S.getAll();
eq('本体だけ更新してもサムネイルが残る', g.rich[keepRich.id].th, 'https://keep.example/og.png');
eq('本体の更新は反映される', g.items.find(i => i.id === keepRich.id).t, 'タイトルだけ変更');
await S.putRich(keepRich.id, { th: 'https://keep.example/new.png' });
g = await S.getAll();
eq('サムネイルだけ差し替えられる', g.rich[keepRich.id].th, 'https://keep.example/new.png');
await S.removeItems([keepRich.id]);
g = await S.getAll();
ok('項目を消すとサムネイル情報も消える', !g.rich[keepRich.id]);
ok('端末内にゴミが残らない', !Object.keys(localArea._mem).some(k => k === 'R:' + keepRich.id));

console.log('\n--- 回帰: 旧バージョン（同期のみ）からの移行 ---');
await S.wipeAll();
delete syncArea._mem[S.WIPE_KEY];   // v1.1 から上げてきた端末に「すべて削除」の記録は無い
await S.replaceMeta(meta);
// v1.1 では項目が sync の "i:<id>" にしか無かった。local は空。
for (let i = 0; i < 3; i++) {
  syncArea._mem['i:old' + i] = {
    id: 'old' + i, u: `https://old.example/${i}`, t: `旧データ ${i}`, n: '', c: 'c0', g: [],
    s: 1, f: 0, b: 1, d: Date.now() + 86400000, cr: Date.now() - i * 1000, rv: 2, iv: 0
    // up は無い（旧バージョンには存在しなかった項目）
  };
}
const migrated = await S.getAll();
eq('旧データがそのまま読める', migrated.items.length, 3);
ok('端末内へ移行される', Object.keys(localArea._mem).filter(k => k.startsWith('L:')).length === 3);
ok('復習の進み具合が保たれる', migrated.items.every(i => i.b === 1 && i.rv === 2));
const again = await S.getAll();
eq('二度読んでも増えない', again.items.length, 3);
await S.putItems([{ ...migrated.items[0], t: '移行後に編集' }]);
const afterEdit = await S.getAll();
eq('移行後も編集できる', afterEdit.items.find(i => i.id === 'old0').t, '移行後に編集');
eq('件数は変わらない', afterEdit.items.length, 3);
await S.wipeAll();
await S.replaceMeta(meta);

console.log('\n--- 回帰: すべて削除が他の PC にも伝わる ---');
await S.wipeAll();
delete syncArea._mem[S.WIPE_KEY];
await S.replaceMeta(meta);
const keepA = S.makeItem({ u: 'https://a.example/1', t: '消える項目' }, meta);
await S.putItems([keepA]);
await S.wipeAll();
ok('「すべて削除」の印が同期に残る', Number(syncArea._mem[S.WIPE_KEY]) > 0);
// 他の PC にはまだ項目が残っている状態を作る
localArea._mem['L:' + keepA.id] = keepA;
const afterWipe = await S.getAll();
eq('他の PC に残っていた項目も消える', afterWipe.items.length, 0);
ok('端末内からも消える', !localArea._mem['L:' + keepA.id]);
// 削除のあとに保存したものは残る
await S.replaceMeta(meta);
const newAfter = S.makeItem({ u: 'https://a.example/2', t: '削除後に保存' }, meta);
await S.putItems([newAfter]);
eq('削除のあとの保存は残る', (await S.getAll()).items.length, 1);
ok('同期にも載る', Object.keys(syncArea._mem).some(k => k === 'i:' + newAfter.id));
await S.wipeAll();
delete syncArea._mem[S.WIPE_KEY];
await S.replaceMeta(meta);

console.log('\n--- 回帰: 取り込む前の項目を同期から降ろさない ---');
// 他の PC が保存した項目が sync にあり、この端末にはまだ無い状態で保存すると、
// 以前は syncPush がその項目を sync から消してしまい、永久に届かなくなっていた
syncArea._mem['i:other1'] = { id: 'other1', u: 'https://other.example/x', t: '他のPCの項目',
  n: '', c: 'c0', g: [], s: 0, f: 0, b: 0, d: Date.now() + 86400000, cr: Date.now(), rv: 0, iv: 0, kn: 0, knc: 0, up: Date.now() };
const mine = S.makeItem({ u: 'https://mine.example/y', t: 'こちらの項目' }, meta);
await S.putItems([mine]);
ok('他の PC の項目が同期に残る', !!syncArea._mem['i:other1']);
eq('読み出すと両方見える', (await S.getAll()).items.length, 2);
await S.wipeAll();
delete syncArea._mem[S.WIPE_KEY];
await S.replaceMeta(meta);

console.log('\n--- 回帰: 削除済みの項目を取り込み直さない ---');
const delItem = S.makeItem({ u: 'https://del.example/1', t: '削除する項目' }, meta);
await S.putItems([delItem]);
await S.removeItems([delItem.id]);
// 他の PC がまだ持っていて、同期に載せ直してしまった状況
syncArea._mem['i:' + delItem.id] = { ...delItem, up: delItem.up };
const g1 = await S.getAll();
eq('削除済みは戻ってこない', g1.items.filter(i => i.id === delItem.id).length, 0);
ok('同期側からも片付ける', !syncArea._mem['i:' + delItem.id]);
const g2 = await S.getAll();
eq('二度読んでも増えない（書き込みが止まらなくならない）', g2.items.length, 0);
await S.wipeAll();
delete syncArea._mem[S.WIPE_KEY];
await S.replaceMeta(meta);

console.log('\n--- 削除の取り消し（元に戻す） ---');
const undoItem = S.makeItem({ u: 'https://undo.example/1', t: '元に戻す項目' }, meta);
Object.assign(undoItem, { s: 1, rv: 3, b: 2, kn: 1, knc: 1 });
const undoRich = { th: 'https://undo.example/th.jpg', si: 'サイト名' };
await S.putItems([undoItem], { [undoItem.id]: undoRich });
const undoSnap = structuredClone((await S.getAll()).items.find(i => i.id === undoItem.id));
await S.removeItems([undoItem.id]);
ok('削除の記録が付く', (syncArea._mem.del || []).some(d => d.i === undoItem.id));
eq('削除すると消える', (await S.getAll()).items.filter(i => i.id === undoItem.id).length, 0);
await new Promise(r => setTimeout(r, 5));   // 削除と取り消しが同じミリ秒にならないように
const undoRes = await S.restoreItems([undoSnap], { [undoItem.id]: undoRich });
ok('元に戻せる', undoRes.ok);
const undoAll = await S.getAll();
const undoBack = undoAll.items.find(i => i.id === undoItem.id);
ok('一覧に戻る', !!undoBack);
eq('復習の進み具合・気になり帳の印も元どおり', [undoBack.s, undoBack.rv, undoBack.b, undoBack.kn, undoBack.knc], [1, 3, 2, 1, 1]);
eq('サムネイル等も戻る', undoAll.rich[undoItem.id], undoRich);
ok('削除の記録は外れる', !(syncArea._mem.del || []).some(d => d.i === undoItem.id));
ok('同期にも載り直す', !!syncArea._mem['i:' + undoItem.id]);
ok('更新時刻が新しくなる', undoBack.up > undoSnap.up);
ok('渡した控えは書き換えない', undoSnap.up < undoBack.up);
// 他の PC: 削除の記録を先に受け取って消したあとで、戻した項目が届いた場合
delete localArea._mem['L:' + undoItem.id];
delete localArea._mem['R:' + undoItem.id];
syncArea._mem.del = [...(syncArea._mem.del || []), { i: undoItem.id, t: undoSnap.up + 1 }];
const other = await S.getAll();
ok('他の PC で消えた分も、戻した方が新しいので取り込まれる', other.items.some(i => i.id === undoItem.id));
eq('空の取り消しは何もしない', (await S.restoreItems([])).count, 0);
await S.wipeAll();
delete syncArea._mem[S.WIPE_KEY];
await S.replaceMeta(meta);

console.log('\n--- 回帰: ドメインの記憶が増え続けない ---');
let domRes = null;
for (let i = 0; i < 80; i++) domRes = await S.setMeta({ dom: { ['d' + i + '.example']: 'c0' } });
ok('上限まで刈り込まれる', Object.keys(domRes.meta.dom).length <= S.DOM_MAX);
ok('新しいものが残る', 'd79.example' in domRes.meta.dom);
ok('古いものは落ちる', !('d0.example' in domRes.meta.dom));
ok('meta が同期の1件上限に収まる', S.byteSize(JSON.stringify(domRes.meta)) < 8000);
await S.replaceMeta(meta);

console.log('\n--- 他の PC との同期 ---');
await S.putItems([S.makeItem({ u: 'https://local.example/x', t: 'こちらの項目' }, meta)]);
// 他の PC が保存した項目が sync 経由で降ってくる
syncArea._mem['i:remote1'] = { id: 'remote1', u: 'https://remote.example/a', t: '他のPCで保存', n: '', c: 'c0', g: [], s: 0, f: 0, b: 0, d: Date.now() + 86400000, cr: Date.now(), rv: 0, iv: 0, up: Date.now() };
const merged = await S.getAll();
ok('他の PC の項目が取り込まれる', merged.items.some(i => i.id === 'remote1'));
ok('取り込んだ項目はローカルにも入る', !!localArea._mem['L:remote1']);

// 他の PC で削除された項目は、こちらでも消える
const now = Date.now();
syncArea._mem.del = [...(syncArea._mem.del || []), { i: 'remote1', t: now + 1000 }];
const afterRemoteDelete = await S.getAll();
ok('他の PC の削除が反映される', !afterRemoteDelete.items.some(i => i.id === 'remote1'));
ok('ローカルからも消える', !localArea._mem['L:remote1']);

console.log('\n--- 回帰: 同期の上限を超えても保存できる ---');
await S.wipeAll();
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), s: { ...S.DEFAULT_META.s, syncMax: 20 } });
const many = [];
for (let i = 0; i < 60; i++) {
  many.push(S.makeItem({ u: `https://ex.com/p${i}`, t: `記事 ${i}`, n: 'メモ'.repeat(20) }, meta));
}
for (let i = 0; i < many.length; i += 10) {
  const res = await S.putItems(many.slice(i, i + 10));
  if (!res.ok) { console.log('   保存失敗:', res.error); break; }
}
const big = await S.getAll();
eq('60件すべて読み出せる', big.items.length, 60);
const syncedCount = Object.keys(syncArea._mem).filter(k => k.startsWith('i:')).length;
ok(`同期は上限（20件）までに収まる: ${syncedCount}`, syncedCount <= 20);
ok('同期に載らなかった項目もローカルにある',
  Object.keys(localArea._mem).filter(k => k.startsWith('L:')).length === 60);
const usage2 = await S.usage();
ok('使用量に全件と同期件数が出る', usage2.total === 60 && usage2.synced === syncedCount);
ok('同期容量は上限内', usage2.syncBytes < 102400);

// 同期をオフにすると sync から降ろされる
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), s: { ...S.DEFAULT_META.s, sync: false } });
await S.syncPush();
eq('同期オフで sync 側が空になる', Object.keys(syncArea._mem).filter(k => k.startsWith('i:')).length, 0);
eq('それでも全件読める', (await S.getAll()).items.length, 60);

await S.wipeAll();
eq('すべて削除できる', (await S.getAll()).items.length, 0);
await S.replaceMeta(meta);

console.log('\n--- 回帰: meta は差分マージで書く ---');
await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), cats: [...structuredClone(S.DEFAULT_META).cats, { id: 'cZ', name: '追加', color: '#111111' }] });
const r1 = await S.setMeta({ dom: { 'example.com': 'c1' } });
ok('dom を足しても cats が消えない', r1.ok && r1.meta.cats.some(c => c.id === 'cZ'));
const r2 = await S.setMeta({ s: { hour: 21 } });
ok('s は浅くマージされる', r2.ok && r2.meta.s.hour === 21 && r2.meta.s.notify === true);
ok('先に書いた dom も残る', r2.meta.dom['example.com'] === 'c1');

console.log('\n--- 回帰: 1件あたりのバイト数 ---');
// Chrome 実機で確認: 上限 8192 バイト（UTF-8、日本語は1文字3バイト）
const jp = S.makeItem({ u: 'https://x.com/' + 'a'.repeat(200), t: 'あ'.repeat(200), n: 'あ'.repeat(1200) }, meta);
ok('日本語で上限いっぱいでも 8192 未満', S.itemBytes(jp) < 8192);
ok('その項目は実際に保存できる', (await S.putItems([jp])).ok);
const huge = { ...jp, id: 'huge', n: 'あ'.repeat(4000) };
const hres = await S.putItems([huge]);
ok('大きすぎる項目は保存前に弾く', hres.ok === false && /長すぎます/.test(hres.error));
ok('同期容量エラーの文言', S.describeQuotaError(new Error('QUOTA_BYTES quota exceeded')).includes('端末内'));

/* ---------- 1.8.1 の回帰テスト: 削除の記録 ---------- */
const resetAll = async (m = meta) => {
  await S.wipeAll();
  delete syncArea._mem[S.WIPE_KEY];
  for (const k of Object.keys(localAreaB._mem)) delete localAreaB._mem[k];
  syncArea.errors.length = 0;
  await S.replaceMeta(structuredClone(m));
};
const tombIds = () => [...S.readTombs(syncArea._mem).keys()];
const syncBytes = () => Object.entries(syncArea._mem).reduce((n, [k, v]) => n + new TextEncoder().encode(k + JSON.stringify(v)).length, 0);
const tombKeySizes = () => Object.entries(syncArea._mem)
  .filter(([k]) => k === S.DEL_KEY || S.isTombShardKey(k))
  .map(([k, v]) => new TextEncoder().encode(k + JSON.stringify(v)).length);
/** PC A で保存したものを、PC B が少しずつ取り込んでいく（同期に載るのは新しい分だけなので） */
async function putOnBothPcs(list, chunk = 50) {
  for (let i = 0; i < list.length; i += chunk) {
    await S.putItems(list.slice(i, i + chunk));
    await onPcB(() => S.getAll());
  }
}

console.log('\n--- 回帰: 一度にたくさん消しても削除の記録を落とさない ---');
// 以前は記録を 120 件で切っていたので、まとめて消すと残りが他の PC から戻ってきた
await resetAll();
const many500 = Array.from({ length: 500 }, (_, i) => S.makeItem({ u: `https://bulk.example/${i}`, t: `まとめて ${i}` }, meta));
await putOnBothPcs(many500);
eq('PC B にも 500 件ある', (await onPcB(() => S.getAll())).items.length, 500);
await S.removeItems(many500.map(i => i.id));
eq('同期の書き込みエラーは出ていない', syncArea.errors, []);
eq('500 件すべての記録が残る', many500.filter(i => tombIds().includes(i.id)).length, 500);
ok('記録は複数のキーに分けて持つ', Object.keys(syncArea._mem).filter(k => S.isTombShardKey(k)).length >= 2);
ok('どのキーも 1キー 8192 バイト未満', tombKeySizes().every(n => n < 8192));
ok('旧バージョン向けの del は新しい 120 件まで', Array.isArray(syncArea._mem.del) && syncArea._mem.del.length === S.DEL_MAX);
ok('同期全体も上限内', syncBytes() <= S.SYNC_QUOTA_BYTES && Object.keys(syncArea._mem).length <= S.SYNC_MAX_ITEMS);
eq('PC B でも全部消える', (await onPcB(() => S.getAll())).items.length, 0);
const onB = S.makeItem({ u: 'https://bulk.example/new-on-b', t: 'PC B で保存' }, meta);
await onPcB(() => S.putItems([onB]));
eq('回帰: PC B が何か保存しても、消した項目は戻ってこない', (await S.getAll()).items.map(i => i.id), [onB.id]);

console.log('\n--- 回帰: 同期がいっぱいでも削除の記録を書ける ---');
await resetAll();
const oldOnes = Array.from({ length: 600 }, (_, i) => S.makeItem({ u: `https://old.example/${i}`, t: `古い項目 ${i}` }, meta));
await putOnBothPcs(oldOnes, 60);
const newOnes = Array.from({ length: 260 }, (_, i) => S.makeItem({ u: `https://new.example/${i}`, t: `新しい項目 ${i}`, n: 'メモ'.repeat(30) }, meta));
await putOnBothPcs(newOnes, 65);
ok(`同期に新しい項目が上限近くまで載っている（${syncBytes()} バイト）`, syncBytes() > 80000);
ok('古い項目は同期に載っていない', !Object.keys(syncArea._mem).some(k => k === 'i:' + oldOnes[0].id));
await S.removeItems(oldOnes.map(i => i.id));     // 同期に載っていない 600 件を消す
eq('同期の書き込みエラーは出ていない', syncArea.errors, []);
eq('600 件すべての記録が残る', oldOnes.filter(i => tombIds().includes(i.id)).length, 600);
ok('同期全体は上限内', syncBytes() <= S.SYNC_QUOTA_BYTES);
const bAfterFull = await onPcB(() => S.getAll());
eq('PC B からも消える', bAfterFull.items.filter(i => i.u.startsWith('https://old.example/')).length, 0);
eq('同期から降ろした新しい項目も、どちらの PC にも残る', [
  (await S.getAll()).items.filter(i => i.u.startsWith('https://new.example/')).length,
  bAfterFull.items.filter(i => i.u.startsWith('https://new.example/')).length
], [260, 260]);
await S.syncPush();
ok('載せ直しても上限を超えない', syncBytes() <= S.SYNC_QUOTA_BYTES && !syncArea.errors.length);

console.log('\n--- 回帰: 削除の記録の形と期限 ---');
const DAYMS = 86400000;
const now0 = Date.now();
const tomb = new Map([['keep-1', now0], ['recent', now0 - DAYMS], ['expired', now0 - 61 * DAYMS]]);
const enc = S.encodeTombs(tomb, new Set(['keep-1']), now0);
const back = S.readTombs(enc.keys);
ok('60日を過ぎた記録は捨てる', !back.has('expired'));
eq('期限内の記録は残る（時刻もそのまま）', [back.get('keep-1'), back.get('recent')], [now0, now0 - DAYMS]);
ok('旧形式の del にも写す', enc.keys.del.some(d => d.i === 'recent' && d.t === now0 - DAYMS));
// 入りきらないほど記録があっても、今回の分は必ず残し、古いものから捨てる
const bigTombs = new Map();
for (let i = 0; i < 4000; i++) bigTombs.set('old-' + i, now0 - DAYMS - i * 1000);
const batch = new Set();
for (let i = 0; i < 500; i++) { bigTombs.set('batch-' + i, now0); batch.add('batch-' + i); }
const encBig = S.encodeTombs(bigTombs, batch, now0);
const backBig = S.readTombs(encBig.keys);
ok('今回の 500 件は必ず残る', [...batch].every(id => backBig.has(id)));
ok(`入りきらない古い記録は捨てる（残り ${backBig.size} 件）`, backBig.size < 4500 && encBig.dropped > 0);
ok('捨てるのは古いものから', backBig.has('old-0') && !backBig.has('old-3999'));
ok('キーの数は上限まで', Object.keys(encBig.keys).filter(k => S.isTombShardKey(k)).length <= S.TOMB_SHARDS);
ok('どのキーも 8192 バイト未満',
  Object.entries(encBig.keys).every(([k, v]) => new TextEncoder().encode(k + JSON.stringify(v)).length < 8192));
eq('"__proto__" のような id でも記録が残る', S.readTombs(S.encodeTombs(new Map([['__proto__', now0]]), new Set(), now0).keys).get('__proto__'), now0);

console.log('\n--- 回帰: 旧バージョンの端末と混在しても記録が消えない ---');
await resetAll();
const mixA = S.makeItem({ u: 'https://mix.example/a', t: '新しい版で削除' }, meta);
const mixB = S.makeItem({ u: 'https://mix.example/b', t: '旧版で削除' }, meta);
await putOnBothPcs([mixA, mixB]);
await S.removeItems([mixA.id]);
// 旧バージョン（1.8.0）の端末が自分の削除を del に書く: 読んで → 足して → 120件に切って書く
const oldDel = (syncArea._mem.del || []).filter(d => d.i !== mixA.id);   // たまたま古い内容を読んでいた
syncArea._mem.del = [...oldDel, { i: mixB.id, t: Date.now() }];
delete syncArea._mem['i:' + mixB.id];
const mixOnB = await onPcB(() => S.getAll());
eq('新しい版の記録（del1..）も旧版の記録（del）も効く', mixOnB.items.length, 0);
await S.removeItems(['someone-else']);        // 新しい版が次に書くとき、旧版の記録も取り込む
ok('旧版の記録を分割キーへ引き継ぐ', Object.keys(syncArea._mem).filter(k => S.isTombShardKey(k))
  .some(k => mixB.id in syncArea._mem[k]));
// 旧形式（del だけ）しか無い同期も読める
await resetAll();
const legacyOnly = S.makeItem({ u: 'https://legacy.example/x', t: '旧形式で削除済み' }, meta);
await putOnBothPcs([legacyOnly]);
syncArea._mem.del = [{ i: legacyOnly.id, t: Date.now() + 10 }];
delete syncArea._mem['i:' + legacyOnly.id];
eq('旧形式の記録だけでも削除が伝わる', (await onPcB(() => S.getAll())).items.length, 0);

console.log('\n--- 回帰: 数値の id でも削除が伝わる ---');
await resetAll();
const numItem = S.makeItem({ id: 4242, url: 'https://num.example/1', title: '数値ID' }, meta);
await putOnBothPcs([numItem]);
await S.removeItems([4242]);
ok('旧形式の del には数値のまま写す', (syncArea._mem.del || []).some(d => d.i === 4242));
eq('PC B でも消える', (await onPcB(() => S.getAll())).items.length, 0);

console.log('\n--- 回帰: 削除の記録の読み書きが重ならない ---');
// 以前は2つの削除が重なると、あとから書いた方が先の記録を消していた（消した項目が他の PC から戻る）
await resetAll();
const raceA = S.makeItem({ u: 'https://race.example/a', t: '先に消す' }, meta);
const raceB = S.makeItem({ u: 'https://race.example/b', t: 'すぐあとに消す' }, meta);
await putOnBothPcs([raceA, raceB]);
syncArea.latency = 15;
await Promise.all([S.removeItems([raceA.id]), new Promise(r => setTimeout(r, 5)).then(() => S.removeItems([raceB.id]))]);
syncArea.latency = 0;
ok('同じ画面で続けて消しても、両方の記録が残る', tombIds().includes(raceA.id) && tombIds().includes(raceB.id));
const restoreRace = S.makeItem({ u: 'https://race.example/c', t: '戻しながら消す' }, meta);
await S.putItems([restoreRace]);
const snapC = { ...(await S.getAll()).items.find(i => i.id === restoreRace.id) };
await S.removeItems([restoreRace.id]);
await new Promise(r => setTimeout(r, 5));
syncArea.latency = 15;
const raceD = S.makeItem({ u: 'https://race.example/d', t: '戻している間に消す' }, meta);
await S.putItems([raceD]);
await Promise.all([S.restoreItems([snapC]), new Promise(r => setTimeout(r, 5)).then(() => S.removeItems([raceD.id]))]);
syncArea.latency = 0;
ok('戻している間に消しても、消した方の記録は残る', tombIds().includes(raceD.id) && !tombIds().includes(restoreRace.id));

// 別のタブや Service Worker（＝別のモジュール）とも重ならない: Web Locks で並べる
const S2 = await import(pathToFileURL(path.join(ROOT, 'store.js')).href + '?another-tab');
const navDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
async function crossTabRace(withLocks) {
  await resetAll();
  const x = S.makeItem({ u: 'https://tabs.example/x', t: 'タブ1で消す' }, meta);
  const y = S.makeItem({ u: 'https://tabs.example/y', t: 'タブ2で消す' }, meta);
  await S.putItems([x, y]);
  const tails = new Map();
  const locks = { calls: 0, request(name, cb) {
    this.calls++;
    const run = (tails.get(name) || Promise.resolve()).then(() => cb({ name }));
    tails.set(name, run.then(() => {}, () => {}));
    return run;
  } };
  Object.defineProperty(globalThis, 'navigator', { value: withLocks ? { locks } : {}, configurable: true, writable: true });
  syncArea.latency = 15;
  try { await Promise.all([S.removeItems([x.id]), S2.removeItems([y.id])]); }
  finally { syncArea.latency = 0; Object.defineProperty(globalThis, 'navigator', navDesc); }
  return { both: tombIds().includes(x.id) && tombIds().includes(y.id), calls: locks.calls };
}
const noLock = await crossTabRace(false);
ok('（確認）ロックが無いと別のタブ同士では記録を取り合う', !noLock.both);
const withLock = await crossTabRace(true);
ok('Web Locks があれば別のタブ同士でも両方の記録が残る', withLock.both && withLock.calls >= 2);

console.log('\n--- 回帰: 同期オフのときは削除を他の PC へ伝えない ---');
await resetAll();
const shared = S.makeItem({ u: 'https://shared.example/1', t: '両方の PC にある' }, meta);
await putOnBothPcs([shared]);
await S.replaceMeta({ ...structuredClone(meta), s: { ...meta.s, sync: false } });
await S.removeItems([shared.id]);
ok('記録を残さない', !tombIds().includes(shared.id));
eq('PC B の同じ項目は消えない（「この端末のみ」）', (await onPcB(() => S.getAll())).items.map(i => i.id), [shared.id]);
eq('こちらでは消えている', (await S.getAll()).items.length, 0);

console.log('\n--- 回帰: 元に戻すと、分割した記録からも外れる ---');
await resetAll();
const undoX = S.makeItem({ u: 'https://undo2.example/x', t: '戻す項目' }, meta);
await putOnBothPcs([undoX]);
const undoXSnap = { ...(await S.getAll()).items.find(i => i.id === undoX.id) };
await S.removeItems([undoX.id]);
ok('消すと記録が付く', tombIds().includes(undoX.id));
await new Promise(r => setTimeout(r, 5));
await S.restoreItems([undoXSnap]);
ok('戻すと記録が外れる（分割キー・旧形式とも）', !tombIds().includes(undoX.id) && !(syncArea._mem.del || []).some(d => d.i === undoX.id));
eq('PC B にも戻る', (await onPcB(() => S.getAll())).items.map(i => i.id), [undoX.id]);
await resetAll();

console.log('\n--- 回帰: CSV に書き出す値 ---');
eq('= で始まる値は数式にならないようにする', S.csvCell('=HYPERLINK("http://evil/")'), `"'=HYPERLINK(""http://evil/"")"`);
eq('+ - @ も同じ', ['+1', '-1', '@SUM(A1)'].map(S.csvCell), [`"'+1"`, `"'-1"`, `"'@SUM(A1)"`]);
eq('タブ・CR で始まる値も同じ', ['\tx', '\rx'].map(S.csvCell), ['"\'\tx"', '"\'\rx"']);
eq('ふつうの値はそのまま', [S.csvCell('React 入門'), S.csvCell(3), S.csvCell(null)], ['"React 入門"', '"3"', '""']);

console.log('\n--- エラーメッセージ ---');
ok('同期容量の文言', S.describeQuotaError(new Error('QUOTA_BYTES quota exceeded')).includes('100KB'));
ok('件数超過の文言', S.describeQuotaError(new Error('MAX_ITEMS quota exceeded')).includes('件'));
ok('端末容量の文言', S.describeLocalError(new Error('QUOTA_BYTES quota exceeded')).includes('端末'));

/* ---------- 1.8.2 の回帰テスト ---------- */
console.log('\n--- 回帰: ドメインの記憶は「最近使った順」で刈り込む ---');
await resetAll();
await S.setMeta({ dom: { 'daily.example': 'c1' } });
for (let i = 0; i < S.DOM_MAX - 1; i++) await S.setMeta({ dom: { ['site' + i + '.example']: 'c2' } });
await S.setMeta({ dom: { 'daily.example': 'c1' } });          // いま使い直した
let domKeys = S.domOrder(await S.getMeta());
eq('使い直したドメインは末尾（いちばん新しい）へ', domKeys[domKeys.length - 1], 'daily.example');
await S.setMeta({ dom: { 'new.example': 'c3' } });
domKeys = S.domOrder(await S.getMeta());
ok('新しいサイトを足しても、使い直したドメインは残る', domKeys.includes('daily.example'));
ok('いちばん古いものから落ちる', !domKeys.includes('site0.example') && domKeys.length === S.DOM_MAX);
eq('使い直すとカテゴリも新しい値になる', (await S.setMeta({ dom: { 'daily.example': 'c4' } })).meta.dom['daily.example'], 'c4');

console.log('\n--- 回帰: 消したカテゴリは選ばない ---');
const catMeta = { ...structuredClone(meta), cats: meta.cats.filter(c => c.id !== 'c3') };
eq('覚えているカテゴリがあればそれ', S.pickCat(catMeta, 'c2', 'c1'), 'c2');
eq('消えていれば次の候補（既定のカテゴリ）', S.pickCat(catMeta, 'c3', 'c1'), 'c1');
eq('どれも無ければ先頭のカテゴリ', S.pickCat(catMeta, 'c3', 'gone', undefined), 'c0');
eq('meta が壊れていても既定のカテゴリ', S.pickCat(null, 'x'), S.DEFAULT_META.cats[0].id);

console.log('\n--- 回帰: 同期する件数の上限を 0 にできる ---');
eq('0 は 0 のまま', S.syncMaxOf({ s: { syncMax: 0 } }), 0);
eq('文字の "0" も 0', S.syncMaxOf({ s: { syncMax: '0' } }), 0);
eq('空・不正な値は既定値', [S.syncMaxOf({ s: { syncMax: '' } }), S.syncMaxOf({ s: { syncMax: 'abc' } }), S.syncMaxOf({ s: {} })], [300, 300, 300]);
await resetAll({ ...structuredClone(meta), s: { ...meta.s, syncMax: 0 } });
await S.putItems([S.makeItem({ u: 'https://zero.example/1', t: '同期しない' }, meta)]);
eq('上限 0 なら同期には載せない', Object.keys(syncArea._mem).filter(k => k.startsWith(S.ITEM_PREFIX)).length, 0);
eq('端末内には保存される', (await S.getAll()).items.length, 1);

console.log('\n--- 回帰: 読み込みで二重にしない ---');
const have1 = S.makeItem({ u: 'https://have.example/a?utm_source=x', t: 'すでにある' }, meta);
const have2 = S.makeItem({ u: 'https://have.example/b', t: 'すでにある2' }, meta);
const plan = S.planImport([have1, have2], [
  { ...have1, t: '同じ ID' },                                   // 同期で届いていた分（同じ ID）
  { id: 'other-id', url: 'https://have.example/b#top', title: '同じページ' },   // ID は違うが同じページ
  { url: 'https://new.example/1', title: '新しい' },
  { url: 'https://new.example/1?utm_medium=y', title: 'ファイルの中で重複' },
  { id: 'keep-id', u: 'https://new.example/2', t: 'ID を保つ' },
  { url: 'javascript:alert(1)' }, null, 'x'
], meta);
eq('新しいものだけ読み込む', plan.add.map(a => a.item.t), ['新しい', 'ID を保つ']);
eq('すでにある分の件数', plan.dup, 3);
eq('読み込めない分の件数', plan.invalid, 3);
eq('ID はそのまま使う（サムネイル情報を引き継げる）', plan.add[1].item.id, 'keep-id');
eq('元の ID を返す', plan.add[1].oldId, 'keep-id');
ok('ID の無い形式には新しい ID を振る', plan.add[0].item.id && plan.add[0].oldId === undefined);
const twice = S.planImport([...[have1, have2], ...plan.add.map(a => a.item)], [{ url: 'https://new.example/1' }, { id: 'keep-id', u: 'https://changed.example/' }], meta);
eq('同じバックアップを2回読み込んでも増えない', [twice.add.length, twice.dup], [0, 2]);

// PC B に同期で届いた分があるところへ、PC A の全件のバックアップを読み込む（README の「移行」）
await resetAll();
const migr = Array.from({ length: 5 }, (_, i) => S.makeItem({ u: `https://migrate.example/${i}`, t: `移行 ${i}` }, meta));
await putOnBothPcs(migr);
const backup = (await S.getAll()).items.map(i => ({ ...i }));
const migratedOnB = await onPcB(async () => {
  const p = S.planImport((await S.getAll()).items, backup, meta);
  await S.putItems(p.add.map(a => a.item));
  return (await S.getAll()).items;
});
eq('回帰: 移行先で二重にならない', migratedOnB.length, 5);

console.log('\n--- この日の状態から戻す: 書き換わった項目 ---');
{
  const day = (x, more = {}) => S.makeItem({ id: x, u: `https://day.example/${x}`, t: `題 ${x}`, n: 'メモ', c: 'c1', g: ['a'], s: 1, b: 2, d: 5000, cr: 1000, rv: 2, ...more }, meta);
  const same = day('same'), was = day('chg'), cur = { ...was, t: '別の題', n: '', rv: 7, b: 4, up: 9, kn: 3, knc: 1, knk: 'abcdef0123' };
  const back = S.planRevert([same, cur, day('new')], [day('same'), was, day('gone')], meta);
  eq('書き換わったものだけを挙げる（消えた分・あとから足した分・同じ分は入れない）', back.map(b => b.item.id), ['chg']);
  eq('中身はその日のもの', [back[0].item.t, back[0].item.n, back[0].item.rv, back[0].item.b], ['題 chg', 'メモ', 2, 2]);
  eq('気になり帳へ送った印と保存した日時は、いまのもの', [back[0].item.kn, back[0].item.knc, back[0].item.knk, back[0].item.cr], [3, 1, 'abcdef0123', 1000]);
  eq('いまの項目そのものは書き換えない', cur.t, '別の題');
  // キーの順や、古い形式で欄が無いだけの違いは「変わった」に数えない
  const { iv, f, ...old } = day('same');
  eq('欄が無いだけなら、変わったことにしない', S.planRevert([same], [old], meta).length, 0);
  // その日の URL を、いまは別の項目が使っている
  const moved = { ...day('m'), u: 'https://day.example/moved', t: '移した' }, other = { ...day('o'), u: 'https://day.example/m' };
  const b2 = S.planRevert([moved, other], [day('m')], meta);
  eq('同じページが二重になるときは、URL はいまのまま', [b2[0].item.t, b2[0].item.u], ['題 m', 'https://day.example/moved']);
  eq('URL が使えない・id が無い・同じ id が2つでも壊れない',
    S.planRevert([cur], [{ ...was, u: 'javascript:alert(1)' }, { u: was.u, t: 'x' }, null, was, { ...was, t: '二つ目' }], meta).map(b => b.item.t), ['題 chg']);
}

console.log('\n--- バックアップの設定を読み込む ---');
const curS = structuredClone(S.DEFAULT_META.s);
const san = S.sanitizeSettings({
  steps: [2, '4', -1, 'x', 8], hour: 25, firstDelay: 3, againMode: 'back', notify: false,
  syncMax: 0, defaultCat: 'c2', knUrl: 'https://kn.example/kininari.html', knCat: 'メモ',
  defaultInterval: 7, unknownKey: 'x', badge: 'yes'
}, curS, { cats: meta.cats, knCats: ['メモ', '調べる'] });
eq('正の数だけの間隔を取り込む', san.s.steps, [2, 4, 8]);
eq('範囲外の時刻は丸める', san.s.hour, 23);
eq('真偽値でない値は取り込まない', san.s.badge, true);
eq('0 の上限も取り込む', san.s.syncMax, 0);
ok('知らない項目は取り込まない', !('unknownKey' in san.s));
eq('変わった項目の一覧', san.changed.sort(), ['againMode', 'defaultCat', 'defaultInterval', 'firstDelay', 'hour', 'knCat', 'knUrl', 'notify', 'steps', 'syncMax'].sort());
const bad = S.sanitizeSettings({ defaultCat: 'gone', knCat: '勝手な値', knUrl: 'javascript:alert(1)', againMode: 'x', hour: null, steps: [] }, curS, { cats: meta.cats, knCats: ['メモ'] });
eq('不正な値はどれも取り込まない', bad.changed, []);
eq('いまの設定と同じなら「変わった」ことにしない', S.sanitizeSettings(curS, curS, { cats: meta.cats, knCats: ['調べる'] }).changed, []);
eq('設定が無いバックアップでも壊れない', S.sanitizeSettings(null, curS).s, curS);

console.log('\n--- 回帰: 同期オフの「すべて削除」はこの端末だけ ---');
await resetAll();
const wipeShared = S.makeItem({ u: 'https://wipe.example/1', t: '両方の PC にある' }, meta);
await putOnBothPcs([wipeShared]);
await S.replaceMeta({ ...structuredClone(meta), s: { ...meta.s, sync: false, hour: 7 } });
eq('同期オフなら scope は local', (await S.wipeAll()).scope, 'local');
eq('こちらの項目は消える', (await S.getAll()).items.length, 0);
ok('「すべて削除した」記録を同期に残さない', !(S.WIPE_KEY in syncArea._mem));
eq('PC B の項目は消えない', (await onPcB(() => S.getAll())).items.map(i => i.id), [wipeShared.id]);
eq('共有している設定は残す', (await S.getMeta()).s.hour, 7);
await S.replaceMeta(structuredClone(meta));
eq('同期オンなら scope は all', (await S.wipeAll()).scope, 'all');
ok('同期オンなら記録を残す', S.WIPE_KEY in syncArea._mem);
eq('PC B の項目も消える', (await onPcB(() => S.getAll())).items.length, 0);
await resetAll();

console.log('\n--- 回帰: YouTube の古いページ情報を使わない ---');
const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
scriptingResult = { si: 'YouTube', au: '前のチャンネル', du: 'PT1M', title: '前の動画', desc: '前の説明', ogUrl: 'https://www.youtube.com/watch?v=aBcDeFgHiJk', mvid: '' };
page = await PM.collectPageMeta(1, YT);
eq('og:url が別の動画ならタイトルを使わない', page.title, '');
ok('構造化データも古いと見て、チャンネル名・再生時間を使わない', page.rich.au === undefined && page.rich.du === undefined);
eq('サイト名はそのまま', page.rich.si, 'YouTube');
scriptingResult = { ...scriptingResult, mvid: 'dQw4w9WgXcQ', au: 'いまのチャンネル', du: 'PT2M' };
page = await PM.collectPageMeta(1, YT);
ok('構造化データが今の動画なら、チャンネル名・再生時間は使う', page.rich.au === 'いまのチャンネル' && page.rich.du === 'PT2M' && page.title === '');
scriptingResult = { ...scriptingResult, ogUrl: 'https://www.youtube.com/', mvid: '' };
eq('og:url が動画でない（トップから移った）ときもタイトルを使わない', (await PM.collectPageMeta(1, YT)).title, '');
scriptingResult = { au: 'ch', du: 'PT3M', title: '今の動画', ogUrl: 'https://youtu.be/dQw4w9WgXcQ', mvid: 'dQw4w9WgXcQ' };
page = await PM.collectPageMeta(1, YT);
ok('同じ動画ならそのまま使う', page.title === '今の動画' && page.rich.au === 'ch' && page.rich.du === 'PT3M');
scriptingResult = { title: '記事', au: '著者', ogUrl: 'https://example.com/other' };
eq('YouTube 以外は og:url を見ない', (await PM.collectPageMeta(1, 'https://example.com/a')).title, '記事');
scriptingResult = {};

console.log('\n--- 回帰: 送信中に「気になり帳へ送る」を押しても失敗扱いにしない ---');
await resetAll({ ...structuredClone(knMeta), s: { ...knMeta.s, knOn: true, knUrl: 'https://example.com/kininari.html' } });
fakeBrowser.reset();
fakeBrowser.onCreate = () => new Promise(r => setTimeout(r, 150));   // 1件ずつ少し時間がかかる
const wA = S.makeItem({ u: 'https://wait.example/a', t: '先に送る' }, knMeta);
const wB = S.makeItem({ u: 'https://wait.example/b', t: 'あとから押す' }, knMeta);
await S.putItems([wA, wB]);
await KN.enqueueClip(wA.id);
const firstRun = KN.flushClips();                   // 即保存などで始まった送信
await new Promise(r => setTimeout(r, 20));
await KN.enqueueClip(wB.id);
eq('待たない呼び出しは busy で戻る', (await KN.flushClips({ force: true })).reason, 'busy');
const waited = await KN.flushClips({ force: true, wait: true });
await firstRun;
ok('待つ呼び出しは、送信中の回が終わってから結果を返す', waited.reason !== 'busy' && waited.left === 0);
ok('あとから押した項目も送れている', (await S.getAll()).items.find(i => i.id === wB.id).kn > 0);
fakeBrowser.reset();

console.log('\n--- 送信をオフにしたら再送の予約も止める ---');
await KN.enqueueClip(wA.id);
fakeBrowser.alarms.set(KN.RETRY_ALARM, { periodInMinutes: 5 });
await S.setMeta({ s: { knOn: false } });
eq('オフなら送らない', (await KN.flushClips({ retry: true })).reason, 'off');
ok('再送のアラームを止める', !fakeBrowser.alarms.has(KN.RETRY_ALARM));
await KN.removeFromQueue(wA.id);
await resetAll();

/* ---------- 1.9.0: Google ドライブ同期 ---------- */
// ドライブの API と chrome.identity を、メモリの中だけで再現する
const fakeDrive = {
  files: new Map(), seq: 0, token: 'tok1', tokenSeq: 1,
  downloads: 0, uploads: 0, calls: [], expireOnce: false, failWith: null, networkDown: false,
  authError: null, removedTokens: [], violations: [],
  reset() {
    this.files.clear(); this.seq = 0; this.token = 'tok1'; this.tokenSeq = 1; this.downloads = 0; this.uploads = 0;
    this.calls = []; this.expireOnce = false; this.failWith = null; this.networkDown = false; this.authError = null; this.removedTokens = [];
  },
  byName(n) { return [...this.files.values()].filter(f => f.name === n).sort((a, b) => a.created - b.created); },
  backups() { return [...this.files.values()].filter(f => f.name.startsWith('recall-backup-')).map(f => f.name).sort(); },
  add(name, content) { const id = 'f' + (++this.seq); this.files.set(id, { id, name, content, version: 1, created: this.seq }); return id; },
  remote() { const f = this.byName('recall-sync.json')[0]; return f ? JSON.parse(f.content) : null; },
  async fetch(url, init = {}) {
    const u = new URL(url);
    const method = (init.method || 'GET').toUpperCase();
    const res = (status, body, text) => ({
      ok: status >= 200 && status < 300, status,
      json: async () => body, text: async () => (text !== undefined ? text : JSON.stringify(body))
    });
    if (u.hostname === 'accounts.google.com') return res(200, {});
    this.calls.push(`${method} ${u.pathname}`);
    if (this.networkDown) throw new TypeError('Failed to fetch');
    if (this.failWith) return res(this.failWith.status, { error: this.failWith.error });
    if (this.expireOnce) { this.expireOnce = false; return res(401, { error: { code: 401, message: 'Invalid Credentials' } }); }
    if ((init.headers || {}).Authorization !== 'Bearer ' + this.token) return res(401, { error: { code: 401, message: 'Invalid Credentials' } });
    if (u.pathname === '/drive/v3/files' && method === 'GET') {
      if (u.searchParams.get('spaces') !== 'appDataFolder') this.violations.push('appDataFolder 以外を探した');
      const q = u.searchParams.get('q') || '';
      let files = [...this.files.values()];
      const eqm = q.match(/name = '([^']+)'/), cm = q.match(/name contains '([^']+)'/);
      if (eqm) files = files.filter(f => f.name === eqm[1]);
      if (cm) files = files.filter(f => f.name.includes(cm[1]));
      files.sort((a, b) => a.created - b.created);
      return res(200, { files: files.map(f => ({ id: f.id, name: f.name, version: String(f.version), size: String(f.content.length) })) });
    }
    if (u.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(init.body);
      if (JSON.stringify(meta.parents) !== '["appDataFolder"]') this.violations.push('appDataFolder 以外に作った: ' + meta.name);
      const id = this.add(meta.name, '');
      return res(200, { id, version: '1' });
    }
    let m = u.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (m && method === 'GET' && u.searchParams.get('alt') === 'media') {
      const f = this.files.get(decodeURIComponent(m[1]));
      if (!f) return res(404, { error: { code: 404, message: 'File not found' } });
      this.downloads++;
      return res(200, null, f.content);
    }
    if (m && method === 'DELETE') { this.files.delete(decodeURIComponent(m[1])); return res(204, null, ''); }
    if (m && method === 'PATCH') {                                  // 名前だけを変える
      const f = this.files.get(decodeURIComponent(m[1]));
      f.name = JSON.parse(init.body).name; f.version++;
      return res(200, { id: f.id });
    }
    m = u.pathname.match(/^\/upload\/drive\/v3\/files\/([^/]+)$/);
    if (m && method === 'PATCH') {
      const f = this.files.get(decodeURIComponent(m[1]));
      if (!f) return res(404, { error: { code: 404, message: 'File not found' } });
      f.content = init.body; f.version++; this.uploads++;
      return res(200, { id: f.id, version: String(f.version) });
    }
    return res(400, { error: { code: 400, message: 'unknown ' + method + ' ' + u.pathname } });
  }
};
globalThis.fetch = (url, init) => fakeDrive.fetch(url, init);
chrome.identity = {
  getAuthToken: async () => { if (fakeDrive.authError) throw new Error(fakeDrive.authError); return { token: fakeDrive.token }; },
  removeCachedAuthToken: async ({ token }) => {
    fakeDrive.removedTokens.push(token);
    if (token === fakeDrive.token) fakeDrive.token = 'tok' + (++fakeDrive.tokenSeq);
  }
};
const READY_MANIFEST = { version: '1.9.0', oauth2: { client_id: '1234-abcd.apps.googleusercontent.com', scopes: ['https://www.googleapis.com/auth/drive.appdata'] } };
chrome.runtime.getManifest = () => READY_MANIFEST;
const DR = await import(pathToFileURL(path.join(ROOT, 'drive.js')).href);

// もう1台（別の Chrome アカウントで、Chrome の同期を共有しない PC）
const syncAreaC = makeArea({ perItem: 8192, total: 102400, maxItems: 512 });
const localAreaC = makeArea({ perItem: Infinity, total: Infinity, maxItems: Infinity });
async function onPcC(fn) {
  const [l, sy] = [chrome.storage.local, chrome.storage.sync];
  chrome.storage.local = localAreaC; chrome.storage.sync = syncAreaC;
  try { return await fn(); } finally { chrome.storage.local = l; chrome.storage.sync = sy; }
}

console.log('\n--- Google ドライブ同期: 内容を合わせる（純粋な関数） ---');
const D0 = Date.now();
const dit = (id, up, extra = {}) => ({ ...S.makeItem({ id, u: `https://drive.example/${id}`, t: id, c: 'c0', ...extra }, meta), up });
let mg = DR.mergeSync({ items: [dit('a', 100), dit('b', 200)], tombs: {}, wipe: 0 }, { items: [dit('a', 150), dit('b', 150), dit('c', 100)], tombs: {}, wipe: 0 }, D0);
eq('同じ項目は更新の新しい方', mg.items.map(i => `${i.id}:${i.up}`).sort(), ['a:150', 'b:200', 'c:100']);
eq('端末に書くのはドライブの方が新しい分だけ', mg.put.map(i => i.id).sort(), ['a', 'c']);
mg = DR.mergeSync({ items: [dit('a', D0 - 1000)], tombs: {} }, { items: [], tombs: { a: D0 - 500 } }, D0);
eq('ドライブの削除の記録で消える', mg.items.length, 0);
mg = DR.mergeSync({ items: [dit('a', D0 - 100)], tombs: {} }, { items: [], tombs: { a: D0 - 500 } }, D0);
eq('消したあとで戻した（更新が新しい）項目は残る', mg.items.map(i => i.id), ['a']);
mg = DR.mergeSync({ items: [dit('a', D0 - 2000), dit('b', D0)], tombs: {} }, { items: [], tombs: {}, wipe: D0 - 1000 }, D0);
eq('「すべて削除」より前の内容は消える', mg.items.map(i => i.id), ['b']);
mg = DR.mergeSync({ items: [], tombs: { old: D0 - 61 * 86400000, keep: D0 - 1000 } }, null, D0);
eq('60日を過ぎた削除の記録は捨てる', Object.keys(mg.tombs), ['keep']);
mg = DR.mergeSync({ items: [dit('a', 1), dit('b', 1)], rich: { a: { si: '端末' } } }, { items: [], rich: { a: { si: 'ドライブ' }, b: { si: 'ドライブ' } } }, D0);
eq('サムネイル情報は端末を優先し、無い分だけドライブから', mg.rich, { a: { si: '端末' }, b: { si: 'ドライブ' } });
const snapA = DR.buildSnapshot({ items: [dit('b', 2), dit('a', 1)], rich: {}, tombs: { z: 5, y: 4 }, wipe: 0, meta }, 111);
const snapB = DR.buildSnapshot({ items: [dit('a', 1), dit('b', 2)], rich: {}, tombs: { y: 4, z: 5 }, wipe: 0, meta: { ...meta, s: { ...meta.s, hour: 3 } } }, 222);
eq('並び順・保存時刻・設定が違っても、中身が同じなら指紋は同じ', DR.fingerprint(snapA), DR.fingerprint(snapB));
ok('項目の更新時刻が変われば指紋も変わる', DR.fingerprint(snapA) !== DR.fingerprint(DR.buildSnapshot({ items: [dit('a', 1), dit('b', 3)], rich: {}, tombs: { y: 4, z: 5 }, wipe: 0, meta }, 1)));
ok('ドメインの記憶（閲覧したサイト）はドライブに載せない', !('dom' in snapA.meta));
eq('Recall のファイルでなければ読まない', [DR.parseSnapshot(null), DR.parseSnapshot({ items: [] }), DR.parseSnapshot({ app: 'x', items: [] })], [null, null, null]);
const parsed = DR.parseSnapshot({
  app: 'recall', items: [dit('ok1', 5), { ...dit('js', 5), u: 'javascript:alert(1)' }, dit('ok1', 9), { u: 'https://noid.example/' }],
  rich: { ok1: { th: 'javascript:x', si: 'サイト', bad: 1 }, js: { si: 'x' } },
  tombs: { t1: 10, t2: 'x' }, wipe: 3,
  meta: { cats: [{ id: 'cA', name: 'A', color: '#123456' }, { id: 'bad id"', name: 'x' }, { id: 'cB', name: 'B', color: 'red' }], s: { hour: 7 } }
});
eq('http(s) の項目だけ・ID の重複は先のものだけ読む', parsed.items.map(i => `${i.id}:${i.up}`), ['ok1:5']);
eq('サムネイル情報も確かめて読む', parsed.rich, { ok1: { si: 'サイト' } });
eq('削除の記録は数値だけ', parsed.tombs, { t1: 10 });
eq('カテゴリは不正な id を捨て、色を確かめる', parsed.meta.cats, [{ id: 'cA', name: 'A', color: '#123456' }, { id: 'cB', name: 'B', color: '#94a3b8' }]);
eq('項目が指しているのに無いカテゴリを拾う', DR.missingCats([{ c: 'c0' }, { c: 'cA' }, { c: 'cA' }, { c: 'gone' }], meta.cats, parsed.meta.cats).map(c => c.id), ['cA']);
eq('バックアップの名前は日付', DR.backupName(new Date(2026, 0, 5, 23).getTime()), 'recall-backup-2026-01-05.json');
eq('エラーの種類', ['The user did not approve access.', 'The user is not signed in.', "OAuth2 request failed: Service responded with error: 'bad client id: x'", 'OAuth2 not granted or revoked.', 'Failed to fetch', 'なにか'].map(m => DR.classifyError(new Error(m)).code),
  ['denied', 'signin', 'clientid', 'auth', 'offline', 'failed']);

console.log('\n--- Google ドライブ同期: 2台の PC ---');
await resetAll({ ...structuredClone(meta), s: { ...meta.s, sync: false, driveOn: true } });
fakeDrive.reset();
const dg1 = S.makeItem({ u: 'https://drive.example/1', t: 'A の項目1', c: 'c1' }, meta);
const dg2 = S.makeItem({ u: 'https://drive.example/2', t: 'A の項目2', c: 'c2' }, meta);
await S.putItems([dg1, dg2], { [dg1.id]: { si: 'サイトA' } });
let gr = await DR.syncDrive();
ok('PC A: 同期できる', gr.ok && gr.uploaded);
eq('ドライブに同期用のファイルが1つ', fakeDrive.byName(DR.DRIVE_FILE).length, 1);
eq('ドライブに2件', fakeDrive.remote().items.length, 2);
ok('サムネイル情報も載る', fakeDrive.remote().rich[dg1.id].si === 'サイトA');
eq('その日のバックアップが1つできる', fakeDrive.backups().length, 1);
eq('Chrome の同期はオフのまま（ドライブだけで運ぶ）', Object.keys(syncArea._mem).filter(k => k.startsWith('i:')).length, 0);
gr = await onPcB(() => DR.syncDrive());
const onB1 = (await onPcB(() => S.getAll()));
eq('PC B に2件届く', onB1.items.map(i => i.id).sort(), [dg1.id, dg2.id].sort());
eq('更新時刻は付け直さない', onB1.items.find(i => i.id === dg1.id).up, (await S.getAll()).items.find(i => i.id === dg1.id).up);
eq('サムネイル情報も届く', onB1.rich[dg1.id], { si: 'サイトA' });
eq('PC B の取り込み件数', gr.put, 2);
const dlBefore = fakeDrive.downloads, upBefore = fakeDrive.uploads;
gr = await DR.syncDrive();
ok('変わっていなければダウンロードもアップロードもしない', gr.ok && gr.skipped && fakeDrive.downloads === dlBefore && fakeDrive.uploads === upBefore);

await new Promise(r => setTimeout(r, 5));
await onPcB(async () => {
  const cur = (await S.getAll()).items.find(i => i.id === dg1.id);
  await S.putItems([{ ...cur, n: 'B で書いたメモ' }]);
  await DR.syncDrive();
});
await DR.syncDrive();
eq('B での編集が A に届く', (await S.getAll()).items.find(i => i.id === dg1.id).n, 'B で書いたメモ');

const dg2full = { ...(await S.getAll()).items.find(i => i.id === dg2.id) };
await new Promise(r => setTimeout(r, 5));
await S.removeItems([dg2.id]);
const tombG2 = (localArea._mem[S.LOCAL_TOMBS_KEY] || {})[dg2.id];
ok('A に削除の記録が残る（Chrome の同期がオフでも）', tombG2 > 0);
await DR.syncDrive();
eq('ドライブにも削除の記録が載る', fakeDrive.remote().tombs[dg2.id], tombG2);
await onPcB(() => DR.syncDrive());
ok('A で消すと B でも消える', !(await onPcB(() => S.getAll())).items.some(i => i.id === dg2.id));
eq('B の削除の記録は A と同じ時刻（「今」にしない）', (localAreaB._mem[S.LOCAL_TOMBS_KEY] || {})[dg2.id], tombG2);
await new Promise(r => setTimeout(r, 5));
await S.restoreItems([dg2full]);
ok('元に戻すと A の削除の記録から外れる', !((localArea._mem[S.LOCAL_TOMBS_KEY] || {})[dg2.id]));
await DR.syncDrive();
await onPcB(() => DR.syncDrive());
ok('元に戻すと B にも戻る', (await onPcB(() => S.getAll())).items.some(i => i.id === dg2.id));

console.log('\n--- Google ドライブ同期: 2台が同時に書いたとき ---');
const mainFile = fakeDrive.byName(DR.DRIVE_FILE)[0];
const stale = JSON.parse(mainFile.content);
stale.items = stale.items.filter(i => i.id !== dg1.id);           // ほかの PC が古い内容で上書きした
mainFile.content = JSON.stringify(stale); mainFile.version++;
await DR.syncDrive();
ok('上書きで消えた分も、持っている PC の次の同期で戻る', fakeDrive.remote().items.some(i => i.id === dg1.id));
ok('上書きされても A の項目は消えない', (await S.getAll()).items.some(i => i.id === dg1.id));
fakeDrive.add(DR.DRIVE_FILE, JSON.stringify(DR.buildSnapshot({ items: [dit('twin1', Date.now())], rich: {}, tombs: {}, wipe: 0, meta }, Date.now())));
await DR.syncDrive();
eq('同じ名前のファイルが2つできても1つにまとめる', fakeDrive.byName(DR.DRIVE_FILE).length, 1);
ok('もう一方の中身も取り込む', (await S.getAll()).items.some(i => i.id === 'twin1') && fakeDrive.remote().items.some(i => i.id === 'twin1'));

console.log('\n--- Google ドライブ同期: 認証とエラー ---');
fakeDrive.expireOnce = true;
gr = await DR.syncDrive({ force: true });
ok('トークンが切れていたら1回だけ取り直して続ける', gr.ok && fakeDrive.removedTokens.includes('tok1'));
fakeDrive.failWith = { status: 403, error: { code: 403, message: 'Google Drive API has not been used in project 1 before or it is disabled.', errors: [{ reason: 'accessNotConfigured' }] } };
gr = await DR.syncDrive({ force: true });
eq('Drive API が無効なら知らせる', gr.reason, 'api');
eq('結果を控える（設定画面に出す）', (await DR.getDriveState()).err, 'api');
fakeDrive.failWith = { status: 503, error: { code: 503, message: 'backendError' } };
eq('混み合っているとき', (await DR.syncDrive({ force: true })).reason, 'busy');
fakeDrive.failWith = null;
fakeDrive.networkDown = true;
eq('ネットにつながらないとき', (await DR.syncDrive({ force: true })).reason, 'offline');
fakeDrive.networkDown = false;
gr = await DR.syncDrive({ force: true });
ok('つながったら戻る', gr.ok && (await DR.getDriveState()).err === '');
chrome.runtime.getManifest = () => ({ version: '1.9.0', oauth2: { client_id: 'YOUR_CLIENT_ID.apps.googleusercontent.com' } });
const callsBefore = fakeDrive.calls.length;
gr = await DR.syncDrive({ force: true });
ok('client_id が未設定なら通信しない', gr.reason === 'noclient' && fakeDrive.calls.length === callsBefore);
eq('つなぐボタンも同じ理由で止まる', (await DR.connectDrive()).reason, 'noclient');
chrome.runtime.getManifest = () => READY_MANIFEST;
fakeDrive.authError = 'The user did not approve access.';
eq('許可の画面で断られたとき', (await DR.connectDrive()).reason, 'denied');
fakeDrive.authError = null;
await S.setMeta({ s: { driveOn: false } });
eq('オフなら何もしない', (await DR.syncDrive()).reason, 'off');
gr = await DR.connectDrive();
ok('つなぐとオンになり、すぐに同期する', gr.ok && (await S.getMeta()).s.driveOn === true);

console.log('\n--- Google ドライブ同期: 入れ直した PC で戻す ---');
await S.setMeta({ cats: [...(await S.getMeta()).cats, { id: 'cDrive', name: 'ドライブ用', color: '#123456' }], s: { hour: 21 } });
await S.putItems([S.makeItem({ u: 'https://drive.example/cat', t: 'カテゴリつき', c: 'cDrive' }, meta)]);
await DR.syncDrive();
const totalA = (await S.getAll()).items.length;
await onPcC(async () => {
  await S.replaceMeta({ ...structuredClone(S.DEFAULT_META), s: { ...S.DEFAULT_META.s, driveOn: true } });
  const r = await DR.syncDrive();
  const c = await S.getAll();
  eq('入れ直した PC に全件が戻る', [r.ok, c.items.length], [true, totalA]);
  ok('カテゴリも戻る', c.meta.cats.some(x => x.id === 'cDrive' && x.name === 'ドライブ用'));
  eq('設定も戻る', c.meta.s.hour, 21);
  ok('ドライブ同期はオンのまま', c.meta.s.driveOn === true);
});

console.log('\n--- Google ドライブ同期: 日ごとのバックアップ ---');
for (let k = 1; k <= 9; k++) await DR.syncDrive({ force: true, now: Date.now() + k * 86400000 });
eq('バックアップは7日分だけ残す', fakeDrive.backups().length, DR.BACKUP_KEEP);
eq('残るのは新しい日', fakeDrive.backups()[DR.BACKUP_KEEP - 1], DR.backupName(Date.now() + 9 * 86400000));
const lb = await DR.listBackups();
ok('一覧は新しい順', lb.ok && lb.backups[0].name === DR.backupName(Date.now() + 9 * 86400000) && lb.backups.length === DR.BACKUP_KEEP);
const gb = await DR.getBackup(lb.backups[0].id);
eq('バックアップを読み込みと同じ形で返す', [gb.ok, gb.data.items.length, Array.isArray(gb.data.meta.cats)], [true, totalA, true]);

console.log('\n--- Google ドライブ同期: すべて削除 ---');
const backupsBefore = fakeDrive.backups().length;
eq('ドライブ同期中の「すべて削除」はほかの PC とも共有する', (await S.wipeAll()).scope, 'all');
ok('ドライブとのつながりは残す', (await S.getMeta()).s.driveOn === true);
await DR.syncDrive();
eq('ドライブからも消える', fakeDrive.remote().items.length, 0);
await onPcC(() => DR.syncDrive());
eq('Chrome の同期を共有しない PC でも、ドライブ経由で消える', (await onPcC(() => S.getAll())).items.length, 0);
eq('日ごとのバックアップは残る（空では上書きしない）', fakeDrive.backups().length, backupsBefore);
ok('「すべて削除」したあとは、ドライブからカテゴリや設定を戻さない', !(await S.getMeta()).cats.some(c => c.id === 'cDrive') && (await S.getMeta()).s.hour !== 21);
const restore = await DR.getBackup((await DR.listBackups()).backups[0].id);
ok('バックアップから戻せる中身がある', restore.ok && restore.data.items.length === totalA);

eq('ドライブのアプリ専用の領域だけを使う（ほかのファイルには触れない）', fakeDrive.violations, []);

console.log('\n--- Google ドライブ同期: 止まったときの通知 ---');
const DNOW = Date.now();
ok('許可切れなら知らせる', !!DR.driveAlertFor({ ok: false, reason: 'auth' }, 0, DNOW));
ok('ログアウト・Cloud の設定も知らせる', ['signin', 'clientid', 'api'].every(r => DR.driveAlertFor({ ok: false, reason: r }, 0, DNOW)));
ok('オフライン・混雑・オフは知らせない（自動で直る・使っていない）', ['offline', 'busy', 'off', 'failed'].every(r => DR.driveAlertFor({ ok: false, reason: r }, 0, DNOW) === null));
ok('うまくいったときは知らせない', DR.driveAlertFor({ ok: true }, 0, DNOW) === null);
ok('同じ日のうちは2回目を出さない', DR.driveAlertFor({ ok: false, reason: 'auth' }, DNOW - 3600000, DNOW) === null);
ok('1日たったらまた知らせる', !!DR.driveAlertFor({ ok: false, reason: 'auth' }, DNOW - DR.DRIVE_ALERT_EVERY - 1, DNOW));
eq('通知の見出し', DR.driveAlertFor({ ok: false, reason: 'auth' }, 0, DNOW).title, 'Google ドライブとの同期が止まっています');

console.log('\n--- Google ドライブ同期: やめる ---');
await DR.disconnectDrive();
ok('オフになる', (await S.getMeta()).s.driveOn === false);
ok('許可（トークン）を手放す', fakeDrive.removedTokens.length >= 2);
eq('控えも消す', await DR.getDriveState(), {});
await S.removeItems([]);
await resetAll();

/* ---------- 1.11.1 の回帰テスト ---------- */
{
  const tick = () => new Promise(r => setTimeout(r, 5));
  const driveMeta = () => ({ ...structuredClone(S.DEFAULT_META), s: { ...S.DEFAULT_META.s, sync: false, driveOn: true } });
  const freshPair = async () => {        // PC A と、Chrome の同期を共有しない PC C を、どちらも空にする
    await resetAll(driveMeta());
    await onPcC(async () => { await chrome.storage.local.clear(); await chrome.storage.sync.clear(); await S.replaceMeta(driveMeta()); });
    fakeDrive.reset();
  };
  const roundTrips = async (n) => {      // 何も変えずに A と C が交互に同期したとき、何回アップロードするか
    const before = fakeDrive.uploads;
    for (let i = 0; i < n; i++) { await DR.syncDrive(); await onPcC(() => DR.syncDrive()); }
    return fakeDrive.uploads - before;
  };

  console.log('\n--- 回帰 1.11.1: カテゴリの比べ方（キーの順番が変わっても同じ） ---');
  await resetAll();
  await S.replaceMeta(structuredClone(S.DEFAULT_META));
  ok('保存して読み直した既定のカテゴリは「触っていない」とみなす', S.isDefaultCats((await S.getMeta()).cats));
  ok('名前を変えたら「触っていない」ではない', !S.isDefaultCats(S.DEFAULT_META.cats.map((c, i) => (i === 3 ? { ...c, name: '業務' } : c))));

  console.log('\n--- 回帰 1.11.1: 同じ中身なら送り直さない ---');
  await freshPair();
  const p1 = S.makeItem({ u: 'https://pair.example/1', t: '1件目', c: 'c1' }, meta);
  await S.putItems([p1], { [p1.id]: { th: 'https://pair.example/old.png', si: '古い' } });
  await DR.syncDrive();
  await onPcC(() => DR.syncDrive());
  eq('何も変えなければ、2台が何度同期しても送らない', await roundTrips(3), 0);
  await tick();
  await onPcC(async () => { const it = (await S.getAll()).items[0]; await S.putItems([{ ...it, n: 'C で編集' }], { [it.id]: { th: 'https://pair.example/new.png', si: '新しい' } }); await DR.syncDrive(); });
  await DR.syncDrive();
  eq('新しくなったサムネイルがほかの PC に届く', (await S.getAll()).rich[p1.id], { si: '新しい', th: 'https://pair.example/new.png' });
  eq('届いたあとも送り合わない', await roundTrips(3), 0);
  await localArea.set({ ['R:' + p1.id]: { si: 'A だけ違う' } });         // 項目は同じ時刻で、付随情報だけ違う
  const settle = await roundTrips(1);
  ok('付随情報だけが違う2台も、1往復でそろう', settle <= 1 && await roundTrips(3) === 0);
  eq('同じ時刻ならドライブの方にそろう', (await S.getAll()).rich[p1.id].si, '新しい');
  await S.setMeta({ cats: (await S.getMeta()).cats.map(c => (c.id === 'c3' ? { ...c, name: '業務' } : c)) });
  await DR.syncDrive();
  eq('カテゴリ名を変えた PC は、それをドライブに載せる', fakeDrive.remote().meta.cats.find(c => c.id === 'c3').name, '業務');
  eq('カテゴリ名の違う2台が、互いを書き換え合わない', await roundTrips(3), 0);

  console.log('\n--- 回帰 1.11.1: ドライブの同期ファイルが壊れているとき ---');
  await freshPair();
  await S.putItems([S.makeItem({ u: 'https://broken.example/1', t: '大事' }, meta)]);
  await DR.syncDrive();
  const bf = fakeDrive.byName(DR.DRIVE_FILE)[0];
  const cut = bf.content.slice(0, bf.content.length >> 1);
  bf.content = cut; bf.version++;
  const br = await onPcC(() => DR.syncDrive());
  eq('空の PC は止まって知らせる', [br.ok, br.reason], [false, 'corrupt']);
  eq('壊れたファイルには触らない（空の内容で上書きしない）', fakeDrive.byName(DR.DRIVE_FILE).map(f => f.content), [cut]);
  ok('止まったことを通知する', !!DR.driveAlertFor(br, 0, Date.now()));
  const br2 = await DR.syncDrive();
  eq('中身のある PC は、新しいファイルを作って続ける', [br2.ok, fakeDrive.remote().items.length], [true, 1]);
  eq('壊れたファイルは消さずに、名前を変えて残す', [...fakeDrive.files.values()].filter(f => f.name.startsWith(DR.BROKEN_PREFIX)).map(f => f.content), [cut]);
  ok('そのあとは空の PC にも届く', (await onPcC(() => DR.syncDrive())).ok && (await onPcC(() => S.getAll())).items.length === 1);
  await freshPair();
  fakeDrive.add(DR.DRIVE_FILE, '');
  ok('作っただけでまだ空のファイルは、壊れたとはみなさない', (await DR.syncDrive()).ok);

  console.log('\n--- 回帰 1.11.1: 設定をドライブから戻すのは、初めてつないだときだけ ---');
  await freshPair();
  await DR.syncDrive();                                    // まだ1件も無いうちにつないだ
  await S.setMeta({ s: { hour: 22, knUrl: 'https://kn.example/k.html' } });
  await DR.syncDrive({ force: true });
  eq('0件のまま設定を変えて「今すぐ同期」しても、前の設定に戻らない', [(await S.getMeta()).s.hour, (await S.getMeta()).s.knUrl], [22, 'https://kn.example/k.html']);

  console.log('\n--- 回帰 1.11.1: 設定を戻しても、ドライブとのつながりは変えない ---');
  const back = S.sanitizeSettings({ driveOn: false, hour: 20 }, { ...S.DEFAULT_META.s, driveOn: true }, { cats: S.DEFAULT_META.cats, knCats: ['調べる'] });
  eq('driveOn はそのまま、ほかの設定は戻る', [back.s.driveOn, back.s.hour], [true, 20]);

  console.log('\n--- 回帰 1.11.1: 同じページを1件にまとめる ---');
  const two = [
    { ...S.makeItem({ id: 'first', u: 'https://same.example/p', t: '先', n: 'メモA', g: ['a'], c: 'c1', s: 1, b: 3, rv: 5, d: 111, f: 0 }, meta), cr: 1000, up: 2000 },
    { ...S.makeItem({ id: 'later', u: 'https://www.same.example/p?utm_source=x', t: 'あと', n: 'メモB', g: ['b'], c: 'c2', s: 0, b: 0, rv: 0, d: 222, f: 1 }, meta), cr: 1500, up: 3000 }
  ];
  const ms = S.mergeSamePage(two);
  eq('残すのは先に保存した方', [ms.item.id, ms.item.cr, ms.gone], ['first', 1000, ['later']]);
  eq('タイトル・カテゴリは最後に触った方', [ms.item.t, ms.item.c], ['あと', 'c2']);
  ok('メモは両方残る', ms.item.n.includes('メモA') && ms.item.n.includes('メモB'));
  eq('タグは両方・お気に入りはどちらか', [[...ms.item.g].sort(), ms.item.f], [['a', 'b'], 1]);
  eq('復習の進み具合は回数の多い方', [ms.item.s, ms.item.b, ms.item.rv, ms.item.d], [1, 3, 5, 111]);
  eq('並び順が逆でも同じ結果（どの PC でまとめても同じ）', S.mergeSamePage([...two].reverse()), ms);
  const knTwo = S.mergeSamePage([two[0], { ...two[1], kn: 9, knc: 1, knk: 'k1' }]);
  eq('気になり帳に送った方の URL と番号を残す', [knTwo.item.u, knTwo.item.kn, knTwo.item.knc, knTwo.item.knk], [two[1].u, 9, 1, 'k1']);
  await freshPair();
  const dA = S.makeItem({ u: 'https://dup.example/x', t: 'A で保存', n: 'Aのメモ' }, meta);
  await S.putItems([dA]); await DR.syncDrive(); await tick();
  const dC = S.makeItem({ u: 'https://dup.example/x?utm_source=mail', t: 'C で保存', n: 'Cのメモ' }, meta);
  await onPcC(async () => { await S.putItems([dC]); await DR.syncDrive(); await S.dedupePages([dA.id]); await DR.syncDrive(); });
  await DR.syncDrive();
  eq('2台で同じページを保存しても、同期すると1件になる', [(await S.getAll()).items.map(i => i.id), (await onPcC(() => S.getAll())).items.map(i => i.id)], [[dA.id], [dA.id]]);
  await S.putItems([{ ...dA, id: 'old1' }, { ...dA, id: 'old2' }]);
  eq('いま増えた項目に関わらない重複には触らない', [await S.dedupePages(['ほか']), (await S.getAll()).items.length], [[], 3]);

  console.log('\n--- 回帰 1.11.1: 間隔を変えたときの次回の予定 ---');
  const dd = (it) => Math.round((new Date(S.dueForInterval(it, meta)).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
  eq('固定の間隔ならその日数', dd({ iv: 5, s: 1, b: 3 }), 5);
  eq('自動なら、いまの段の日数', dd({ iv: 0, s: 1, b: 2 }), S.DEFAULT_STEPS[2]);
  eq('まだ復習していなければ、最初の復習まで', dd({ iv: 0, s: 0, b: 0 }), meta.s.firstDelay ?? 1);

  console.log('\n--- 回帰 1.11.1: 設定が大きくなりすぎても保存できる ---');
  await resetAll();
  const wide = Array.from({ length: 50 }, (_, i) => ({ id: 'cat' + i, name: 'とても長いカテゴリの名前その' + i, color: '#123456' }));
  await S.setMeta({ cats: [S.DEFAULT_META.cats[0], ...wide] });
  for (let i = 0; i < S.DOM_MAX; i++) await S.setMeta({ dom: { [`long-domain-name-for-size-check-${i}.example.com`]: 'cat1' } });
  const big = await S.setMeta({ s: { hour: 7 } });
  ok('カテゴリが多くても、ドメインの記憶を減らして保存する', big.ok && big.meta.cats.length === 51 && big.meta.s.hour === 7);
  eq('いちばん新しいドメインは残る', S.domOrder(big.meta).at(-1), `long-domain-name-for-size-check-${S.DOM_MAX - 1}.example.com`);

  console.log('\n--- 回帰 1.11.1: 消した・名前を変えたカテゴリを、気になり帳から足し直さない ---');
  const km = { cats: [{ id: 'c0', name: '未分類' }, { id: 'c1', name: '学習' }], knSkip: [] };
  eq('消した名前を控える（前後の空白・大文字小文字は区別しない）', S.knSkipAfter(km, [' Work ', '仕事']), ['work', '仕事']);
  eq('同じ名前のカテゴリをまた足したら、控えから外す', S.knSkipAfter({ ...km, cats: [...km.cats, { id: 'c9', name: '仕事' }], knSkip: ['work', '仕事'] }), ['work']);
  eq('控えには上限がある（古いものから忘れる）', S.knSkipAfter(km, Array.from({ length: 40 }, (_, i) => 'n' + i)).length, S.KN_SKIP_MAX);
  const mf = KN.mergeFolderCats(km.cats, [{ name: '仕事' }, { name: '料理' }, { name: '学習' }], () => 'cN', ['仕事']);
  eq('控えにある名前は足さず、ほかは足す', [mf.added, mf.hidden, mf.same], [['料理'], ['仕事'], 1]);
  ok('足さなかったことを伝える', KN.knSyncMessage({ ok: true, moved: 0, created: [], added: [], hidden: ['仕事'] }).includes('仕事'));

  console.log('\n--- 回帰 1.11.1: 気になり帳で消したフォルダを、Recall から作り直さない ---');
  const gm = { cats: [{ id: 'c0', name: '未分類' }, { id: 'c1', name: '学習', color: '#111111' }, { id: 'c2', name: '仕事', color: '#222222' }] };
  const gi = [{ id: 'a', u: 'https://g.example/a', c: 'c2' }, { id: 'b', u: 'https://g.example/b', c: 'c1' }];
  const gone = KN.knGoneAfter({ folders: ['学習', '仕事'] }, ['学習'], gi, gm);
  eq('前にあって今は無いフォルダと、そのときの項目を控える', gone, { 仕事: ['a'] });
  const gp = KN.buildSyncPayload(gi, gm, gone);
  eq('そのカテゴリと項目は渡さない', [gp.cats.map(c => c.name), gp.items.map(i => i.u)], [['学習'], ['https://g.example/b']]);
  const gp2 = KN.buildSyncPayload([...gi, { id: 'new', u: 'https://g.example/new', c: 'c2' }], gm, gone);
  eq('あとからそのカテゴリに入れた項目は渡す（フォルダもできる）', [gp2.cats.map(c => c.name), gp2.items.map(i => i.f)], [['学習', '仕事'], ['学習', '仕事']]);
  eq('また現れたら控えから外す', KN.knGoneAfter({ gone }, ['学習', '仕事'], gi, gm), {});
  eq('Recall のカテゴリから無くなったら控えから外す', KN.knGoneAfter({ gone }, ['学習'], gi, { cats: gm.cats.slice(0, 2) }), {});
  eq('フォルダが1つも読めないときは「消えた」とみなさない', KN.knGoneAfter({ folders: ['学習', '仕事'] }, [], gi, gm), {});

  await onPcC(async () => { await chrome.storage.local.clear(); await chrome.storage.sync.clear(); });
  fakeDrive.reset();
  await resetAll();
}

/* ---------- 1.9.0: 気になり帳との連携のすき間 ---------- */
console.log('\n--- 気になり帳へ送る: 段位を気になり帳の間隔にそろえる ---');
eq('既定の間隔ならそのまま', [0, 1, 2, 3, 4, 5, 6].map(b => KN.knBox(b, S.DEFAULT_STEPS)), [0, 1, 2, 3, 4, 5, 6]);
eq('間隔を変えていたら、いちばん近い日数の段にする', [0, 1, 2, 3].map(b => KN.knBox(b, [2, 5, 14, 45])), [0, 1, 3, 4]);
eq('長い間隔は最後の段まで', KN.knBox(0, [400]), 6);
const knItem2 = S.makeItem({ u: 'https://kn.example/steps', t: '段位', s: 1, b: 2 }, meta);
eq('送る復習の段位は気になり帳の段', KN.srsFor(knItem2, [2, 5, 14, 45]).b, 3);
eq('次回の予定はそのまま', KN.srsFor(knItem2, [2, 5, 14, 45]).d, knItem2.d);

console.log('\n--- 気になり帳へ送る: クリップの番号 ---');
const nonce1 = KN.newClipNonce();
ok('番号は16進32桁', /^[0-9a-f]{32}$/.test(nonce1) && nonce1 !== KN.newClipNonce());
const withK = KN.buildClipUrl('https://k.example/kininari.html', { title: 't', url: 'https://a.example/', note: '', nonce: nonce1 });
eq('番号を k で送る（気になり帳が二重登録を防ぐ）', JSON.parse(decodeURIComponent(withK.url.split('#knadd=')[1])).k, nonce1);
const badK = KN.buildClipUrl('https://k.example/kininari.html', { title: 't', url: 'https://a.example/', note: '', nonce: 'xyz<>' });
ok('形の違う番号は送らない', !('k' in JSON.parse(decodeURIComponent(badK.url.split('#knadd=')[1]))));
ok('送った番号は項目に残る（保存し直しても消えない）', S.makeItem(KN.markClipped(knItem2, false, nonce1), meta).knk === nonce1);
ok('番号の無い項目には付けない', !('knk' in S.makeItem(knItem2, meta)));

console.log('\n--- 気になり帳の返事を読む ---');
eq('古い版（保存の印だけ）', KN.readClipReply([true]), { done: true, status: 'saved' });
eq('保存した', KN.readClipReply([{ saved: true, status: 'saved' }]), { done: true, status: 'saved' });
eq('もう入っていた', KN.readClipReply([{ saved: true, status: 'dup' }]), { done: true, status: 'dup' });
eq('容量不足', KN.readClipReply([{ saved: false, status: 'quota' }]), { done: true, status: 'quota' });
eq('形式エラー', KN.readClipReply([{ saved: false, status: 'parse' }]), { done: true, status: 'parse' });
eq('まだ返事が無い', KN.readClipReply([{ saved: false, status: '' }, null]), { done: false });
eq('結合アプリ（iframe の中の気になり帳）', KN.readClipReply([{ saved: false, status: '' }, { saved: true, status: 'saved' }]), { done: true, status: 'saved' });

console.log('\n--- 気になり帳へ送る: 送り直しと返事 ---');
await resetAll({ ...structuredClone(knMeta), s: { ...knMeta.s, knOn: true, knUrl: 'https://example.com/kininari.html' } });
fakeBrowser.reset();
const sentKs = [];
fakeBrowser.onCreate = (url) => { try { sentKs.push(JSON.parse(decodeURIComponent(url.split('#knadd=')[1])).k); } catch { sentKs.push(null); } };
const rItem = S.makeItem({ u: 'https://retry.example/a', t: '送り直し' }, knMeta);
await S.putItems([rItem]);
await KN.enqueueClip(rItem.id);
fakeBrowser.reply = { saved: false, status: '' };     // 返事が来ない（保存できたか分からない）
fakeBrowser.hasPermission = true;
let flushR = await KN.flushClips({ force: true });
eq('返事が来なければ未送信のまま', flushR.left, 1);
fakeBrowser.reply = { saved: true, status: 'dup' };   // 実は1回目が届いていた
flushR = await KN.flushClips({ force: true });
eq('送り直しても番号は同じ', [sentKs.length, new Set(sentKs).size, /^[0-9a-f]{32}$/.test(sentKs[0])], [2, 1, true]);
const rAfter = (await S.getAll()).items.find(i => i.id === rItem.id);
ok('「もう入っていた」なら送信済み（確認済み）にする', rAfter.kn > 0 && rAfter.knc === 1);
eq('送った番号を項目に残す', rAfter.knk, sentKs[0]);
eq('結果に返事の種類が入る', flushR.results[rItem.id], 'dup');

const quotaItem = S.makeItem({ u: 'https://retry.example/quota', t: '容量不足' }, knMeta);
await S.putItems([quotaItem]);
await KN.enqueueClip(quotaItem.id);
fakeBrowser.reply = { saved: false, status: 'quota' };
await KN.flushClips({ force: true });
let qe = (await KN.queueSummary()).entries.find(e => e.id === quotaItem.id);
ok('容量不足は理由を残し、自動では送り直さない', qe && qe.status === 'quota' && qe.tries >= KN.MAX_TRIES && /容量/.test(qe.err));
eq('画面には理由を出す', KN.clipStateOf(quotaItem, qe).text, '送れていません（気になり帳の保存容量がいっぱい）');
const attemptsQ = fakeBrowser.attempts;
await KN.flushClips({ retry: true });
eq('5分ごとの再送でも開かない', fakeBrowser.attempts, attemptsQ);
await KN.resetQueueTries();
fakeBrowser.reply = { saved: true, status: 'saved' };
await KN.flushClips({ force: true });
ok('「今すぐ送る」なら送り直せる', (await S.getAll()).items.find(i => i.id === quotaItem.id).kn > 0);
fakeBrowser.reply = { saved: false, status: 'parse' };
const pItem = S.makeItem({ u: 'https://retry.example/parse', t: '形式' }, knMeta);
await S.putItems([pItem]);
await KN.enqueueClip(pItem.id);
await KN.flushClips({ force: true });
eq('形式エラーも理由を出す', KN.clipStateOf(pItem, (await KN.queueSummary()).entries.find(e => e.id === pItem.id)).text, '送れていません（気になり帳が受け取れない形式）');
const reuseK = KN.newClipNonce();
await KN.removeFromQueue(pItem.id);
await KN.enqueueClip(pItem.id, { nonce: reuseK });
eq('前の番号を使って並べ直せる（未確認の送り直し・元に戻す）', (await KN.queueSummary()).entries.find(e => e.id === pItem.id).k, reuseK);
await KN.removeFromQueue(pItem.id);
fakeBrowser.reset();
await resetAll();

/* ---------- 1.9.0: 気になり帳のフォルダを取り込む ---------- */
console.log('\n--- 気になり帳のフォルダを取り込む ---');
const knData = { memos: [], notebooks: [
  { id: 'n1', name: '未分類', color: '#C0463C' }, { id: 'n2', name: 'オレンジカード', color: '#3E6CA3' },
  { id: 'n3', name: 'ゲーム攻略', color: 'red' }, { id: 'n4', name: '攻略メモ', parentId: 'n3', color: '#57845A' },
  { id: 'n5', name: ' 学習 ', color: '#C98A1B' }, { id: 'n6', name: 'オレンジカード', parentId: 'n3' }, { id: 'n7', name: '' },
  { id: 'n8', name: 'とても長い名前のフォルダでカテゴリ名の上限を超えている' }
] };
const kf = KN.foldersFromKininariData(JSON.stringify(knData));
eq('フォルダの名前を読む（入れ子も平らに・同じ名前は1つ・空は除く）', kf.map(f => f.name), ['未分類', 'オレンジカード', 'ゲーム攻略', '攻略メモ', '学習', 'とても長い名前のフォルダでカテゴリ名の上限を超えている']);
eq('色は16進のものだけ使う', kf.map(f => f.color).slice(0, 3), ['#C0463C', '#3E6CA3', '']);
eq('気になり帳のデータでなければ null', [KN.foldersFromKininariData('x{'), KN.foldersFromKininariData({ memos: [] }), KN.foldersFromKininariData(null)], [null, null, null]);
let fid = 0;
const kmerged = KN.mergeFolderCats(meta.cats, kf, () => 'cK' + (++fid));
eq('Recall に無いフォルダだけ足す', kmerged.added, ['オレンジカード', 'ゲーム攻略', '攻略メモ']);
eq('同じ名前のものはそのまま（未分類・学習）', kmerged.same, 2);
eq('長すぎる名前は取り込まない（切り詰めると気になり帳に別のフォルダができる）', kmerged.tooLong.length, 1);
eq('もとのカテゴリは消さない・並びも変えない', kmerged.cats.slice(0, meta.cats.length), meta.cats);
eq('足したカテゴリは気になり帳の色', kmerged.cats.find(c => c.name === 'オレンジカード').color, '#3E6CA3');
ok('色の無いものは Recall の色', /^#[0-9a-f]{6}$/i.test(kmerged.cats.find(c => c.name === 'ゲーム攻略').color));
eq('大文字小文字の違いは同じ名前とみなす（気になり帳の照合と同じ）', KN.mergeFolderCats([{ id: 'x', name: 'Game' }], [{ name: 'game', color: '' }], () => 'y').added, []);
eq('2回押しても増えない', KN.mergeFolderCats(kmerged.cats, kf, () => 'z').added, []);

fakeBrowser.reset();
eq('URL が無ければ読まない', (await KN.readKininariFolders('')).reason, 'nourl');
fakeBrowser.hasPermission = false;
eq('許可が無ければ「保存の確認を許可する」を求める', (await KN.readKininariFolders('https://kn.example/app/')).reason, 'perm');
fakeBrowser.hasPermission = true;
scriptingResult = JSON.stringify(knData);
fakeBrowser.queryTabs = [{ id: 501, status: 'complete', url: 'https://kn.example/app/' }];
let rf = await KN.readKininariFolders('https://kn.example/app/#knadd=x');
ok('同じサイトのタブが開いていれば、それから読む（新しいタブは開かない）', rf.ok && rf.folders.length === kf.length && fakeBrowser.attempts === 0);
fakeBrowser.queryTabs = [];
fakeBrowser.tabStatus = 'complete';
rf = await KN.readKininariFolders('https://kn.example/app/');
ok('開いていなければ裏で開いて読む', rf.ok && fakeBrowser.attempts === 1 && fakeBrowser.created[0] === 'https://kn.example/app/');
ok('読み終えたら閉じる', fakeBrowser.removed.length === 1 && fakeBrowser.tabs.size === 0);
scriptingResult = null;
rf = await KN.readKininariFolders('https://kn.example/app/');
eq('気になり帳のデータが無いとき', rf.reason, 'nodata');
ok('そのときもタブは閉じる', fakeBrowser.tabs.size === 0);
scriptingResult = {};
fakeBrowser.reset();

/* ---------- 1.11.0: 気になり帳と合わせる ---------- */
console.log('\n--- 1.11.0: 気になり帳へ送るフォルダ（未分類＝フォルダなし） ---');
eq('Recall から来た印を付けて送る', decoded.src, 'recall');
const c0Clip = (it) => JSON.parse(decodeURIComponent(KN.buildClipUrl(knMeta.s.knUrl, KN.clipFieldsFor(it, knMeta, null)).url.split('#knadd=')[1]));
eq('未分類（c0）は f を空で送る（気になり帳の「フォルダなし」）', c0Clip(S.makeItem({ u: 'https://a.example/c0', t: 'c0', c: 'c0' }, knMeta)).f, '');
eq('消えたカテゴリも f を空で送る', c0Clip({ ...S.makeItem({ u: 'https://a.example/gone', t: 'gone' }, knMeta), c: 'cGone' }).f, '');
eq('未分類でも src は付く', c0Clip(S.makeItem({ u: 'https://a.example/c0', t: 'c0', c: 'c0' }, knMeta)).src, 'recall');
eq('未分類の名前を変えていても「フォルダなし」', KN.knFolderName({ id: 'c0', name: 'あとで見る' }), '');
eq('名前が「未分類」のカテゴリも「フォルダなし」（気になり帳もそう読む）', KN.knFolderName({ id: 'c7', name: ' 未分類 ' }), '');
eq('フォルダ名は前後の空白を除く', KN.knFolderName({ id: 'c7', name: ' 学習 ' }), '学習');
eq('カテゴリが無ければ「フォルダなし」', KN.knFolderName(undefined), '');

console.log('\n--- 1.11.0: 気になり帳と合わせる（渡す中身） ---');
const syncMeta = { ...structuredClone(S.DEFAULT_META), cats: [
  { id: 'c0', name: '未分類', color: '#94a3b8' }, { id: 'c1', name: ' 学習 ', color: '#10b981' },
  { id: 'c2', name: 'Game', color: 'red' }, { id: 'c3', name: 'game', color: '#111111' }, { id: 'c4', name: '未分類', color: '#000000' },
  { id: 'c5', name: '', color: '#222222' }
] };
const sItems = [
  { id: 'a', u: 'https://a.example/1', c: 'c1' },
  { id: 'b', u: 'https://a.example/1/#frag', c: 'c2' },       // 同じページ（気になり帳は # と末尾の / を区別しない）
  { id: 'c', u: 'https://b.example/2/', c: 'c0' },
  { id: 'd', u: 'https://b.example/3', c: 'cGone' },
  { id: 'e', u: 'ftp://x.example/', c: 'c1' },
  { id: 'f', u: 'javascript:alert(1)', c: 'c1' },
  { id: 'g', u: 'HTTP://C.example/Path?q=1', c: 'c3' },
  null, { id: 'h' }
];
const sp = KN.buildSyncPayload(sItems, syncMeta);
eq('版は 1', sp.v, 1);
eq('カテゴリは未分類・空の名前を除き、名前を整える（大文字小文字だけの違いは1つ）', sp.cats.map(c => c.name), ['学習', 'Game']);
eq('色は #rrggbb のものだけ', sp.cats.map(c => c.color), ['#10b981', '']);
eq('http(s) の項目だけ・同じページは先の1件', sp.items.map(i => i.u), ['https://a.example/1', 'https://b.example/2/', 'https://b.example/3', 'HTTP://C.example/Path?q=1']);
eq('f はフォルダ名（未分類・消えたカテゴリは ""）', sp.items.map(i => i.f), ['学習', '', '', 'game']);
eq('中身が空でも形はそろう', KN.buildSyncPayload([], { cats: [] }), { v: 1, cats: [], items: [] });
eq('meta が壊れていても落ちない', KN.buildSyncPayload(null, null), { v: 1, cats: [], items: [] });
eq('重複の見分け方は気になり帳と同じ（# と末尾の / を除く）', [KN.knUrlKey('https://a.example/x/#y'), KN.knUrlKey(' https://a.example/x '), KN.knUrlKey('')], ['https://a.example/x', 'https://a.example/x', '']);

const sig1 = KN.payloadSig(sp, 'https://kn.example/*');
eq('同じ中身なら指紋も同じ', KN.payloadSig(structuredClone(sp), 'https://kn.example/*'), sig1);
ok('カテゴリが変われば指紋も変わる', KN.payloadSig({ ...sp, items: sp.items.map((x, i) => (i ? x : { ...x, f: 'Game' })) }, 'https://kn.example/*') !== sig1);
ok('保存先が変われば指紋も変わる', KN.payloadSig(sp, 'https://kn2.example/*') !== sig1);

console.log('\n--- 1.11.0: 気になり帳の返事を取り込む ---');
const kres = { ok: true, v: 1, moved: 2, created: ['学習'], removed: ['未分類'], folders: [
  { name: ' 株主優待 ', color: '#3E6CA3', parent: null }, { name: '未分類', color: '#C0463C', parent: null }, { name: '' },
  { name: '株主優待', color: '#000000' }, null, 5, { name: 3 }, { name: '攻略メモ', color: 'blue', parent: 'ゲーム' },
  { name: '学習', color: '#C98A1B', parent: null }, { name: 'GAME', color: '#57845A', parent: null },
  { name: 'とても長い名前のフォルダでカテゴリ名の上限を超えている', color: '', parent: null }
] };
const kfs = KN.foldersFromSyncResult(kres);
eq('フォルダを読む（未分類・空・同じ名前・壊れたものは除く。入れ子も平らに）', kfs.map(f => f.name), ['株主優待', '攻略メモ', '学習', 'GAME', 'とても長い名前のフォルダでカテゴリ名の上限を超えている']);
eq('色は #rrggbb のものだけ', kfs.map(f => f.color).slice(0, 2), ['#3E6CA3', '']);
eq('folders が無い返事は空', [KN.foldersFromSyncResult({ ok: true }), KN.foldersFromSyncResult(null), KN.foldersFromSyncResult({ folders: 'x' })], [[], [], []]);
let sfid = 0;
const smerged = KN.mergeFolderCats(syncMeta.cats, kfs, () => 'cS' + (++sfid));
eq('Recall に無いフォルダだけカテゴリに足す（大文字小文字の違いは同じ名前）', smerged.added, ['株主優待', '攻略メモ']);
eq('長すぎる名前は足さない', smerged.tooLong.length, 1);
eq('もとのカテゴリはそのまま', smerged.cats.slice(0, syncMeta.cats.length), syncMeta.cats);
eq('足したカテゴリは気になり帳の色', smerged.cats.find(c => c.name === '株主優待').color, '#3E6CA3');

eq('どのフレームにも受け口が無ければ null', KN.pickApplyResult([{ frameId: 0, result: { found: false } }, { frameId: 2, result: null }, null]), null);
eq('結合アプリ（iframe の中）の返事を選ぶ', KN.pickApplyResult([{ frameId: 0, result: { found: false } }, { frameId: 4, result: { found: true, result: { ok: true, moved: 1 } } }]), { ok: true, moved: 1 });
eq('失敗の返事もそのまま伝える', KN.pickApplyResult([{ result: { found: true, result: { ok: false, error: 'x' } } }]), { ok: false, error: 'x' });
eq('返事が空なら失敗', KN.pickApplyResult([{ result: { found: true, result: null } }]).ok, false);
eq('executeScript が失敗したら null', KN.pickApplyResult(null), null);

console.log('\n--- 1.11.0: いつ合わせるか ---');
const ri = { id: 'a', u: 'https://a.example/', c: 'c1', b: 0, s: 0, n: '' };
ok('カテゴリが変わったら合わせる', KN.knSyncRelevant({ 'L:a': { oldValue: ri, newValue: { ...ri, c: 'c2' } } }, 'local'));
ok('URL が変わったら合わせる', KN.knSyncRelevant({ 'L:a': { oldValue: ri, newValue: { ...ri, u: 'https://a.example/2' } } }, 'local'));
ok('復習の結果・メモの編集だけなら合わせない', !KN.knSyncRelevant({ 'L:a': { oldValue: ri, newValue: { ...ri, b: 1, s: 1, n: 'メモ' } } }, 'local'));
ok('項目の追加・削除では合わせない（追加は送るときにフォルダ付きで届く）',
  !KN.knSyncRelevant({ 'L:a': { newValue: ri } }, 'local') && !KN.knSyncRelevant({ 'L:a': { oldValue: ri } }, 'local'));
ok('付随情報・送信待ち・合わせた記録では合わせない', !KN.knSyncRelevant({
  'R:a': { oldValue: { th: '' }, newValue: { th: 'x' } }, rcClipQueue: { oldValue: [], newValue: [{ id: 'a' }] },
  [KN.KN_SYNC_KEY]: { oldValue: {}, newValue: { pendingAt: 1 } } }, 'local'));
ok('同期（i:）の項目は見ない（取り込まれると local の変更として来る）', !KN.knSyncRelevant({ 'i:a': { oldValue: ri, newValue: { ...ri, c: 'c2' } } }, 'sync'));
const rm = { cats: [{ id: 'c0', name: '未分類', color: '#000' }, { id: 'c1', name: '学習', color: '#111' }], s: { knOn: true, knUrl: 'https://kn.example/' } };
ok('カテゴリを足したら合わせる', KN.knSyncRelevant({ meta: { oldValue: rm, newValue: { ...rm, cats: [...rm.cats, { id: 'c9', name: '料理' }] } } }, 'sync'));
ok('カテゴリの名前を変えたら合わせる', KN.knSyncRelevant({ meta: { oldValue: rm, newValue: { ...rm, cats: [rm.cats[0], { ...rm.cats[1], name: '勉強' }] } } }, 'sync'));
ok('色だけなら合わせない（気になり帳のフォルダの色は作るときだけ）', !KN.knSyncRelevant({ meta: { oldValue: rm, newValue: { ...rm, cats: [rm.cats[0], { ...rm.cats[1], color: '#fff' }] } } }, 'sync'));
ok('設定を閉じただけ（中身が同じ）なら合わせない', !KN.knSyncRelevant({ meta: { oldValue: rm, newValue: structuredClone(rm) } }, 'sync'));
ok('送信をオンにした・保存先を変えたら合わせる', KN.knSyncRelevant({ meta: { oldValue: { ...rm, s: { knOn: false, knUrl: '' } }, newValue: rm } }, 'sync'));
ok('meta が初めて書かれたとき（前が無い）も落ちない', KN.knSyncRelevant({ meta: { newValue: rm } }, 'sync'));
ok('ほかの領域は見ない', !KN.knSyncRelevant({ meta: { oldValue: rm, newValue: { ...rm, cats: [] } } }, 'session') && !KN.knSyncRelevant(null, 'local'));

const T0 = 1_800_000_000_000;
ok('一度も合わせていなければ、開いたときに合わせる', KN.knSyncDueOnLoad({}, T0));
ok('まだ届いていない変更があれば合わせる', KN.knSyncDueOnLoad({ lastOk: T0 - 1000, pendingAt: T0 - 500 }, T0));
ok('30分以内に合わせていれば見送る', !KN.knSyncDueOnLoad({ lastOk: T0 - 29 * 60000, pendingAt: 0 }, T0));
ok('30分たっていれば合わせる（スマホで足したフォルダを取り込む）', KN.knSyncDueOnLoad({ lastOk: T0 - 30 * 60000 }, T0));

const korg = 'https://kn.example/*';
ok('同じサイトの読み終えたタブを使う（結合アプリ index.html でも）', KN.knTabUsable({ id: 1, url: 'https://kn.example/app/index.html', status: 'complete' }, korg));
ok('送信用の裏タブ（#knadd=）は使わない', !KN.knTabUsable({ id: 1, url: 'https://kn.example/app/kininari.html#knadd=%7B%7D', status: 'complete' }, korg));
ok('読み込み中のタブは使わない（読み終えたときに合わせる）', !KN.knTabUsable({ id: 1, url: 'https://kn.example/', status: 'loading' }, korg));
ok('読み終えた知らせを受けたタブなら状態は問わない', KN.knTabUsable({ id: 1, url: 'https://kn.example/', status: 'loading' }, korg, false));
ok('ほかのサイトのタブは使わない', !KN.knTabUsable({ id: 1, url: 'https://kn.example.evil.test/', status: 'complete' }, korg));
ok('眠らせたタブは使わない', !KN.knTabUsable({ id: 1, url: 'https://kn.example/', status: 'complete', discarded: true }, korg));

console.log('\n--- 1.11.0: 結果の知らせ方 ---');
ok('動かした数・作ったフォルダ・足したカテゴリを伝える', (() => {
  const t = KN.knSyncMessage({ ok: true, moved: 3, created: ['学習', '仕事'], added: ['株主優待'], removed: ['未分類'], tooLong: [] });
  return t.includes('メモ 3 件') && t.includes('フォルダを 2 件作りました（学習・仕事）') && t.includes('カテゴリに足しました（株主優待）') && t.includes('「未分類」');
})());
ok('何も変わらなければそう伝える', KN.knSyncMessage({ ok: true, moved: 0, created: [], added: [] }).includes('変わったところはありません'));
ok('許可が無ければ押すボタンを伝える', KN.knSyncMessage({ ok: false, reason: 'perm' }).includes('保存の確認を許可する'));
ok('気になり帳が古ければそう伝える', KN.knSyncMessage({ ok: false, reason: 'noapi' }).includes('新しい版'));
ok('気になり帳の失敗の理由も出す', KN.knSyncMessage({ ok: false, reason: 'failed', error: '保存できません' }).includes('保存できません'));
ok('古い気になり帳ではフォルダの取り込みだけしたと伝える', (() => {
  const t = KN.knSyncMessage({ ok: true, old: true, added: ['株主優待'], tooLong: ['x'.repeat(30)] });
  return t.includes('古い版') && t.includes('取り込みだけ') && t.includes('株主優待') && t.includes('20文字まで');
})());
ok('返事が無いとき', KN.knSyncMessage(null).includes('受け取れません'));

console.log('\n--- 1.11.0: 気になり帳と合わせる（動き） ---');
const KW = { ...KN.KN_SYNC_WAIT };
Object.assign(KN.KN_SYNC_WAIT, { api: 1500, probe: 300, poll: 50, load: 1000, apply: 1000 });
fakeBrowser.reset();
const ksMeta = { ...structuredClone(S.DEFAULT_META),
  cats: [{ id: 'c0', name: '未分類', color: '#94a3b8' }, { id: 'c1', name: '学習', color: '#10b981' }, { id: 'c4', name: '技術', color: '#0ea5e9' }],
  s: { ...S.DEFAULT_META.s, knOn: true, knUrl: 'https://kn.example/app/kininari.html', knCat: '調べる' } };
await resetAll(ksMeta);
const ksA = S.makeItem({ u: 'https://sync.example/a', t: 'A', c: 'c1' }, ksMeta);
const ksB = S.makeItem({ u: 'https://sync.example/b', t: 'B', c: 'c0' }, ksMeta);
await S.putItems([ksA, ksB]);
const ksState = () => KN.getKnSyncState();
const knTab = { id: 700, url: 'https://kn.example/app/index.html', status: 'complete' };
const answer = (extra = {}) => (payload) => ({ ok: true, v: 1, moved: 1, created: [], removed: [],
  folders: [{ name: '学習', color: '#10b981', parent: null }, { name: '株主優待', color: '#3E6CA3', parent: null }, { name: '未分類', color: '#C0463C', parent: null }], ...extra });

fakeBrowser.hasPermission = false;
let ks = await KN.syncKininari({ trigger: 'change' });
eq('許可が無ければ合わせない（自動は黙って見送る）', [ks.ok, ks.reason, fakeBrowser.knProbes, fakeBrowser.attempts], [false, 'perm', 0, 0]);
fakeBrowser.hasPermission = true;
fakeBrowser.queryTabs = [];
await KN.markKnSyncPending();
ks = await KN.syncKininari({ trigger: 'change' });
eq('気になり帳が開いていなければ、自分では開かない', [ks.reason, fakeBrowser.attempts, fakeBrowser.knProbes], ['notab', 0, 0]);
ok('届いていない印は残る', (await ksState()).pendingAt > 0);

fakeBrowser.queryTabs = [knTab, { id: 701, url: 'https://kn.example/app/kininari.html#knadd=x', status: 'complete' }, { id: 702, url: 'https://other.example/', status: 'complete' }];
fakeBrowser.tabs.set(700, knTab.url); fakeBrowser.tabs.set(701, 'https://kn.example/app/kininari.html#knadd=x');
fakeBrowser.knApi = answer({ moved: 1, created: ['技術'] });
fakeBrowser.knFrame = 3;                                 // 結合アプリ（index.html）の iframe の中
ks = await KN.syncKininari({ trigger: 'change' });
ok('開いている気になり帳で合わせる', ks.ok && fakeBrowser.knCalls.length === 1 && fakeBrowser.knCalls[0].tabId === 700);
ok('送信用の裏タブ・ほかのサイトは使わない', fakeBrowser.knCalls.every(c => c.tabId === 700));
const sentPayload = fakeBrowser.knCalls[0].payload;
eq('渡す中身（カテゴリ）', sentPayload.cats, [{ name: '学習', color: '#10b981' }, { name: '技術', color: '#0ea5e9' }]);
eq('渡す中身（項目。未分類は ""）', sentPayload.items.map(i => [i.u, i.f]).sort(), [['https://sync.example/a', '学習'], ['https://sync.example/b', '']]);
eq('気になり帳の結果を返す', [ks.moved, ks.created, ks.opened], [1, ['技術'], false]);
eq('気になり帳にしか無いフォルダを Recall のカテゴリに足す（未分類は足さない）', ks.added, ['株主優待']);
const ksCats = (await S.getMeta()).cats.map(c => c.name);
ok('カテゴリとして保存される', ksCats.includes('株主優待') && ksCats.filter(n => n === '未分類').length === 1 && ksCats.length === 4);
let kst = await ksState();
ok('合わせた時刻を残し、届いていない印を消す', kst.lastOk > 0 && !kst.pendingAt && kst.last && kst.last.ok === true);

ks = await KN.syncKininari({ trigger: 'change' });
eq('中身が変わっていなければ気になり帳を呼ばない（足したカテゴリも合わせ済み）', [ks.skipped, fakeBrowser.knCalls.length], ['same', 1]);
ks = await KN.syncKininari({ trigger: 'load', tabId: 700 });
eq('30分以内に合わせていれば、開いても合わせ直さない', [ks.skipped, fakeBrowser.knCalls.length], ['recent', 1]);
await KN.markKnSyncPending();
ks = await KN.syncKininari({ trigger: 'load', tabId: 700 });
ok('届いていない変更があれば、開いたときに合わせる', ks.ok && fakeBrowser.knCalls.length === 2);
ok('合わせたら印は消える', !(await ksState()).pendingAt);

// 合わせている最中に入った変更は、まだ届いていない扱いのまま
fakeBrowser.knApi = async (p) => { await KN.markKnSyncPending(Date.now() + 5); return answer({ moved: 0 })(p); };
await KN.markKnSyncPending();
ks = await KN.syncKininari({ trigger: 'load', tabId: 700 });
ok('合わせている間に入った変更の印は残す', ks.ok && (await ksState()).pendingAt > 0);
fakeBrowser.knApi = answer({ moved: 0 });

// カテゴリを変えると、変えた中身で合わせる
const ksA2 = (await S.getAll()).items.find(i => i.id === ksA.id);
await S.putItems([{ ...ksA2, c: 'c4' }]);
ks = await KN.syncKininari({ trigger: 'change' });
ok('カテゴリを変えたら、その分類で合わせる', ks.ok && fakeBrowser.knCalls.at(-1).payload.items.find(i => i.u === 'https://sync.example/a').f === '技術');

// 送信用の裏タブは、気になり帳が # を消したあとでも使わない（送信が終わると閉じられるため）
const ksA3 = (await S.getAll()).items.find(i => i.id === ksA.id);
await S.putItems([{ ...ksA3, c: 'c1' }]);
sessionMem.rcClipPending = { 700: { url: knTab.url, origin: 'https://kn.example/*', startedAt: Date.now(), hardAt: Date.now() + 25000, reported: '' } };
const callsClip = fakeBrowser.knCalls.length;
ks = await KN.syncKininari({ trigger: 'change' });
eq('送信中の裏タブでは合わせない（気になり帳が # を消していても）', [ks.reason, fakeBrowser.knCalls.length], ['notab', callsClip]);
delete sessionMem.rcClipPending;
ks = await KN.syncKininari({ trigger: 'change' });
ok('送信が終われば、そのタブでも合わせる', ks.ok && fakeBrowser.knCalls.length === callsClip + 1);

// 読み込みが遅い気になり帳（受け口が出るまで少しかかる）
let late = 0;
fakeBrowser.knApi = null;
const lateTimer = setInterval(() => { if (++late === 4) fakeBrowser.knApi = answer({ moved: 0 }); }, 60);
await KN.markKnSyncPending();
ks = await KN.syncKininari({ trigger: 'load', tabId: 700 });
clearInterval(lateTimer);
ok('読み終えたばかりのページでは、受け口が出るまで待って呼び直す', ks.ok && fakeBrowser.knProbes > 2);

// 受け口の無い（古い）気になり帳
fakeBrowser.knApi = null;
const knCallsBefore = fakeBrowser.knCalls.length;
await KN.markKnSyncPending();
ks = await KN.syncKininari({ trigger: 'load', tabId: 700 });
eq('受け口の無い気になり帳では合わせない', [ks.ok, ks.reason, fakeBrowser.knCalls.length], [false, 'noapi', knCallsBefore]);
ok('そのときも自分ではタブを開かない', fakeBrowser.attempts === 0);
ok('届いていない印は残る（新しい版を開いたときに合わせる）', (await ksState()).pendingAt > 0);
ok('タブは開いているので、見直しの予約を置く（結合アプリで気になり帳のタブを選ぶのを待つ）', fakeBrowser.alarms.has(KN.KN_SYNC_ALARM));
// 見直しは、本当に届いていない変更があるときに気になり帳を見に行く
const ksB2 = (await S.getAll()).items.find(i => i.id === ksB.id);
await S.putItems([{ ...ksB2, c: ksB2.c === 'c4' ? 'c1' : 'c4' }]);
const probesBefore = fakeBrowser.knProbes;
ks = await KN.syncKininari({ trigger: 'retry' });
eq('見直しでは1回だけ見る（30秒ごとにまた来る）', [ks.reason, fakeBrowser.knProbes - probesBefore], ['noapi', 1]);
fakeBrowser.knApi = answer({ moved: 0 });
ks = await KN.syncKininari({ trigger: 'retry' });
ok('気になり帳が出ていれば見直しで合わせる', ks.ok && !(await ksState()).pendingAt);
ok('合わせたら見直しの予約を外す', !fakeBrowser.alarms.has(KN.KN_SYNC_ALARM));
ks = await KN.syncKininari({ trigger: 'retry' });
eq('届いていない変更が無ければ見直しでは何もしない', ks.skipped, 'nothing');
eq('見直しの予約を置くのは「タブはあるのに気になり帳が出ていない」ときだけ',
  [KN.knRetryAfter({ ok: false, reason: 'noapi' }, 1), KN.knRetryAfter({ ok: false, reason: 'noapi' }, 0), KN.knRetryAfter({ ok: false, reason: 'notab' }, 1),
   KN.knRetryAfter({ ok: true }, 1), KN.knRetryAfter({ ok: false, reason: 'failed' }, 1), KN.knRetryAfter({ ok: false, reason: 'busy' }, 1)],
  [true, false, false, false, false, null]);
fakeBrowser.knApi = null;
await KN.markKnSyncPending();

// 気になり帳が失敗を返した
fakeBrowser.knApi = () => ({ ok: false, error: '保存できませんでした' });
ks = await KN.syncKininari({ trigger: 'load', tabId: 700 });
eq('気になり帳の失敗の理由を返す', [ks.ok, ks.reason, ks.error], [false, 'failed', '保存できませんでした']);
ok('失敗したら印は残る', (await ksState()).pendingAt > 0);

// ほかのサイトのタブを読み終えたとき
fakeBrowser.tabs.set(702, 'https://other.example/');
fakeBrowser.knApi = answer({ moved: 0 });
const knCallsOther = fakeBrowser.knCalls.length;
ks = await KN.syncKininari({ trigger: 'load', tabId: 702 });
eq('ほかのサイトのタブでは合わせない', [ks.reason, fakeBrowser.knCalls.length], ['notab', knCallsOther]);

// 送信をオフにしているときは自動では合わせない
await S.setMeta({ s: { knOn: false } });
ks = await KN.syncKininari({ trigger: 'change' });
eq('「気になり帳へ送る」がオフなら自動では合わせない', ks.reason, 'off');

// 手動: 開いていなければ裏のタブで開いて合わせ、閉じる（オフでも URL があれば動く）
fakeBrowser.queryTabs = [];
fakeBrowser.tabStatus = 'complete';
fakeBrowser.knFrame = 0;
const nCalls = fakeBrowser.knCalls.length;
ks = await KN.syncKininari({ manual: true, knUrl: 'https://kn.example/app/kininari.html#knadd=old' });
ok('手動なら裏のタブで開いて合わせる', ks.ok && ks.opened === true && fakeBrowser.attempts === 1 && fakeBrowser.knCalls.length === nCalls + 1);
eq('開くのは保存先そのもの（# 以降は付けない）', fakeBrowser.created[0], 'https://kn.example/app/kininari.html');
ok('終わったら閉じる', fakeBrowser.removed.length === 1 && !fakeBrowser.tabs.has(fakeBrowser.removed[0]));
ok('手動で合わせても届いていない印は消える', !(await ksState()).pendingAt);

// 手動・古い気になり帳: フォルダを読んでカテゴリに足すだけ（1.10 の「フォルダを取り込む」と同じ）
fakeBrowser.knApi = null;
scriptingResult = JSON.stringify({ memos: [], notebooks: [{ id: 'n1', name: '未分類' }, { id: 'n2', name: 'オレンジカード', color: '#3E6CA3' }] });
ks = await KN.syncKininari({ manual: true, knUrl: 'https://kn.example/app/kininari.html' });
ok('古い気になり帳でもフォルダは取り込む', ks.ok && ks.old === true && ks.added.length === 1 && ks.added[0] === 'オレンジカード');
ok('そのときもタブは閉じる', fakeBrowser.removed.length === 2 && fakeBrowser.removed.every(id => !fakeBrowser.tabs.has(id)));
scriptingResult = null;
ks = await KN.syncKininari({ manual: true, knUrl: 'https://kn.example/app/kininari.html' });
eq('気になり帳のデータも無ければそう伝える', ks.reason, 'nodata');
scriptingResult = {};
fakeBrowser.hasPermission = false;
ks = await KN.syncKininari({ manual: true, knUrl: 'https://kn.example/app/kininari.html' });
ok('手動でも許可が無ければ開かない', ks.reason === 'perm' && fakeBrowser.attempts === 3);
fakeBrowser.hasPermission = true;
ks = await KN.syncKininari({ manual: true, knUrl: 'data:text/html,x' });
eq('URL が http(s) でなければ合わせない', ks.reason, 'nourl');
fakeBrowser.createFails = true;
ks = await KN.syncKininari({ manual: true, knUrl: 'https://kn.example/app/kininari.html' });
eq('開けなければそう伝える', ks.reason, 'open');
fakeBrowser.createFails = false;

// 同時に頼まれたら1回ずつ（同じメモを2回動かさない）
await S.setMeta({ s: { knOn: true } });
fakeBrowser.queryTabs = [knTab];
let inFlight = 0, maxInFlight = 0;
fakeBrowser.knApi = async (p) => { inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); await new Promise(r => setTimeout(r, 80)); inFlight--; return answer({ moved: 0 })(p); };
const ksItems = (await S.getAll()).items;
await S.putItems([{ ...ksItems.find(i => i.id === ksB.id), c: 'c1' }]);
const before3 = fakeBrowser.knCalls.length;
const [ksR1, ksR2, ksR3] = await Promise.all([
  KN.syncKininari({ trigger: 'change' }), KN.syncKininari({ trigger: 'change' }), KN.syncKininari({ manual: true })
]);
await new Promise(r => setTimeout(r, 400));
ok('同時に動くのは1回だけ', maxInFlight === 1);
ok('自動の重なりはまとめ、手動は待ってから動く', ksR1.ok && ksR2.reason === 'busy' && ksR3.ok && fakeBrowser.knCalls.length - before3 >= 2);

Object.assign(KN.KN_SYNC_WAIT, KW);
fakeBrowser.reset();
await resetAll();

console.log(`\n${pass} 件成功 / ${fail} 件失敗`);
process.exit(fail ? 1 : 0);
