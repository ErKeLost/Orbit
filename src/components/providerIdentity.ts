/**
 * Provider id 归一：别名 + 渠道后缀剥离。
 *
 * 会话、模型目录、用量报表各自记着自己那一套 provider id：`kimi-coding`、`kimi`、
 * `moonshot`、`moonshotai` 是同一家；`zai-coding-cn` 和 `zhipu` 也是。这里只负责把 id
 * 折成同一个键，不关心那个键有没有品牌标记——标记表留在 `ProviderLogo.tsx`（它拖着一堆
 * SVG 组件，不能被非组件模块 import）。用量页用同一个函数给渠道起名，免得同一个渠道
 * 在两个页面叫不同的名字。
 */

const providerAliases: Record<string, string> = {

  anthropicclaude: "anthropic",
  claude: "anthropic",
  openaiapi: "openai",
  chatgpt: "openai",
  googleai: "google",
  geminiai: "google",
  vertexai: "google",
  googlevertex: "google",
  // Pi 的 Google AI Ultra 订阅通道（google-ai-ultra）。
  googleaiultra: "google",
  azureopenai: "azure",
  amazonbedrock: "bedrock",
  awsbedrock: "bedrock",
  aws: "bedrock",
  togetherai: "together",
  deepseekapi: "deepseek",
  bigmodel: "zhipu",
  zhipuai: "zhipu",
  // Pi 内建的 GLM Coding Plan 通道（zai / zai-coding-cn）也是智谱的模型。
  zai: "zhipu",
  zaicoding: "zhipu",
  zaicodingcn: "zhipu",
  zaicodingglobal: "zhipu",
  智谱: "zhipu",
  glm: "zhipu",
  alibabadashscope: "bailian",
  dashscope: "bailian",
  阿里云: "bailian",
  aliyun: "bailian",
  siliconflow: "siliconcloud",
  硅基流动: "siliconcloud",
  vercelaigateway: "vercel",
  volcengine: "volcengine",
  火山引擎: "volcengine",
  arkcode: "volcengine",
  doubaoapi: "doubao",
  moonshotai: "moonshot",
  kimi: "moonshot",
  mistralai: "mistral",
  grok: "xai",
  fireworksai: "fireworks",
  perplexityai: "perplexity",
  nvidianim: "nvidia",
  tongyi: "qwen",
  qwenapi: "qwen",
  copilot: "githubcopilot",
  githubcopilotapi: "githubcopilot",
  ghubcopilot: "githubcopilot",
  // opencode 的 id 也常写成一个单词，统一归到 OpenCode 的官方标记。
  opencodeai: "opencode",
  uniapp: "dcloud",
  unicloud: "dcloud",
  数字天堂: "dcloud",
};
/** 渠道后缀：先试长的，避免 `codingplan` 被 `plan` 截成半个单词。 */
const providerSuffixes = ["subscriptionplan", "codingplan", "subscription", "coding", "plan"];

/**
 * 把 provider id 归一：小写、剥掉分隔符、查别名，再逐层剥掉渠道后缀。
 * `known` 是有品牌标记的键的集合，用来判断剥到哪一层算命中；全部返回 null。
 */
export function normalizeProviderId(value: string, known: (key: string) => boolean): string | null {
  let key = value.toLowerCase().replace(/[\s._\-/()]+/g, "");
  for (let depth = 0; depth < 4 && key; depth += 1) {
    const aliased = providerAliases[key] ?? key;
    if (known(aliased)) return aliased;
    const suffix = providerSuffixes.find(item => key.length > item.length && key.endsWith(item));
    if (!suffix) return null;
    key = key.slice(0, -suffix.length);
  }
  return null;
}

/**
 * 只做别名归一，不要求有品牌标记：`xai-coding` → `xai`，`github-copilot` → `githubcopilot`。
 * 用量页拿它查渠道显示名。
 */
export function aliasProviderId(value: string): string {
  let key = value.toLowerCase().replace(/[\s._\-/()]+/g, "");
  for (let depth = 0; depth < 4 && key; depth += 1) {
    const aliased = providerAliases[key];
    if (aliased) return aliased;
    const suffix = providerSuffixes.find(item => key.length > item.length && key.endsWith(item));
    if (!suffix) return key;
    key = key.slice(0, -suffix.length);
  }
  return key;
}
