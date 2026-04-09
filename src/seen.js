/**
 * 「我上次看到哪儿了」。
 *
 * 用户真正的痛点不是「跟基线差多少」，而是：
 *
 *   「过了一段时间，我不知道它上一次更新的样子是什么。」
 *
 * 时间机器能回答「上周三整体长什么样」，但它要求你先**想起**是上周三。
 * 这里换了个记法：工具替用户记着**他上次看到哪儿了**，
 * 下次进来直接告诉他「自那以后改了这些」。
 *
 * 两个刻度：
 *   · 全局刻度 —— 「我上次整体看了一遍，是 11-29 18:40」
 *   · 单实例刻度 —— 「我上次看 redis/dev，是今天上午」
 *
 * 逐实例的刻度才是准的：你很可能是「昨天看了 redis，今天看了 mysql」，
 * 用全局时间会把一边算错。某个实例没打过卡 → 回退到全局刻度；
 * 连全局也没有 → 它不参与（「一直如此」不是「变了」）。
 *
 * 存在 `.mw/seen.json` —— 和历史一样在应用根下，不进 git。
 * 里面**只有时间戳和版本号**，没有任何配置内容。
 */

import fs from 'node:fs';
import path from 'node:path';

export class Seen {
  constructor(root) {
    this.dir = path.join(root, '.mw');
    this.file = path.join(this.dir, 'seen.json');
  }

  /**
   * 读打卡点。
   *
   * 文件坏了就当没打过卡 —— 打卡点只是给人看的便利，
   * 坏了不该让整个工具起不来。
   */
  read() {
    if (!fs.existsSync(this.file)) return { at: null, lanes: {} };
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        at: typeof data.at === 'string' ? data.at : null,
        lanes: (data.lanes && typeof data.lanes === 'object' && !Array.isArray(data.lanes))
          ? data.lanes : {},
      };
    } catch {
      return { at: null, lanes: {} };
    }
  }

  write(data) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* 有些文件系统不支持 chmod */ }
    return data;
  }

  /** 全局打卡：把此刻记下来。 */
  markAll(at) {
    const data = this.read();
    data.at = at;
    return this.write(data);
  }

  /** 单实例打卡。 */
  markLane(slug, env, at, versionId) {
    const data = this.read();
    data.lanes[`${slug}::${env}`] = { at, versionId: versionId || null };
    return this.write(data);
  }

  /** 忘掉所有打卡点。 */
  clear() {
    if (fs.existsSync(this.file)) fs.rmSync(this.file, { force: true });
    return { at: null, lanes: {} };
  }
}
