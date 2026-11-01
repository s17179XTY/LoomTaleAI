import uiHtml from '../../assets/cards/fengyue-demo/ui.html?raw';
import { seedDemoCard } from './seed';
import { emptyCardJson, DEFAULT_MEMORY, type DshCardJson } from '../cards/spec';
import type { CardPackage } from '../cards/package';
import { BUILTIN_COVER_SVG } from '../cards/builtinCover';

export const CARD_PAGE_ENTRY = 'ui/index.html';

export function seedPackage(): CardPackage {
  const demo = seedDemoCard();
  const json: DshCardJson = {
    ...emptyCardJson(demo.record.name),
    id: demo.record.id,
    author: demo.record.author,
    version: demo.record.version,
    description: demo.record.description,
    tags: demo.record.tags,
    prompts: { ...demo.prompts },
    // 主人公设定 / 前情提要 / 初始剧情 / 开场白 全部由互动页里的【初始信息设定】决定
    persona: { name: '{{user}}', gender: '', intro: '' },
    scenario: '',
    firstMessage: '',
    mesExample: '',
    worldbook: 'worldbook.json',
    memory: { ...DEFAULT_MEMORY, ...demo.memory },
    ui: { entry: CARD_PAGE_ENTRY, autoOpen: true },
    cover: 'assets/cover.svg',
  };

  const texts: CardPackage['texts'] = [
    { path: 'worldbook.json', text: JSON.stringify({ version: 1, entries: demo.worldbook }, null, 2) },
    { path: CARD_PAGE_ENTRY, text: uiHtml },
  ];

  const assets: CardPackage['assets'] = [{
    path: 'assets/cover.svg',
    mime: 'image/svg+xml',
    bytes: new TextEncoder().encode(BUILTIN_COVER_SVG),
  }];

  return { json, texts, assets };
}
