/* ============================================================
   Recall — データ層（chrome.storage.sync）
   1件 = 1キー（"i:<id>"）で保存し、meta キーに設定とカテゴリを持つ。
   sync の上限: 全体 102,400 バイト / 1キー 8,192 バイト / 512 キー
   ============================================================ */

export const ITEM_PREFIX = 'i:';          // sync: 同期する項目
export const LOCAL_PREFIX = 'L:';         // local: 全項目の本体
export const RICH_PREFIX = 'R:';          // local: サムネイルなどの付随情報（同期しない）
export const META_KEY = 'meta';
export const DEL_KEY = 'del';             // sync: 削除の記録（他の端末へ削除を伝える。旧バージョン向けの写し）
export const TOMB_PREFIX = 'del';         // sync: 削除の記録の本体（del1, del2 … に分けて持つ）
export const TOMB_SHARDS = 10;            // 分ける数の上限（1キー 8KB × 10 ≒ 3000 件）
export const TOMB_SHARD_BYTES = 8000;     // 1キーあたりの目安（上限 8192 バイトに余白を残す）
export const WIPE_KEY = 'wipe';           // sync: 「すべて削除」した時刻（他の端末にも伝える）
export const LOCAL_TOMBS_KEY = 'rcTombs'; // local: この端末で消した・消えたと知った記録 {id: 時刻}（Google ドライブ同期で伝える）
export const SYNC_BUDGET_BYTES = 80000;   // 同期に使う上限（100KB のうち meta などの余白を残す）
export const SYNC_HEADROOM = 8192;        // 削除の記録が増えても meta を書けるように空けておく分
export const DEL_KEEP_DAYS = 60;
export const DEL_MAX = 120;               // 旧形式（del）に写す件数（旧バージョンはこれ以上を持たない）
export const SYNC_QUOTA_BYTES = 102400;
export const SYNC_MAX_ITEMS = 512;
export const RESERVED_KEYS = 2; // meta + 予備

export const STATUS = { NEW: 0, LEARNING: 1, DONE: 2, ARCHIVED: 3 };
export const STATUS_LABEL = { 0: '未読', 1: '学習中', 2: '完了', 3: 'アーカイブ' };

/** 既定の忘却曲線ステップ（日数） */
export const DEFAULT_STEPS = [1, 3, 7, 14, 30, 60, 120];

/** 固定間隔プリセット（0 = 自動 / 忘却曲線） */
export const PRESET_INTERVALS = [
  { v: 0, label: '自動（忘却曲線）' },
  { v: 1, label: '毎日' },
  { v: 3, label: '3日ごと' },
  { v: 7, label: '毎週' },
  { v: 14, label: '2週ごと' },
  { v: 30, label: '毎月' },
  { v: 90, label: '3ヶ月ごと' }
];

export const CAT_COLORS = [
  '#6366f1', '#8b5cf6', '#ec4899', '#ef4444', '#f59e0b',
  '#10b981', '#14b8a6', '#0ea5e9', '#64748b', '#a16207'
];

export const DEFAULT_META = {
  v: 1,
  cats: [
    { id: 'c0', name: '未分類', color: '#94a3b8' },
    { id: 'c1', name: 'あとで読む', color: '#6366f1' },
    { id: 'c2', name: '学習', color: '#10b981' },
    { id: 'c3', name: '仕事', color: '#f59e0b' },
    { id: 'c4', name: '技術', color: '#0ea5e9' },
    { id: 'c5', name: '趣味', color: '#ec4899' }
  ],
  dom: {},               // ドメイン -> 最後に使ったカテゴリ id
  domSeq: [],            // dom のドメインを、使った順に並べたもの（末尾がいちばん新しい）
  knSkip: [],            // Recall で消した・名前を変えたカテゴリの名前（気になり帳から足し直さない）
  s: {
    steps: DEFAULT_STEPS,
    notify: true,
    hour: 9,             // 復習通知を出す時刻（0-23）
    badge: true,
    defaultCat: 'c0',
    defaultInterval: 0,
    firstDelay: 1,       // 保存してから最初の復習までの日数
    againMode: 'reset',  // 'reset' = 最初に戻す / 'back' = 1段階戻す
    sync: true,          // 直近の項目を Chrome アカウントで同期する
    syncMax: 300,        // 同期する件数の上限
    thumbs: true,        // サムネイルを表示する
    embed: true,         // YouTube をその場で再生できるようにする
    knOn: false,         // 保存したページを気になり帳にも送る
    knUrl: '',           // 気になり帳（kininari.html）の URL
    knCat: '調べる',     // 気になり帳側のカテゴリ
    driveOn: false       // Google ドライブで同期する（つないだ PC 同士で全件を共有する）
  },
  lastNotified: 0   // 後方互換のため残しているが、実際は chrome.storage.local を使う
};

/* ---------- 小道具 ---------- */

export const LIMITS = { title: 200, url: 1000, note: 1200, tag: 24, tags: 12 };

export function newId() {
  const rnd = (globalThis.crypto && crypto.getRandomValues)
    ? [...crypto.getRandomValues(new Uint8Array(5))].map(b => b.toString(36)).join('').slice(0, 7)
    : Math.random().toString(36).slice(2, 9);
  return Date.now().toString(36).slice(-6) + rnd;
}

export function clip(str, n) {
  const s = String(str == null ? '' : str).trim();
  return s.length > n ? s.slice(0, n) : s;
}

export function byteSize(value) {
  return new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)).length;
}

/**
 * CSV の1マス。= + - @ やタブ・改行で始まる値には ' を前に付ける。
 * ページのタイトルは誰でも決められるので、そのまま書き出すと
 * 表計算ソフトで開いたときに数式として実行されてしまう。
 */
export function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

const TRACKING_PARAMS = /^(utm_|fbclid|gclid|mc_cid|mc_eid|igshid|yclid|_ga|ref_src|spm)/i;

const YT_HOSTS = /^(www\.|m\.|music\.)?(youtube\.com|youtube-nocookie\.com)$/i;

/** YouTube の動画 ID を取り出す（watch / youtu.be / shorts / embed / live に対応） */
export function youtubeId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host === 'youtu.be' || host === 'www.youtu.be') {
      const id = u.pathname.slice(1).split('/')[0];
      return /^[\w-]{11}$/.test(id) ? id : '';
    }
    if (!YT_HOSTS.test(host)) return '';
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([\w-]{11})/);
    return m ? m[2] : '';
  } catch { return ''; }
}

/** 保存されている項目のサムネイル URL。YouTube は ID から導けるので保存しない */
export function thumbOf(item, rich) {
  const vid = youtubeId(item.u);
  if (vid) return `https://i.ytimg.com/vi/${vid}/mqdefault.jpg`;
  return (rich && rich.th) || '';
}

