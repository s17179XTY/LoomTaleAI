import type { RegexScriptRecord } from '../storage/types';
import type { RegexScriptJson } from './spec';
import { RE2JS } from 're2js';

export interface RegexRule {
  pattern: string;
  flags: string;
  replacement: string;
  enabled: boolean;
  order: number;
  name: string;
  target: 'display' | 'prompt';
}

export function fromRecord(r: RegexScriptRecord): RegexRule {
  return { pattern: r.pattern, flags: r.flags, replacement: r.replacement, enabled: r.enabled, order: r.order, name: r.name, target: r.target };
}

export function fromCardJson(r: RegexScriptJson): RegexRule {
  return { pattern: r.pattern, flags: r.flags, replacement: r.replacement, enabled: r.enabled, order: r.order, name: r.name, target: r.target };
}

export function applyRegexRules(text: string, rules: RegexRule[]): string {
  return applyRegexRulesWithWarnings(text, rules).text;
}

/** 卡片规则不能在主线程执行可能发生灾难性回溯的原生 RegExp。 */
export function applyRegexRulesWithWarnings(text: string, rules: RegexRule[]): { text: string; skipped: number } {
  const ordered = rules.filter((r) => r.enabled && r.pattern).sort((a, b) => a.order - b.order);
  let out = text;
  let skipped = 0;
  let work = 0;
  for (const [index, rule] of ordered.entries()) {
    if (index >= 32) { skipped += 1; continue; }
    try {
      // 限制编译、匹配和替换的资源；不支持前瞻、反向引用及粘性匹配。
      if (rule.pattern.length > 256 || rule.replacement.length > 256 || /[^gimsu]/.test(rule.flags)
          || /\$(?:'|`)/.test(rule.replacement)) throw new Error('unsupported');
      const repetitions = [...rule.pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)];
      if (repetitions.length > 2 || repetitions.some((m) => Number(m[1]) > 64 || (m[2] && Number(m[2]) > 64))) {
        throw new Error('pattern too large');
      }
      let flags = 0;
      if (rule.flags.includes('i')) flags |= RE2JS.CASE_INSENSITIVE;
      if (rule.flags.includes('m')) flags |= RE2JS.MULTILINE;
      if (rule.flags.includes('s')) flags |= RE2JS.DOTALL;
      const re = RE2JS.compile(RE2JS.translateRegExp(rule.pattern), flags);
      const cost = re.programSize() * Math.max(1, out.length);
      // 保守估计最坏输出，避免大量替换或捕获分组制造巨型字符串。
      if (re.programSize() > 1000 || work + cost > 5_000_000
          || (out.length + 1) * (rule.replacement.length + 1) > 2_000_000) throw new Error('limit');
      work += cost;
      out = re.matcher(out).replaceAll(rule.replacement);
    } catch {
      skipped += 1;
    }
  }
  return { text: out, skipped };
}

/**
 * 只剥掉模型的思考噪音（`<!-- -->` 注释）。
 *
 * **不再剥「记忆」区块**：以前会把历史消息里的 `<details>近期记忆/永久记忆</details>` 整个删掉，
 * 一旦解析失败（模型格式写歪）那段摘要就再也不会进提示词 —— 信息凭空消失。
 * 新版窗口内的原文一律保留（记忆块本身就是上下文的一部分），窗口外的内容由摘要库接管。
 */
export function stripThink(raw: string): string {
  return raw.replace(/<!--([\s\S]*?)-->/g, '').trim();
}

/** @deprecated 旧名。只剥注释，不再剥记忆块；新代码请用 stripThink */
export function stripMemoryAndThink(raw: string): string {
  return stripThink(raw);
}

