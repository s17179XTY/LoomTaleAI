import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('宿主页面内容安全策略', () => {
  it('禁止 iframe 导航联网，并限制消息图片发出请求', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    expect(html).toMatch(/frame-src\s+'none'/);
    expect(html).toMatch(/img-src\s+data:\s+blob:/);
  });
});