/** ISO8601 の再生時間（PT4M13S）を 4:13 の形にする */
export function fmtDuration(iso) {
  if (!iso) return '';
  const m = String(iso).match(/^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return /^[0-9:]+$/.test(iso) ? iso : '';
  const [, d, h, mi, sec] = m.map(v => Number(v || 0));
  const total = d * 86400 + h * 3600 + mi * 60 + sec;
  if (!total) return '';
  const hh = Math.floor(total / 3600), mm = Math.floor((total % 3600) / 60), ss = total % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
            : `${mm}:${String(ss).padStart(2, '0')}`;
}

/** 拡張機能から保存してよい URL か（popup / background / library で共通） */
export function isSavableUrl(url) {
  return !!url && /^https?:\/\//i.test(url);
}

/** 重複判定に使う正規化URL */
export function normalizeUrl(url) {
  const vid = youtubeId(url);
  if (vid) return 'https://www.youtube.com/watch?v=' + vid;   // 同じ動画はまとめる
  try {
    const u = new URL(url);
    // #!/... や #/... はハッシュルーティングのページ識別子なので残す
    u.hash = /^#!?\//.test(u.hash) ? u.hash : '';
    const keep = [];
    u.searchParams.forEach((v, k) => { if (!TRACKING_PARAMS.test(k)) keep.push([k, v]); });
    u.search = '';
    keep.sort((a, b) => a[0].localeCompare(b[0])).forEach(([k, v]) => u.searchParams.append(k, v));
    // パスとクエリは大文字小文字を区別するサービスがあるので小文字化しない
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    let s = u.toString();
    if (s.endsWith('/') && u.pathname !== '/') s = s.slice(0, -1);
    return s;
  } catch { return String(url || ''); }
}

export function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

export function faviconUrl(url, size = 32) {
  try {
    const u = new URL(chrome.runtime.getURL('/_favicon/'));
    u.searchParams.set('pageUrl', url);
    u.searchParams.set('size', String(size));
    return u.toString();
  } catch { return ''; }
}

/** 指定日数後の「通知時刻」ちょうどの時刻を返す */
export function dueAfterDays(days, hour = 9, from = Date.now()) {
  const n = Number(days);
  const safe = Number.isFinite(n) ? Math.max(0, Math.round(n)) : 1;   // 不正値でも必ず有効な日付にする
  const d = new Date(from);
  d.setDate(d.getDate() + safe);
  d.setHours(Number.isFinite(Number(hour)) ? Number(hour) : 9, 0, 0, 0);
  // 当日指定で既に時刻を過ぎている場合はそのまま（すぐ復習対象）
  return d.getTime();
}

export function startOfToday() {
  const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime();
}

export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const today = startOfToday();
  const diff = Math.round((new Date(ts).setHours(0, 0, 0, 0) - today) / 86400000);
  if (diff === 0) return '今日';
  if (diff === 1) return '明日';
  if (diff === -1) return '昨日';
  if (diff < 0) return `${-diff}日前`;
  if (diff <= 30) return `${diff}日後`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}

/* ---------- アイテム ---------- */

/**
 * item = {
 *   id, u:url, t:title, n:note, c:catId, g:[tags],
 *   s:status, f:fav(0/1), b:box, d:due(ms), cr:created(ms), rv:reviews, iv:固定間隔(日|0)
 * }
 */
export function makeItem(raw, meta) {
  // 他形式（url / title / note / tags）からの読み込みも受け付ける
  const partial = {
    ...raw,
    u: raw.u ?? raw.url ?? raw.href ?? '',
    t: raw.t ?? raw.title ?? raw.name ?? '',
    n: raw.n ?? raw.note ?? raw.memo ?? raw.description ?? '',
    g: raw.g ?? raw.tags ?? raw.labels ?? []
  };
  const set = (meta || DEFAULT_META).s;
  const now = Date.now();
  const iv = Math.max(0, Number(partial.iv) || 0);
  const firstDays = iv > 0 ? iv : (set.firstDelay ?? 1);
  const steps = (set.steps && set.steps.length) ? set.steps : DEFAULT_STEPS;
  const status = [0, 1, 2, 3].includes(Number(partial.s)) ? Number(partial.s) : STATUS.NEW;
  let due = Number(partial.d);
  if (!Number.isFinite(due) || due < 0) due = dueAfterDays(firstDays, set.hour, now);
  // 完了・アーカイブは期限を持たない（isDue の前提と揃える）
  if (status === STATUS.DONE || status === STATUS.ARCHIVED) due = 0;
  return {
    id: partial.id || newId(),
    u: clip(partial.u, LIMITS.url),
    t: clip(partial.t || partial.u, LIMITS.title),
    n: clip(partial.n || '', LIMITS.note),
    c: partial.c || set.defaultCat || 'c0',
    g: normalizeTags(partial.g),
    s: status,
    f: partial.f ? 1 : 0,
    b: clampBox(partial.b, steps),
    d: due,
    cr: Number.isFinite(Number(partial.cr)) ? Number(partial.cr) : now,
    rv: Math.max(0, Number(partial.rv) || 0),
    iv,
    kn: Math.max(0, Number(partial.kn) || 0),  // 気になり帳へ送った時刻（0 = 未送信）
    knc: partial.knc ? 1 : 0,                  // 1 = 保存されたことを確認できた / 0 = 未確認
    // 気になり帳へ送ったときの番号（送り直すときに使い回し、気になり帳に二重登録させない）。無ければ持たない
    ...(/^[0-9a-f]{8,64}$/.test(String(partial.knk || '')) ? { knk: partial.knk } : {})
  };
}

/** box が steps の範囲を超えないようにする（設定でステップを短くした後も安全に動く） */
export function clampBox(b, steps) {
  const n = Number(b) || 0;
  return Math.min(Math.max(0, Math.round(n)), Math.max(0, steps.length - 1));
}

