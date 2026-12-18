// 保存先は Cloudflare D1（SQLite）。「条件つき UPDATE」で、二重投稿や承認の上書きを防ぐ。

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, note TEXT, sources TEXT, topic TEXT, mode TEXT NOT NULL, created_at TEXT NOT NULL, approved_at TEXT, posted_at TEXT, tweet_id TEXT, error TEXT)",
  "CREATE INDEX IF NOT EXISTS drafts_status ON drafts (status, created_at)",
  "CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, posted INTEGER NOT NULL DEFAULT 0, manual_runs INTEGER NOT NULL DEFAULT 0)",
  "CREATE TABLE IF NOT EXISTS slots (day TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY (day, slot))",
  "CREATE TABLE IF NOT EXISTS seen (title TEXT PRIMARY KEY, at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)",
];

const ready = new WeakSet();
export async function ensureSchema(env) {
  if (!env.DB) throw new Error("D1 データベース（変数名 DB）がつながっていません");
  if (ready.has(env.DB)) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  ready.add(env.DB);
}

// お試しモード（test）か本番（live）か
export function currentMode(env) {
  return env.DRY_RUN === "false" ? "live" : "test";
}

function rowToDraft(r) {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind,
    text: r.text,
    status: r.status,
    note: r.note ?? undefined,
    sources: r.sources ? JSON.parse(r.sources) : [],
    topic: r.topic ?? undefined,
    mode: r.mode,
    createdAt: r.created_at,
    approvedAt: r.approved_at ?? undefined,
    postedAt: r.posted_at ?? undefined,
    tweetId: r.tweet_id ?? undefined,
    dryRun: r.mode === "test",
    error: r.error ?? undefined,
  };
}

const changes = (res) => res?.meta?.changes ?? 0;

export async function insertDrafts(env, drafts) {
  if (!drafts.length) return;
  await env.DB.batch(
    drafts.map((d) =>
      env.DB.prepare(
        "INSERT INTO drafts (id, kind, text, status, note, sources, topic, mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(d.id, d.kind, d.text, d.status, d.note ?? null, JSON.stringify(d.sources ?? []), d.topic ?? null, d.mode, d.createdAt),
    ),
  );
}

export async function getDraft(env, id) {
  return rowToDraft(await env.DB.prepare("SELECT * FROM drafts WHERE id = ?").bind(id).first());
}

export async function listDrafts(env, limit = 60) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM drafts ORDER BY
       CASE status WHEN 'pending' THEN 0 WHEN 'posting' THEN 1 WHEN 'approved' THEN 2 WHEN 'queued' THEN 3 WHEN 'failed' THEN 4 ELSE 5 END,
       COALESCE(posted_at, created_at) DESC LIMIT ?`,
  )
    .bind(limit)
    .all();
  return results.map(rowToDraft);
}

export async function recentTexts(env, { kinds, statuses, limit }) {
  const kq = kinds.map(() => "?").join(",");
  const sq = statuses.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT text FROM drafts WHERE kind IN (${kq}) AND status IN (${sq}) ORDER BY created_at DESC LIMIT ?`,
  )
    .bind(...kinds, ...statuses, limit)
    .all();
  return results.map((r) => r.text);
}

// 下書きの状態を、今の状態が想定どおりのときだけ変える。変えられたら true。
export async function transition(env, id, from, to, fields = {}, { mode, createdAfter } = {}) {
  const sets = ["status = ?"];
  const args = [to];
  for (const [col, val] of Object.entries(fields)) {
    sets.push(`${col} = ?`);
    args.push(val);
  }
  let where = `id = ? AND status IN (${from.map(() => "?").join(",")})`;
  args.push(id, ...from);
  if (mode) {
    where += " AND mode = ?";
    args.push(mode);
  }
  if (createdAfter) {
    where += " AND created_at > ?";
    args.push(createdAfter);
  }
  return changes(await env.DB.prepare(`UPDATE drafts SET ${sets.join(", ")} WHERE ${where}`).bind(...args).run()) === 1;
}

// 1日の投稿枠を1つ確保する。上限なら false。
export async function reserveDailyPost(env, day, max) {
  await env.DB.prepare("INSERT OR IGNORE INTO days (day) VALUES (?)").bind(day).run();
  return changes(await env.DB.prepare("UPDATE days SET posted = posted + 1 WHERE day = ? AND posted < ?").bind(day, max).run()) === 1;
}

export async function releaseDailyPost(env, day) {
  await env.DB.prepare("UPDATE days SET posted = MAX(posted - 1, 0) WHERE day = ?").bind(day).run();
}

export async function postedToday(env, day) {
  const r = await env.DB.prepare("SELECT posted FROM days WHERE day = ?").bind(day).first();
  return r?.posted ?? 0;
}

export async function reserveManualRun(env, day, max) {
  await env.DB.prepare("INSERT OR IGNORE INTO days (day) VALUES (?)").bind(day).run();
  return changes(await env.DB.prepare("UPDATE days SET manual_runs = manual_runs + 1 WHERE day = ? AND manual_runs < ?").bind(day, max).run()) === 1;
}

// 定期処理の回を確保する。すでに誰かが確保していれば false。
export async function claimSlot(env, day, slot) {
  return changes(await env.DB.prepare("INSERT OR IGNORE INTO slots (day, slot) VALUES (?, ?)").bind(day, slot).run()) === 1;
}

export async function seenTitles(env) {
  const { results } = await env.DB.prepare("SELECT title FROM seen").all();
  return new Set(results.map((r) => r.title));
}

export async function addSeen(env, titles, now) {
  if (!titles.length) return;
  await env.DB.batch(titles.map((t) => env.DB.prepare("INSERT OR IGNORE INTO seen (title, at) VALUES (?, ?)").bind(t, now.toISOString())));
}

// 題材の順番を1つ進めて、使う番号を返す
export async function nextTopicIndex(env) {
  await env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('topic_index', '0')").run();
  const r = await env.DB.prepare("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'topic_index' RETURNING value").first();
  return Number(r.value) - 1;
}

export async function expireOld(env, now, { pendingHours, queuedDays }) {
  const iso = (ms) => new Date(now.getTime() - ms).toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE drafts SET status = 'expired' WHERE status = 'pending' AND created_at < ?").bind(iso(pendingHours * 3600e3)),
    env.DB.prepare("UPDATE drafts SET status = 'expired' WHERE status = 'queued' AND created_at < ?").bind(iso(queuedDays * 86400e3)),
    // お試しモードで作った下書きは本番に持ち込まない（逆も同じ）
    env.DB.prepare(
      "UPDATE drafts SET status = 'expired', note = 'モードが切り替わったため無効' WHERE mode != ? AND status IN ('pending', 'queued', 'approved', 'failed')",
    ).bind(currentMode(env)),
  ]);
}

export async function cleanup(env, now) {
  const iso = (days) => new Date(now.getTime() - days * 86400e3).toISOString();
  const day = (days) => iso(days).slice(0, 10);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM drafts WHERE status IN ('posted', 'rejected', 'expired') AND created_at < ?").bind(iso(90)),
    env.DB.prepare("DELETE FROM seen WHERE at < ?").bind(iso(7)),
    env.DB.prepare("DELETE FROM slots WHERE day < ?").bind(day(30)),
    env.DB.prepare("DELETE FROM days WHERE day < ?").bind(day(90)),
  ]);
}
