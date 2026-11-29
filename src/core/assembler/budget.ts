const HAN = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF]/;

// 粗估，真正的图片 token 由服务商按模型与尺寸计费。
export const ESTIMATED_TOKENS_PER_IMAGE = 1024;

export function estimateTokens(text: string): number {
  let han = 0;
  let other = 0;
  for (const ch of text) {
    if (HAN.test(ch)) han += 1;
    else other += 1;
  }
  // 不同模型的分词方式不同；保守估计，仍不是模型实际 tokenizer 的精确值。
  return Math.ceil(han + other * 0.5);
}
