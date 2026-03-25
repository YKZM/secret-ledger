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
