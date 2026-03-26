/**
 * 密钥影响面：改一个密钥，会波及哪些地方。
 *
 * ## 为什么要有这个
 *
 * 密钥文件是**所有环境共享**的一份。这带来一个很舒服的性质：
 * 密码一改，所有环境跟着改，不用打补丁。
 *
 * 但也带来一个很疼的性质：**有些地方把密码抄在了别的地方**。
 *
 *     # Redis/dev
 *     REDIS_PASSWORD=@secret:REDIS_PASSWORD
 *
 *     # worker/prod
 *     WORKER_QUEUE_URL=redis://:明文密码@10.0.3.11:6379/1
 *
 * 第二行里那个密码，是抄进去的。密钥文件里的密码一改，
 * 第二行**不会跟着变** —— 它还指着老密码。
 * 结果是：worker 连不上 redis，而且**没有任何地方会报错说「你该更新这一行」**。
 *
 * 这个工具能查出来，因为它知道密钥的**历史值**
 * （`.mw/secrets-history/` 里每版记着变化过的密钥）。
 *
 * ## 三种关系，三种语气
 *
 *   · **引用**（`@secret:REF`）—— 正常。密码改了它自动跟着变。
 *   · **内嵌当前值**（连接串里是**现在的**密码）—— 现在能用，
 *     但脆得很：它不会跟着变。
 *   · **内嵌旧值**（连接串里是**过去**的密码）—— **已经坏了**。
 *     这是真正要报的东西。
 *
 * 三者的严重程度完全不同，所以界面上语气也完全不同：
 * 引用是平的，内嵌当前值是提醒，内嵌旧值是警报。
 *
 * 安全约束：只给**引用名**和**键名**，不给任何密码。
 * 「这个连接串里的密码过期了」这个结论要报出来，
 * 但报出来的是**哪一行**，不是**那个密码**。
 */

import fs from 'node:fs';
import path from 'node:path';
import { secretRefOf } from './env.js';

/** 密钥历史目录。 */
function secretHistoryDir(root) {
  return path.join(root, '.mw', 'secrets-history');
}

/**
 * 某个 ref 的**所有历史值**（含当前值）。
 *
 * 从 `.mw/secrets-history/` 里扫 —— 每个版本只记「自己这一版变化过的密钥」，
 * 所以把所有版本的值合起来，就是这个 ref 的完整生命史。
 *
 * @returns {{values:string[], current:string|undefined}}
 */
export function secretValueHistory(ctx, ref) {
  const { root, secrets } = ctx;
  const current = secrets ? safeGet(secrets, ref) : undefined;
  const values = new Set();
  if (current !== undefined && current !== '') values.add(current);

  const dir = secretHistoryDir(root);
  const files = [];
  try {
    for (const slug of fs.readdirSync(dir)) {
      for (const env of fs.readdirSync(path.join(dir, slug))) {
        const edir = path.join(dir, slug, env);
        let names;
        try { names = fs.readdirSync(edir); } catch { continue; }
        for (const f of names) {
          if (!f.endsWith('.json')) continue;
          files.push(path.join(edir, f));
        }
      }
    }
  } catch { /* 没有历史 */ }

  for (const file of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!data || typeof data !== 'object') continue;
    const v = data[ref];
    if (typeof v === 'string' && v) values.add(v);
  }

  return { values: [...values], current };
}

function safeGet(secrets, ref) {
  try { return secrets.get(ref); } catch { return undefined; }
}

/**
 * 变量值里**包含**某个密码吗？
 *
 * 不做简单的 `includes` —— 密码是 `abc123` 而值里是 `abc1234`，
 * 那不算包含。所以要求**两侧不是词字符**。
 */
function containsValue(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || !needle) return false;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return false;
    from = i + 1;
    const before = i > 0 ? haystack[i - 1] : undefined;
    const after = i + needle.length < haystack.length ? haystack[i + needle.length] : undefined;
    const word = (c) => c !== undefined && /[0-9A-Za-z]/.test(c);
    if (!word(before) && !word(after)) return true;
  }
}

/**
 * 一个密钥的影响面。
 *
 * @param {object} ctx { root, store, secrets }
 * @param {string} ref 密钥引用名
 */
export function analyzeSecret(ctx, ref) {
  const { store } = ctx;
  const { values, current } = secretValueHistory(ctx, ref);
  const oldValues = values.filter((v) => v !== current);

  const referenced = [];   // 正常引用 @secret:REF
  const embeddedNow = [];  // 内嵌当前密码
  const embeddedOld = [];  // 内嵌旧密码 —— 已经坏了

  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const place = {
          slug: c.slug, name: c.name, env, key: v.key,
          type: c.type || '',
        };
        if (secretRefOf(v.value) === ref) {
          referenced.push({ ...place, kind: 'reference' });
          continue;
        }
        // 不是引用 —— 看看值里有没有藏着密码
        if (secretRefOf(v.value)) continue;   // 引用别的密钥，不算
        const val = v.value;
        if (current !== undefined && containsValue(val, current)) {
          embeddedNow.push({ ...place, kind: 'embedded-current' });
          continue;
        }
        for (const old of oldValues) {
          if (containsValue(val, old)) {
            embeddedOld.push({ ...place, kind: 'embedded-old' });
            break;
          }
        }
      }
    }
  }

  return {
    ref,
    exists: current !== undefined,
    // 当前密码有多少个历史值 —— >0 说明轮换过
    rotations: oldValues.length,
    referenced,
    embeddedNow,
    embeddedOld,
    instances: [...new Set(referenced.map((p) => `${p.slug}::${p.env}`))].length,
    summary: {
      referenced: referenced.length,
      embeddedNow: embeddedNow.length,
      embeddedOld: embeddedOld.length,
      /** 需要动手改的地方 */
      actionNeeded: embeddedOld.length,
    },
  };
}

/**
 * 所有密钥的影响面 —— 只挑出**有问题**的。
 *
 * @param {object} ctx
 */
export function analyzeAllSecrets(ctx) {
  const { store } = ctx;
  const refs = new Set();
  for (const c of store.list()) {
    for (const env of c.envNames()) {
      for (const v of c.readEnv(env)) {
        const ref = secretRefOf(v.value);
        if (ref) refs.add(ref);
      }
    }
  }
  const list = [...refs].sort().map((ref) => analyzeSecret(ctx, ref));
  return {
    secrets: list,
    summary: {
      total: list.length,
      /** 轮换过、但有连接串还指着老密码 */
      stale: list.filter((s) => s.embeddedOld.length).length,
      /** 内嵌当前密码 —— 现在能用，但脆 */
      embedded: list.filter((s) => s.embeddedNow.length).length,
      rotated: list.filter((s) => s.rotations > 0).length,
    },
  };
}