export function normalizeTags(tags) {
  if (!tags) return [];
  const arr = Array.isArray(tags) ? tags : String(tags).split(/[,、\s]+/);
  const out = [];
  for (const raw of arr) {
    const t = clip(String(raw).replace(/^#/, ''), LIMITS.tag);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= LIMITS.tags) break;
  }
  return out;
}

/* ---------- 忘却曲線スケジューラ ---------- */

/**
 * 復習結果を反映して次回日時を決める。
 * result: 'ok'（覚えた） | 'again'（まだ） | 'later'（あとで＝1日後）
 * 破壊的ではなく新しいオブジェクトを返す。
 */
export function review(item, result, meta = DEFAULT_META) {
  const set = meta.s || DEFAULT_META.s;
  const steps = (set.steps && set.steps.length ? set.steps : DEFAULT_STEPS);
  const it = { ...item };
  it.b = clampBox(it.b, steps);          // 設定変更でステップが短くなっていても壊れない
  it.iv = Math.max(0, Number(it.iv) || 0);
  it.rv = (it.rv || 0) + 1;

  if (result === 'later') {
    it.d = dueAfterDays(1, set.hour);
    if (it.s !== STATUS.NEW) it.s = STATUS.LEARNING;
    return it;
  }

  if (it.iv > 0) {
    // 固定間隔：覚えた → 同じ間隔 / まだ → 間隔の 1/3（最低1日）
    it.d = dueAfterDays(result === 'ok' ? it.iv : Math.max(1, Math.round(it.iv / 3)), set.hour);
    it.s = STATUS.LEARNING;
    return it;
  }

  if (result === 'again') {
    it.b = set.againMode === 'back' ? Math.max(0, it.b - 1) : 0;
    it.s = STATUS.LEARNING;
    it.d = dueAfterDays(steps[it.b], set.hour);
    return it;
  }

  // ok
  const next = it.b + 1;
  if (next >= steps.length) {
    it.b = steps.length - 1;
    it.s = STATUS.DONE;      // 最終ステップを通過したら完了
    it.d = 0;
  } else {
    it.b = next;
    it.s = STATUS.LEARNING;
    it.d = dueAfterDays(steps[next], set.hour);
  }
  return it;
}

/**
 * 復習の間隔を変えたときの、次回の予定。ポップアップと編集ダイアログで同じ日付になるように、ここで決める。
 * 固定間隔ならその日数、自動ならいまの段の日数（まだ復習していなければ最初の復習までの日数）。
 */
export function dueForInterval(item, meta = DEFAULT_META) {
  const set = meta.s || DEFAULT_META.s;
  const steps = (set.steps && set.steps.length ? set.steps : DEFAULT_STEPS);
  const iv = Math.max(0, Number(item.iv) || 0);
  if (iv > 0) return dueAfterDays(iv, set.hour);
  return dueAfterDays(item.s === STATUS.NEW ? (set.firstDelay ?? 1) : steps[clampBox(item.b, steps)], set.hour);
}

/** 完了・アーカイブから学習中へ戻す（期限を必ず入れ直す） */
export function resume(item, meta = DEFAULT_META, days = 0) {
  const set = meta.s || DEFAULT_META.s;
  const steps = (set.steps && set.steps.length ? set.steps : DEFAULT_STEPS);
  return {
    ...item,
    s: STATUS.LEARNING,
    b: clampBox(item.b, steps),
    // days=0 は「今すぐ復習対象に戻す」。通知時刻を待たせない
    d: days > 0 ? dueAfterDays(days, set.hour) : Date.now()
  };
}

export function isDue(item, at = Date.now()) {
  return (item.s === STATUS.NEW || item.s === STATUS.LEARNING) && item.d > 0 && item.d <= at;
}

/* ---------- ストレージ ---------- */

const sync = () => chrome.storage.sync;
const local = () => chrome.storage.local;

/* --- meta（設定・カテゴリ）は小さいので常に sync に置く --- */

function mergeMeta(raw) {
  const m = { ...structuredClone(DEFAULT_META), ...(raw || {}) };
  m.s = { ...DEFAULT_META.s, ...((raw && raw.s) || {}) };
  m.dom = (raw && raw.dom) || {};
  if (!Array.isArray(m.cats) || !m.cats.length) m.cats = structuredClone(DEFAULT_META.cats);
  return m;
}

export async function getMeta() {
  const raw = await sync().get(META_KEY);
  return mergeMeta(raw[META_KEY]);
}

/**
 * meta を「読み直してからマージして書く」ことで、
 * ポップアップとライブラリ、他デバイスの変更が互いを消し合わないようにする。
 */
export async function setMeta(patch) {
  try {
    const cur = await getMeta();
    const next = { ...cur, ...patch };
    if (patch.s) next.s = { ...cur.s, ...patch.s };
    if (patch.dom) {
      // 使ったドメインを、使った順の並び（domSeq）の末尾へ付け直す
      const used = Object.keys(patch.dom);
      next.dom = { ...cur.dom, ...patch.dom };
      next.domSeq = [...domOrder(cur).filter(d => !used.includes(d)), ...used];
    }
    const meta = fitMeta(next);
    await sync().set({ [META_KEY]: meta });
    return { ok: true, meta };
  } catch (e) {
    return { ok: false, error: describeQuotaError(e), meta: null };
  }
}

export const DOM_MAX = 60;
export const META_MAX_BYTES = 7900;      // meta は同期の1キー（8192 バイトまで）。余白を残す

/**
 * dom のドメインを、使った順（古い → 新しい）に並べる。
 * chrome.storage はオブジェクトのキーを並べ替えて返すので、キーの順番は当てにできない。順番は配列（domSeq）で持つ。
 * domSeq に無いもの（以前の版が書いた分）は、いちばん古い扱いにする。
 */
export function domOrder(meta) {
  const dom = (meta && meta.dom) || {};
  const seq = [];
  for (const d of (Array.isArray(meta && meta.domSeq) ? meta.domSeq : [])) {
    if (Object.hasOwn(dom, d) && !seq.includes(d)) seq.push(d);
  }
  return [...Object.keys(dom).filter(d => !seq.includes(d)), ...seq];
}

/**
 * meta を書ける形にそろえる。ドメイン→カテゴリの記憶は上限（件数と、meta 全体の大きさ）まで古い順に忘れる。
 * meta は同期の1キー（8KBまで）なので、放っておくと設定もカテゴリも保存できなくなる。
 */
export function fitMeta(meta) {
  const seq = domOrder(meta);
  const make = () => ({ ...meta, dom: Object.fromEntries(seq.map(d => [d, meta.dom[d]])), domSeq: [...seq], knSkip: knSkipAfter(meta) });
  if (seq.length > DOM_MAX) seq.splice(0, seq.length - DOM_MAX);
  let out = make();
  while (seq.length && byteSize(META_KEY) + byteSize(JSON.stringify(out)) > META_MAX_BYTES) {
    seq.splice(0, 5);
    out = make();
  }
  return out;
}

/** カテゴリの一覧を比べるための文字列。chrome.storage はキーの順番を変えて返すので、そのまま JSON にして比べない */
export function catsKey(cats) {
  return JSON.stringify((Array.isArray(cats) ? cats : []).map(c => [c && c.id, c && c.name, c && c.color]));
}

/** 既定のカテゴリのまま（まだ触っていない）か */
export function isDefaultCats(cats) {
  return catsKey(cats) === catsKey(DEFAULT_META.cats);
}

export const KN_SKIP_MAX = 30;

/**
 * 「気になり帳から足し直さない名前」の控えを作る。retired … いま消した・名前を変えたカテゴリの元の名前。
 * 気になり帳にはその名前のフォルダが残っているので、控えないと、合わせたときにカテゴリとして戻ってきてしまう。
 * いまあるカテゴリと同じ名前は控えから外す（同じ名前でまた足せば、元どおり合わせられる）。
 */
export function knSkipAfter(meta, retired = []) {
  const key = (n) => String(n || '').trim().toLowerCase();
  const live = new Set(((meta && meta.cats) || []).map(c => key(c && c.name)));
  const out = [];
  for (const n of [...((meta && Array.isArray(meta.knSkip)) ? meta.knSkip : []), ...retired].map(key)) {
    if (!n || live.has(n)) continue;
    if (out.includes(n)) out.splice(out.indexOf(n), 1);
    out.push(n);
  }
  return out.slice(-KN_SKIP_MAX);
}

/**
 * 候補のうち、いまも存在する最初のカテゴリ id を返す（どれも無ければ先頭のカテゴリ）。
 * ドメインの記憶や既定のカテゴリは、カテゴリを消したあとも古い id を指していることがある。
 */
export function pickCat(meta, ...candidates) {
  const cats = (meta && Array.isArray(meta.cats) && meta.cats.length) ? meta.cats : DEFAULT_META.cats;
  for (const id of candidates) if (id && cats.some(c => c.id === id)) return id;
  return cats[0].id;
}

/** meta 全体を丸ごと置き換える（設定ダイアログのように全体を編集した場合のみ） */
export async function replaceMeta(meta) {
  try {
    const next = fitMeta(meta);
    await sync().set({ [META_KEY]: next });
    return { ok: true, meta: next };
  } catch (e) {
    return { ok: false, error: describeQuotaError(e), meta: null };
  }
}

/* 通知の最終実行時刻は同期させない（他デバイスと取り合って通知が二重に出るため） */
export async function getLastNotified() {
  try { return (await local().get('lastNotified')).lastNotified || 0; } catch { return 0; }
}
export async function setLastNotified(ts) {
  try { await local().set({ lastNotified: ts }); } catch { /* 失敗しても致命的ではない */ }
}

/* ============================================================
   ハイブリッド保存
     local … 全項目の本体（L:<id>）とサムネイル等（R:<id>）。容量無制限。
     sync  … 直近の項目だけ（i:<id>）と削除の記録（del, del1..）。他の PC へ届く分。
   ============================================================ */

/* ---------- 削除の記録 ----------
   del1, del2 … に「id → 時刻（36進）」の形で全件を分けて持つ（1キー 8KB の上限に収めるため）。
   旧バージョンの端末は del（[{i,t}] の形・最大120件）しか読まないので、新しい120件はそこにも写す。
   一度にたくさん消しても、今回消した分の記録は必ず残す（落とすと他の PC から戻ってくる）。 */

const DAY_MS = 86400000;

/** 削除の記録を分けて持つキー（del1, del2 …）か */
export function isTombShardKey(k) {
  return /^del\d+$/.test(k);
}

/**
 * 削除の記録を id → 時刻 の表にする。旧形式（del）と分割した形（del1..）の両方を読む。
 * id は文字列にそろえる（分割した形ではキーになるので、数値の id も文字列になるため）。
 */
export function readTombs(ss) {
  const m = new Map();
  const put = (id, t) => {
    const n = Number(t);
    if (id == null || id === '' || !Number.isFinite(n) || n <= 0) return;
    const k = String(id);
    if (n > (m.get(k) || 0)) m.set(k, n);
  };
  const legacy = ss && ss[DEL_KEY];
  for (const d of (Array.isArray(legacy) ? legacy : [])) if (d && d.i) put(d.i, d.t);
  for (const [k, v] of Object.entries(ss || {})) {
    if (!isTombShardKey(k) || !v || typeof v !== 'object') continue;
    for (const [id, t] of Object.entries(v)) put(id, typeof t === 'string' ? parseInt(t, 36) : t);
  }
  return m;
}

/**
 * 削除の記録を書き込む形にする（純粋な関数：テストしやすい）。
 * 60日を過ぎたものは捨てる。入りきらないときは古いものから捨てるが、keep（今回の分）は必ず先に入れる。
 * @param {Map<string, number>} tombs
 * @param {Set<string>} [keep]
 * @param {Map<string, *>} [orig] 旧形式に写すときの元の id（数値の id を数値のまま写すため）
 * @returns {{keys: object, kept: number, dropped: number}}
 */
export function encodeTombs(tombs, keep = new Set(), now = Date.now(), orig = new Map()) {
  const list = [...tombs.entries()]
    .filter(([id, t]) => keep.has(id) || now - t < DEL_KEEP_DAYS * DAY_MS)
    .sort((a, b) => (keep.has(b[0]) - keep.has(a[0])) || b[1] - a[1]);   // 今回の分 → 新しい順
  const keys = {};
  const kept = [];
  let shard = null, n = 0, bytes = 0;
  // fromEntries で作る（id が "__proto__" でも普通のキーとして残る）
  const flush = () => { if (shard) keys[TOMB_PREFIX + n] = Object.fromEntries(shard); };
  for (const [id, t] of list) {
    const val = t.toString(36);
    const add = byteSize(JSON.stringify(id)) + byteSize(JSON.stringify(val)) + 2;   // "id":"t",
    if (!shard || bytes + add > TOMB_SHARD_BYTES) {
      if (n >= TOMB_SHARDS) break;                       // 入りきらない古い記録は捨てる
      flush();
      shard = []; n++;
      bytes = byteSize(TOMB_PREFIX + n) + 2;
    }
    shard.push([id, val]);
    bytes += add;
    kept.push([id, t]);
  }
  flush();
  // 旧形式の写し: 新しい120件を、古い → 新しい の順に（旧バージョンは末尾に足して後ろから残す）
  const legacy = [];
  let lb = byteSize(DEL_KEY) + 2;
  for (const [id, t] of [...kept].sort((a, b) => b[1] - a[1])) {
    if (legacy.length >= DEL_MAX) break;
    const e = { i: orig.has(id) ? orig.get(id) : id, t };
    const add = byteSize(JSON.stringify(e)) + 1;
    if (lb + add > TOMB_SHARD_BYTES) break;
    lb += add;
    legacy.push(e);
  }
  keys[DEL_KEY] = legacy.reverse();
  return { keys, kept: kept.length, dropped: list.length - kept.length };
}

let tombChain = Promise.resolve();
/**
 * 削除の記録の「読む → 直す → 書く」を1つずつ順番に行う。
 * 同じ画面の中は Promise の鎖で、別のタブ・ポップアップ・Service Worker とは Web Locks で並べる。
 * 重なると、あとから書いた方が先の記録を消してしまい、消したはずの項目が他の PC から戻ってくる。
 */
function withTombLock(fn) {
  const locks = globalThis.navigator && globalThis.navigator.locks;
  const run = () => (locks && typeof locks.request === 'function')
    ? locks.request('recall-tombstones', () => fn())
    : fn();
  const p = tombChain.then(run, run);
  tombChain = p.then(() => {}, () => {});
  return p;
}

/**
 * 削除の記録を書き戻す（withTombLock の中で呼ぶ）。ss は直前に読んだ sync 全体。
 * 同期の総量（100KB / 512キー）に収まらないときは、更新の古い項目から同期を降ろして場所を空ける
 * （降ろした項目は各端末に残るので失われない。削除が伝わらない方が取り返しがつかない）。
 * @param {string[]} [gone] あわせて同期から外すキー（消した項目の i:<id>）
 * @param {Array} [ids] 今回の id（旧形式に元の型のまま写すため）
 */
async function writeTombs(ss, tombs, keep, gone = [], ids = []) {
  const orig = new Map();
  for (const d of (Array.isArray(ss[DEL_KEY]) ? ss[DEL_KEY] : [])) if (d && d.i) orig.set(String(d.i), d.i);
  for (const id of ids) orig.set(String(id), id);
  const { keys } = encodeTombs(tombs, keep, Date.now(), orig);

  const after = { ...ss };
  for (const k of gone) delete after[k];
  for (const k of Object.keys(after)) if (k === DEL_KEY || isTombShardKey(k)) delete after[k];
  Object.assign(after, keys);
  const size = (k, v) => byteSize(k) + byteSize(JSON.stringify(v));
  let total = 0;
  for (const [k, v] of Object.entries(after)) total += size(k, v);
  let count = Object.keys(after).length;
  const evict = [];
  const fits = () => total <= SYNC_QUOTA_BYTES - SYNC_HEADROOM && count < SYNC_MAX_ITEMS;
  if (!fits()) {
    const synced = Object.entries(after).filter(([k]) => k.startsWith(ITEM_PREFIX))
      .sort((a, b) => stampOf(a[1]) - stampOf(b[1]));      // 更新の古いものから降ろす
    for (const [k, v] of synced) {
      if (fits()) break;
      total -= size(k, v); count--; evict.push(k);
    }
  }
  const stale = Object.keys(ss).filter(k => isTombShardKey(k) && !(k in keys));
  const drop = [...gone, ...evict, ...stale];
  if (drop.length) await sync().remove(drop);
  const changed = {};
  for (const [k, v] of Object.entries(keys)) if (JSON.stringify(ss[k]) !== JSON.stringify(v)) changed[k] = v;
  if (Object.keys(changed).length) await sync().set(changed);
}

const RICH_KEYS = ['th', 'si', 'au', 'du'];
/** 付随情報を比べる・載せるための決まった形（知っている欄だけ・画像は http/https だけ） */
export function normRich(v) {
  const o = {};
  if (!v || typeof v !== 'object') return o;
  for (const k of RICH_KEYS) if (typeof v[k] === 'string' && v[k]) o[k] = clip(v[k], 400);
  if (o.th && !/^https?:\/\//i.test(o.th)) delete o.th;
  return o;
}
/** 付随情報が同じか（キーの順番は問わない） */
export function sameRich(a, b) {
  const x = normRich(a), y = normRich(b);
  return RICH_KEYS.every(k => (x[k] || '') === (y[k] || ''));
}

/** 項目の「最後に触った時刻」。旧バージョンの項目には up が無いので保存時刻で代用する */
export function stampOf(v) {
  return Number(v && (v.up || v.cr)) || 0;
}

/** その項目が削除済みか（個別の削除、または「すべて削除」より前の内容か） */
export function isDeleted(id, stamp, tombAt, wipedAt) {
  const t = tombAt.get(String(id));
  if (t && stamp <= t) return true;
  // 「すべて削除」と同じミリ秒に保存された項目は残す側に倒す
  //（消しすぎるより、消え残る方が取り返しがつく）
  if (wipedAt && stamp < wipedAt) return true;
  return false;
}

/**
 * 端末に持っている削除の記録（Google ドライブ同期用）を、60日を過ぎたものを除いて返す。
 * 同期（Chrome）の記録とは別に持つ。同期をオフにしていても、ドライブでつないだ PC へは削除を伝えるため。
 */
export function readLocalTombs(ls, now = Date.now()) {
  const out = {};
  const raw = ls && ls[LOCAL_TOMBS_KEY];
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, t] of Object.entries(raw)) {
    const n = Number(t);
    if (n > 0 && now - n < DEL_KEEP_DAYS * DAY_MS) out[id] = n;
  }
  return out;
}

/** 同期（Chrome）の削除の記録と、端末の削除の記録を合わせた表 */
export function allTombs(ls, ss) {
  const m = readTombs(ss);
  for (const [id, t] of Object.entries(readLocalTombs(ls))) if (t > (m.get(id) || 0)) m.set(id, t);
  return m;
}

/** 全項目 + 設定 + 付随情報を読み出し、同期で降ってきた変更を取り込む */
export async function getAll() {
  const [ls, ss] = await Promise.all([local().get(null), sync().get(null)]);
  const meta = mergeMeta(ss[META_KEY]);

  const byId = new Map();
  const rich = {};
  for (const [k, v] of Object.entries(ls)) {
    if (k.startsWith(LOCAL_PREFIX) && v && v.u) byId.set(v.id, v);
    else if (k.startsWith(RICH_PREFIX) && v) rich[k.slice(RICH_PREFIX.length)] = v;
  }

  // 削除の記録を先に読む。取り込みより後に見ると
  // 「取り込む → 消す」を毎回くり返して書き込みが止まらなくなる。
  // 端末の記録（ドライブ経由で知った削除）も見る。見ないと、同期に残っていた写しを取り込み直してしまう
  const tombAt = allTombs(ls, ss);
  const wipedAt = Number(ss[WIPE_KEY]) || 0;

  // 他の PC で保存・更新されたものを取り込む（削除済みのものは取り込まない）
  const adopt = [];
  const staleSync = [];
  for (const [k, v] of Object.entries(ss)) {
    if (!k.startsWith(ITEM_PREFIX) || !v || !v.u || !v.id) continue;
    const up = v.up || 0;
    if (isDeleted(v.id, stampOf(v), tombAt, wipedAt)) { staleSync.push(k); continue; }
    const cur = byId.get(v.id);
    if (!cur || up > (cur.up || 0)) { byId.set(v.id, v); adopt.push(v); }
  }

  // 他の PC での削除（と「すべて削除」）を反映する
  const dropped = [];
  for (const [id, cur] of [...byId.entries()]) {
    if (isDeleted(id, stampOf(cur), tombAt, wipedAt)) { byId.delete(id); dropped.push(id); }
  }

  if (adopt.length || dropped.length) {
    try {
      if (adopt.length) await local().set(Object.fromEntries(adopt.map(v => [LOCAL_PREFIX + v.id, v])));
      if (dropped.length) await local().remove(dropped.flatMap(id => [LOCAL_PREFIX + id, RICH_PREFIX + id]));
    } catch { /* 取り込みに失敗しても読み出し結果は返す */ }
  }
  // 削除済みなのに同期に残っているものを片付ける（放っておくと毎回やり直しになる）
  if (staleSync.length) { try { await sync().remove(staleSync); } catch { /* 続行 */ } }

  const items = [...byId.values()].sort((a, b) => (b.cr || 0) - (a.cr || 0));
  return { items, meta, rich };
}

export async function findByUrl(url) {
  const key = normalizeUrl(url);
  const { items } = await getAll();
  return items.find(i => normalizeUrl(i.u) === key) || null;
}

/**
 * 保存する。本体は必ず local に入るので容量で失敗しない。
 * そのあと「直近 N 件」を sync に載せ直す（載らなかった分は端末内だけに残る）。
 * @param {object} [richMap] {id: {th, si, au, du}} サムネイル等（同期しない）
 */
export async function putItems(list, richMap) {
  const now = Date.now();
  const payload = {};
  for (const it of list) {
    it.up = now;
    if (itemBytes(it) > 8100) {
      return { ok: false, error: `「${clip(it.t, 20)}」のメモが長すぎます。少し短くしてください。` };
    }
    payload[LOCAL_PREFIX + it.id] = it;
  }
  if (richMap) for (const [id, r] of Object.entries(richMap)) if (r) payload[RICH_PREFIX + id] = r;
  try {
    await local().set(payload);
  } catch (e) {
    return { ok: false, error: describeLocalError(e) };
  }
  const sres = await syncPush();
  return { ok: true, count: list.length, sync: sres };
}

export async function putItem(item, rich) {
  return putItems([item], rich ? { [item.id]: rich } : undefined);
}

/** 付随情報だけを更新する（サムネイル取得が遅れて届いた場合など） */
export async function putRich(id, rich) {
  try { await local().set({ [RICH_PREFIX + id]: rich }); return { ok: true }; }
  catch (e) { return { ok: false, error: describeLocalError(e) }; }
}

/** 同期する件数の上限。0 も有効な値（|| で既定値にすると 0 が 300 に化ける） */
export function syncMaxOf(meta) {
  const raw = meta && meta.s ? meta.s.syncMax : undefined;
  const n = Number(raw);
  if (raw == null || raw === '' || !Number.isFinite(n)) return DEFAULT_META.s.syncMax;
  return Math.max(0, Math.round(n));
}

/** sync 側を「更新が新しい順に、上限まで」載せ直す */
export async function syncPush() {
  try {
    const [ls, ss] = await Promise.all([local().get(null), sync().get(null)]);
    const meta = mergeMeta(ss[META_KEY]);
    const tombAt = allTombs(ls, ss);
    const wipedAt = Number(ss[WIPE_KEY]) || 0;
    const all = Object.entries(ls)
      .filter(([k, v]) => k.startsWith(LOCAL_PREFIX) && v && v.u)
      .filter(([, v]) => !isDeleted(v.id, stampOf(v), tombAt, wipedAt))   // 削除済みは載せ直さない
      .map(([, v]) => v);
    const localIds = new Set(all.map(i => i.id));

    // 削除の記録や設定が増えた分だけ、項目に使える量を減らす
    // （同期全体の 100KB / 512キーを超えると、削除の記録まで書けなくなるため）
    let otherBytes = 0, otherKeys = 0;
    for (const [k, v] of Object.entries(ss)) {
      if (k.startsWith(ITEM_PREFIX)) continue;
      otherBytes += byteSize(k) + byteSize(JSON.stringify(v));
      otherKeys++;
    }
    const budget = Math.min(SYNC_BUDGET_BYTES, SYNC_QUOTA_BYTES - otherBytes - SYNC_HEADROOM);

    const want = [];
    if (meta.s.sync !== false) {
      const sorted = [...all].sort((a, b) => (b.up || b.cr || 0) - (a.up || a.cr || 0));
      const maxCount = Math.min(syncMaxOf(meta), SYNC_MAX_ITEMS - otherKeys - 1);
      let bytes = 0;
      for (const it of sorted) {
        if (want.length >= maxCount) break;
        const b = itemBytes(it);
        if (bytes + b > budget) break;
        bytes += b;
        want.push(it);
      }
    }

    const wantKeys = new Set(want.map(i => ITEM_PREFIX + i.id));
    // まだこの端末に取り込んでいない他端末の項目は、同期から降ろさない。
    // 降ろすと、その端末には永久に届かなくなる。
    const drop = Object.keys(ss).filter(k => {
      if (!k.startsWith(ITEM_PREFIX) || wantKeys.has(k)) return false;
      const id = k.slice(ITEM_PREFIX.length);
      if (isDeleted(id, stampOf(ss[k]), tombAt, wipedAt)) return true;
      return localIds.has(id);
    });
    const set = {};
    for (const it of want) {
      const k = ITEM_PREFIX + it.id;
      const prev = ss[k];
      if (!prev || (prev.up || 0) !== (it.up || 0)) set[k] = it;   // 変わったものだけ書く
    }
    if (drop.length) await sync().remove(drop);
    if (Object.keys(set).length) await sync().set(set);
    return { ok: true, synced: want.length, total: all.length };
  } catch (e) {
    return { ok: false, error: describeQuotaError(e), synced: 0 };
  }
}

export async function removeItems(ids) {
  if (!ids.length) return { ok: true };
  try {
    await local().remove(ids.flatMap(id => [LOCAL_PREFIX + id, RICH_PREFIX + id]));
  } catch (e) {
    return { ok: false, error: describeLocalError(e) };
  }
  try {
    // 他の PC にも削除を伝えるため、記録を残す（60日まで。今回消した分は件数によらず必ず残す）
    await withTombLock(async () => {
      const ss = await sync().get(null);
      const gone = ids.map(id => ITEM_PREFIX + id);
      const set = mergeMeta(ss[META_KEY]).s;
      const now = Date.now();
      // Google ドライブでつないでいるときは、端末にも記録を残す（次の同期でドライブとほかの PC へ伝える）
      if (set.driveOn) {
        const lt = readLocalTombs(await local().get(LOCAL_TOMBS_KEY), now);
        for (const id of ids) lt[String(id)] = now;
        await local().set({ [LOCAL_TOMBS_KEY]: lt });
      }
      // 同期オフ（この端末のみ）のときは記録を残さない。
      // 残すと、同期していた頃から他の PC にある同じ項目まで消してしまい、元に戻すでも戻らない
      if (set.sync === false) { await sync().remove(gone); return; }
      const tombs = readTombs(ss);
      for (const id of ids) tombs.set(String(id), now);
      await writeTombs(ss, tombs, new Set(ids.map(String)), gone, ids);
    });
  } catch { /* 同期側の後片付けに失敗しても本体は消えている */ }
  return { ok: true };
}

/**
 * 削除を取り消す（「元に戻す」）。
 * 先に削除の記録を外してから保存し直す。保存し直すと更新時刻が新しくなるので、
 * 記録が他の PC に届いて向こうで消えたあとでも、同期でまた戻ってくる。
 * 記録を外しておくのは、同期に載らない分（上限を超えた分・同期オフ）を
 * 他の PC で消させないため。
 */
export async function restoreItems(list, richMap) {
  if (!list || !list.length) return { ok: true, count: 0 };
  const ids = new Set(list.map(i => String(i.id)));
  try {
    await withTombLock(async () => {
      const ss = await sync().get(null);
      const tombs = readTombs(ss);
      let hit = false;
      for (const id of ids) if (tombs.delete(id)) hit = true;
      if (hit) await writeTombs(ss, tombs, new Set());
      const lt = readLocalTombs(await local().get(LOCAL_TOMBS_KEY));
      let lhit = false;
      for (const id of ids) if (id in lt) { delete lt[id]; lhit = true; }
      if (lhit) await local().set({ [LOCAL_TOMBS_KEY]: lt });
    });
  } catch { /* 記録が残っても、保存し直した時刻の方が新しいので消えない */ }
  return putItems(list.map(i => ({ ...i })), richMap);
}

/**
 * Google ドライブなど、外から届いた内容を取り込む。putItems と違って更新時刻（up）を付け直さない
 * （付け直すと、どの PC の内容が新しいのかが分からなくなる）。
 * 書く直前の端末の内容と突き合わせ、届いた方が新しいものだけを書く（同期の最中の編集を巻き戻さない）。
 * 削除の記録は届いた時刻のまま端末に足し、Chrome の同期にも伝える（消したあとで「元に戻す」した分を、
 * 古い削除で消し直さないよう、時刻を「今」にしない）。
 * サムネイルなどの付随情報は時刻を持たないので、項目の更新時刻（stamps）で新しい方を決める
 * （端末に無いときだけ足すのでは、ほかの PC で新しくなったサムネイルがいつまでも届かない）。
 * @param {{items?: object[], rich?: object, stamps?: object, tombs?: object, wipe?: number}} inc
 * @returns {Promise<{ok: boolean, put: number, dropped: number, error?: string}>}
 */
export async function applyRemote(inc) {
  let put = 0, dropped = 0;
  try {
    await withTombLock(async () => {
      const now = Date.now();
      const [ls, ss] = await Promise.all([local().get(null), sync().get(null)]);
      const set = mergeMeta(ss[META_KEY]).s;
      const lt = readLocalTombs(ls, now);
      let ltChanged = false;
      for (const [id, t] of Object.entries((inc && inc.tombs) || {})) {
        const n = Number(t);
        if (n > 0 && now - n < DEL_KEEP_DAYS * DAY_MS && n > (lt[id] || 0)) { lt[id] = n; ltChanged = true; }
      }
      const oldWipe = Number(ss[WIPE_KEY]) || 0;
      const wipe = Math.max(oldWipe, Number(inc && inc.wipe) || 0);
      const tombAt = allTombs({ [LOCAL_TOMBS_KEY]: lt }, ss);

      const cur = new Map();
      for (const [k, v] of Object.entries(ls)) if (k.startsWith(LOCAL_PREFIX) && v && v.u) cur.set(String(v.id), v);
      const richIn = (inc && inc.rich && typeof inc.rich === 'object') ? inc.rich : {};
      const stamps = (inc && inc.stamps && typeof inc.stamps === 'object') ? inc.stamps : {};
      const mine = new Map([...cur].map(([id, v]) => [id, stampOf(v)]));   // 取り込む前の端末の更新時刻
      const out = {};
      for (const it of (inc && inc.items) || []) {
        if (!it || it.id == null || !isSavableUrl(it.u)) continue;
        const id = String(it.id);
        const have = cur.get(id);
        if (isDeleted(id, stampOf(it), tombAt, wipe)) continue;
        if (have && stampOf(have) >= stampOf(it)) continue;      // 端末の方が新しい（か同じ）
        out[LOCAL_PREFIX + it.id] = it;
        cur.set(id, it);
        put++;
      }
      for (const [id, r] of Object.entries(richIn)) {
        if (!r || typeof r !== 'object' || !cur.has(id)) continue;
        const had = ls[RICH_PREFIX + id];
        const newer = Object.hasOwn(stamps, id) && Number(stamps[id]) >= (mine.get(id) || 0);
        if (!had || (newer && !sameRich(had, r))) out[RICH_PREFIX + id] = r;
      }
      const drop = [];
      for (const [id, v] of cur) if (isDeleted(id, stampOf(v), tombAt, wipe)) drop.push(id);
      for (const id of drop) { delete out[LOCAL_PREFIX + id]; delete out[RICH_PREFIX + id]; }
      if (ltChanged) out[LOCAL_TOMBS_KEY] = lt;
      if (Object.keys(out).length) await local().set(out);
      if (drop.length) await local().remove(drop.flatMap(id => [LOCAL_PREFIX + id, RICH_PREFIX + id]));
      dropped = drop.filter(id => ls[LOCAL_PREFIX + id]).length;

      // Chrome の同期にも伝える（伝えないと、同期に残っている写しが取り込み直される）
      if (wipe > oldWipe) await sync().set({ [WIPE_KEY]: wipe });
      const gone = drop.map(id => ITEM_PREFIX + id).filter(k => k in ss);
      const withTomb = drop.filter(id => tombAt.has(id));
      if (set.sync !== false && withTomb.length) {
        const tombs = readTombs(ss);
        for (const id of withTomb) if (tombAt.get(id) > (tombs.get(id) || 0)) tombs.set(id, tombAt.get(id));
        await writeTombs({ ...ss, ...(wipe > oldWipe ? { [WIPE_KEY]: wipe } : {}) }, tombs, new Set(withTomb), gone, withTomb);
      } else if (gone.length) {
        await sync().remove(gone);
      }
    });
  } catch (e) {
    return { ok: false, put, dropped, error: describeLocalError(e) };
  }
  await syncPush();
  return { ok: true, put, dropped };
}

/**
 * すべて消す（設定ダイアログの「すべて削除」）。
 * 同期オン（または Google ドライブ同期中）… ほかの PC の項目と設定も消す（「すべて削除した」時刻を同期に残す）
 * 同期オフ … この端末の項目だけを消す。1件ずつの削除と同じく、ほかの PC には伝えない
 *            （設定は同期で共有しているので残す）
 * @returns {{ok: boolean, scope: 'all'|'local'}}
 */
export async function wipeAll() {
  let syncOn = true, driveOn = false;
  try {
    const s = (await getMeta()).s;
    driveOn = !!s.driveOn;
    // Google ドライブでつないでいるときも「ほかの PC と共有している」ので、ほかの PC からも消す
    //（この端末だけ消しても、次の同期でドライブから戻ってきてしまう）
    syncOn = s.sync !== false || !!s.driveOn;
  } catch { /* 読めなければ従来どおり全部消す */ }
  // 先に sync 側を片付ける。逆順だと、消している最中に別のコンテキスト（Service Worker）が
  // getAll() を呼び、sync に残っていた項目を local へ取り込み直してしまう。
  if (syncOn) {
    try { await sync().clear(); } catch { /* 続行 */ }
  } else {
    try {
      const ss = await sync().get(null);
      const keys = Object.keys(ss).filter(k => k.startsWith(ITEM_PREFIX));
      if (keys.length) await sync().remove(keys);
    } catch { /* 続行 */ }
  }
  try { await local().clear(); } catch { /* 続行 */ }
  await new Promise(r => setTimeout(r, 250));
  try { await local().clear(); } catch { /* 続行 */ }   // 取り込みが競合した場合の念のため
  // 「すべて削除した」ことを同期にも残す。これが無いと、他の PC に残っていた項目が
  // 次の同期でそっくり戻ってきてしまう（削除の記録は消してしまったので効かない）。
  if (syncOn) { try { await sync().set({ [WIPE_KEY]: Date.now() }); } catch { /* 続行 */ } }
  // Google ドライブとのつながりは残す（消すと、ドライブとつないでいるほかの PC に「すべて削除」が届かず、
  // 次につないだときに全部戻ってくる。ドライブの日ごとのバックアップは残るので、そこから戻せる）
  if (syncOn && driveOn) await setMeta({ s: { driveOn: true } });
  return { ok: true, scope: syncOn ? 'all' : 'local' };
}

/* ---------- 同じページを1件にまとめる ---------- */

/**
 * 同じページの項目（2件以上）を1件にまとめる（純粋な関数）。
 * 2台の PC で同じページを別々に保存すると、同期したときに2件になる。どの PC でまとめても同じ結果になるよう、
 * 残す id は「先に保存した方」に決めておく（PC ごとに違う方を残すと、互いに消し合ってしまう）。
 *   タイトル・カテゴリなど … 最後に触った方 / メモ・タグ … 両方 / 復習の進み具合 … 回数の多い方 / お気に入り … どちらか
 * @returns {{item: object, gone: string[]}}
 */
export function mergeSamePage(list) {
  const byIdAsc = (a, b) => (String(a.id) < String(b.id) ? -1 : 1);
  const keep = [...list].sort((a, b) => (a.cr || 0) - (b.cr || 0) || byIdAsc(a, b))[0];
  const recent = [...list].sort((a, b) => stampOf(b) - stampOf(a) || byIdAsc(a, b));
  const studied = [...recent].sort((a, b) => (b.rv || 0) - (a.rv || 0) || (b.b || 0) - (a.b || 0))[0];
  const sent = recent.filter(i => i.kn > 0).sort((a, b) => (b.knc || 0) - (a.knc || 0) || b.kn - a.kn)[0];
  const notes = [];
  for (const i of recent) {
    const n = String(i.n || '').trim();
    if (n && !notes.some(x => x.includes(n))) notes.push(n);
  }
  const item = {
    ...recent[0], id: keep.id, cr: keep.cr,
    u: (sent || keep).u,                 // 気になり帳のメモは送ったときの URL で見分けるので、送った方の URL を残す
    n: clip(notes.join('\n\n'), LIMITS.note),
    g: normalizeTags(recent.flatMap(i => i.g || [])),
    f: list.some(i => i.f) ? 1 : 0,
    s: studied.s, b: studied.b, d: studied.d, rv: studied.rv, iv: studied.iv
  };
  delete item.knk;
  item.kn = sent ? sent.kn : 0;
  item.knc = sent ? (sent.knc || 0) : 0;
  if (sent && sent.knk) item.knk = sent.knk;
  return { item, gone: list.filter(i => i.id !== keep.id).map(i => i.id) };
}

/**
 * いま増えた項目（ids）と同じページの項目がほかにあれば、1件にまとめて保存する。
 * 前からあった重複には触らない（増えた項目が関わるものだけ）。
 * まとめた項目を保存してから、もう片方を消す（途中で止まっても失われない）。
 * @returns {Promise<Array<{keep: object, gone: string[]}>>}
 */
export async function dedupePages(ids) {
  const fresh = new Set((ids || []).map(String));
  if (!fresh.size) return [];
  const { items, rich } = await getAll();
  const pages = new Map();
  for (const it of items) {
    const k = normalizeUrl(it.u);
    if (pages.has(k)) pages.get(k).push(it); else pages.set(k, [it]);
  }
  const merged = [], richMap = {};
  for (const list of pages.values()) {
    if (list.length < 2 || !list.some(i => fresh.has(String(i.id)))) continue;
    const { item, gone } = mergeSamePage(list);
    merged.push({ keep: item, gone });
    const r = [...list].sort((a, b) => stampOf(b) - stampOf(a)).map(i => rich[i.id]).find(Boolean);
    if (r) richMap[item.id] = r;
  }
  if (!merged.length) return [];
  const res = await putItems(merged.map(m => m.keep), richMap);
  if (!res.ok) return [];
  await removeItems(merged.flatMap(m => m.gone));
  return merged;
}

/* ---------- 読み込み（バックアップの復元） ---------- */

/**
 * 読み込む項目を、いまある項目と突き合わせる（純粋な関数：テストしやすい）。
 * 同じ ID か同じページ（正規化した URL）がすでにあるものは取り込まない。
 * 同期で届いた分がある PC にバックアップを読み込むと、そのぶんが二重になり、
 * 二重になった分は更新が新しいので同期に載って元の PC にも広がってしまうため。
 * @returns {{add: Array<{item: object, oldId: *}>, dup: number, invalid: number}}
 */
export function planImport(existing, incoming, meta) {
  const ids = new Set((existing || []).map(i => String(i.id)));
  const urls = new Set((existing || []).map(i => normalizeUrl(i.u)));
  const add = [];
  let dup = 0, invalid = 0;
  for (const raw of (Array.isArray(incoming) ? incoming : [])) {
    // http/https で始まらないもの（URL が無い・javascript: など）は読み込まない。
    // URL が無いと一覧に出ないのに件数にだけ数えられ、消すこともできなくなる
    if (!raw || typeof raw !== 'object') { invalid++; continue; }
    const hadId = raw.id != null && raw.id !== '';
    const item = makeItem(raw, meta);
    if (!isSavableUrl(item.u)) { invalid++; continue; }
    const key = normalizeUrl(item.u);
    if ((hadId && ids.has(String(item.id))) || urls.has(key)) { dup++; continue; }
    while (ids.has(String(item.id))) item.id = newId();   // ID の無い形式で採番した分の衝突よけ
    ids.add(String(item.id));
    urls.add(key);
    add.push({ item, oldId: raw.id });
  }
  return { add, dup, invalid };
}

/** 「この日の状態から戻す」で見比べる・戻す欄。保存した日時と、気になり帳へ送った印（kn・knc・knk）は、いまのまま */
const REVERT_KEYS = ['u', 't', 'n', 'c', 'g', 's', 'f', 'b', 'd', 'rv', 'iv'];

/**
 * いまもある項目のうち、バックアップのときと中身が違うもの（純粋な関数）。
 * item は「いまの項目に、バックアップの中身を重ねたもの」。保存し直せば、その日の内容に戻る。
 * 戻す URL と同じページがほかの項目にあるときは、二重にならないよう URL はいまのままにする。
 * @returns {Array<{item: object, now: object}>}
 */
export function planRevert(existing, incoming, meta) {
  const byId = new Map((existing || []).map(i => [String(i.id), i]));
  const urls = new Map((existing || []).map(i => [normalizeUrl(i.u), String(i.id)]));
  const out = [], seen = new Set();
  for (const raw of (Array.isArray(incoming) ? incoming : [])) {
    if (!raw || typeof raw !== 'object' || raw.id == null || raw.id === '') continue;
    const id = String(raw.id), now = byId.get(id);
    if (!now || seen.has(id)) continue;
    const old = makeItem(raw, meta), cur = makeItem(now, meta);   // 両方を同じ形にそろえてから比べる
    if (!isSavableUrl(old.u)) continue;
    const owner = urls.get(normalizeUrl(old.u));
    if (owner !== undefined && owner !== id) old.u = cur.u;
    if (REVERT_KEYS.every(k => JSON.stringify(old[k]) === JSON.stringify(cur[k]))) continue;
    seen.add(id);
    urls.set(normalizeUrl(old.u), id);
    out.push({ item: { ...now, ...Object.fromEntries(REVERT_KEYS.map(k => [k, old[k]])) }, now });
  }
  return out;
}

/**
 * バックアップの設定を、いまの設定に重ねる（純粋な関数）。知っている項目だけを、型と範囲を確かめて取り込む。
 * @param {object} raw バックアップの meta.s
 * @param {object} cur いまの meta.s
 * @param {{cats?: Array, knCats?: string[]}} [opts] 既定のカテゴリ・気になり帳のカテゴリとして選べるもの
 * @returns {{s: object, changed: string[]}}
 */
export function sanitizeSettings(raw, cur, opts = {}) {
  const s = { ...cur };
  const changed = [];
  if (!raw || typeof raw !== 'object') return { s, changed };
  const num = (v, min, max) => {
    const n = Number(v);
    return (v === null || v === '' || typeof v === 'boolean' || !Number.isFinite(n)) ? undefined : Math.min(max, Math.max(min, Math.round(n)));
  };
  const take = (k, v) => {
    if (v === undefined) return;
    if (JSON.stringify(v) !== JSON.stringify(s[k])) changed.push(k);
    s[k] = v;
  };
  if (Array.isArray(raw.steps)) {
    const steps = raw.steps.map(Number).filter(n => Number.isFinite(n) && n > 0).map(n => Math.min(3650, Math.round(n))).slice(0, 12);
    if (steps.length) take('steps', steps);
  }
  // driveOn（Google ドライブとのつながり）は取り込まない。つなぐ・やめるはボタンで行うもので、
  // つなぐ前に書き出したバックアップを戻しただけで、同期が黙って止まってしまうため
  for (const k of ['notify', 'badge', 'sync', 'thumbs', 'embed', 'knOn']) {
    if (typeof raw[k] === 'boolean') take(k, raw[k]);
  }
  take('hour', num(raw.hour, 0, 23));
  take('firstDelay', num(raw.firstDelay, 0, 365));
  take('defaultInterval', num(raw.defaultInterval, 0, 3650));
  take('syncMax', num(raw.syncMax, 0, 500));
  if (raw.againMode === 'reset' || raw.againMode === 'back') take('againMode', raw.againMode);
  if (typeof raw.defaultCat === 'string' && (opts.cats || []).some(c => c.id === raw.defaultCat)) take('defaultCat', raw.defaultCat);
  if (typeof raw.knUrl === 'string') {
    const u = clip(raw.knUrl, 300);
    if (!u || /^https?:\/\//i.test(u)) take('knUrl', u);   // 送り先は http/https だけ
  }
  if (typeof raw.knCat === 'string' && (opts.knCats || []).includes(raw.knCat)) take('knCat', raw.knCat);
  return { s, changed };
}

/** Chrome が数えるのと同じ「キー名 + JSON 文字列」の UTF-8 バイト数 */
export function itemBytes(item) {
  return byteSize(ITEM_PREFIX + item.id) + byteSize(JSON.stringify(item));
}

export function describeQuotaError(e) {
  const msg = String((e && e.message) || e || '');
  if (/QUOTA_BYTES_PER_ITEM/i.test(msg)) return '1件あたりの上限を超えました。メモを短くしてください。';
  if (/MAX_ITEMS/i.test(msg)) return `同期できる件数の上限に達しました。新しいものから順に同期され、残りは端末内に保存されます。`;
  if (/QUOTA_BYTES/i.test(msg)) return '同期ストレージ（100KB）がいっぱいです。新しいものから順に同期され、残りは端末内に保存されます。';
  if (/WRITE_OPERATIONS/i.test(msg)) return '短時間に書き込みすぎました。少し待ってからもう一度お試しください。';
  return msg || '同期に失敗しました。';
}

export function describeLocalError(e) {
  const msg = String((e && e.message) || e || '');
  if (/QUOTA_BYTES/i.test(msg)) return 'この端末の保存領域がいっぱいです。不要な項目を削除してください。';
  return msg || '保存に失敗しました。';
}

export async function usage() {
  const [ls, ss] = await Promise.all([local().get(null), sync().get(null)]);
  const total = Object.keys(ls).filter(k => k.startsWith(LOCAL_PREFIX)).length;
  const synced = Object.keys(ss).filter(k => k.startsWith(ITEM_PREFIX)).length;
  let syncBytes = 0, localBytes = 0;
  try { syncBytes = await sync().getBytesInUse(null); } catch { /* 取れなくても表示は続ける */ }
  try { localBytes = await local().getBytesInUse(null); } catch { /* 同上 */ }
  return {
    total, synced, syncBytes, localBytes,
    maxBytes: SYNC_QUOTA_BYTES,
    pct: Math.min(1, syncBytes / SYNC_QUOTA_BYTES)
  };
}

/* ---------- 集計・検索 ---------- */

export function tagCounts(items) {
  const map = new Map();
  for (const it of items) for (const t of it.g || []) map.set(t, (map.get(t) || 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function matches(item, query) {
  if (!query) return true;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${item.t} ${item.u} ${item.n} ${(item.g || []).join(' ')}`.toLowerCase();
  return terms.every(t => hay.includes(t));
}
