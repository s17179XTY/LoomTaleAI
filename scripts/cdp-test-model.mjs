// Only used in disposable CDP profiles, never bundled into Classic.
const ID = 'classic-cdp-fixture';
const HOST = 'https://classic-cdp-fixture.invalid';
const plot = '走廊的灯亮起，窗外的风吹动树叶。她看了一眼远处，记录下刚刚发生的事。'.repeat(14);
const reply = '<plot>' + plot + '</plot>\n<details><summary>近期记忆</summary>玩家继续探索走廊。</details>\n' +
  '<p>👉选项：</p><p>A. 继续前进</p><p>B. 暂时停留</p>';

export async function installTestModel({ ws, send, evaluate }) {
  ws.addEventListener('message', async ({ data }) => {
    const event = JSON.parse(data);
    if (event.method !== 'Fetch.requestPaused') return;
    const { requestId, request } = event.params;
    const headers = [
      { name: 'Access-Control-Allow-Origin', value: '*' },
      { name: 'Access-Control-Allow-Headers', value: 'content-type' },
      { name: 'Access-Control-Allow-Methods', value: 'POST, OPTIONS' },
    ];
    try {
      if (request.method === 'OPTIONS') {
        await send('Fetch.fulfillRequest', { requestId, responseCode: 204, responseHeaders: headers });
        return;
      }
      const input = JSON.parse(request.postData ?? '{}');
      const prompt = input.messages?.length === 1 ? input.messages[0].content : '';
      const count = /^你在帮一个角色扮演应用整理长期记忆。下面有 (\d+) 段/.exec(prompt)?.[1];
      const text = count
        ? Array.from({ length: Number(count) }, (_, i) => `### ${i + 1}\n用户：玩家探索。\n叙事：继续前行。`).join('\n')
        : reply;
      if (!count) await new Promise((resolve) => setTimeout(resolve, 600));
      const body = 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\ndata: [DONE]\n\n';
      await send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [...headers, { name: 'Content-Type', value: 'text/event-stream' }],
        body: Buffer.from(body).toString('base64'),
      });
    } catch (err) {
      console.error('测试模型无法回应浏览器探针：', err);
    }
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: HOST + '/v1/chat/completions' }] });
  await evaluate(`(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('dsh-roleplay');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = database.transaction(['settings', 'providers', 'modelPresets'], 'readwrite');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        const settings = tx.objectStore('settings');
        const existing = settings.get('activeProviderId');
        existing.onsuccess = () => {
          const id = ${JSON.stringify(ID)};
          if (existing.result?.value && existing.result.value !== id) {
            reject(new Error('请使用独立的测试 profile，不覆盖真实服务商。'));
            return;
          }
          tx.objectStore('providers').put({
            id, label: 'CDP 测试端点', protocol: 'openai', baseUrl: ${JSON.stringify(HOST)},
            apiKey: '', extraHeaders: {}, createdAt: Date.now(),
          });
          tx.objectStore('modelPresets').put({
            id, providerId: id, model: 'cdp-fixture',
            params: { temperature: 1, topP: 1, presencePenalty: 0, frequencyPenalty: 0,
              maxTokens: 4096, contextLength: 128000, thinkingBudget: 0 },
            capabilities: { temperature: true, topP: true, presencePenalty: true, frequencyPenalty: true,
              maxTokens: true, contextLength: 128000, thinkingBudget: false, prefill: false, systemRole: false },
          });
          settings.put({ key: 'activeProviderId', value: id });
          settings.put({ key: 'activePresetId', value: id });
        };
      });
    } finally {
      database.close();
    }
  })()`);
}
