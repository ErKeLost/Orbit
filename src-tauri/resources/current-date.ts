/**
 * 今天的日期，作为 system prompt 里的一段 `<current_date>`。
 *
 * 模型不知道自己活在什么时候：训练数据有个截止日期，会话又可能开好几天。于是
 * 「最新的日本动漫」「今天有什么新闻」这类问题，它会拿训练数据里的年份去猜——猜
 * 错的那次，搜索 query 里带的是去年的数字，工具再准也搜不到。
 *
 * 所以每个 run 开始时把当地日期读一遍塞进 prompt（不是会话开始时读一次：一个跑过
 * 午夜的会话会一直以为昨天是今天）。
 *
 * 只写到「日期 + 星期 + 时区」，不写具体时刻：分钟级的时间戳会让每次请求的 system
 * prompt 都不一样，逐字命中的 prompt 缓存（DeepSeek/OpenAI 那套前缀缓存）就全废了，
 * 而日期一天只变一次。
 */

const WEEKDAY = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;

/** `Asia/Shanghai`、`+08:00`：判断「今天」到底按哪个时区算。 */
function zoneParts(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "longOffset",
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const offset = get("timeZoneName").replace(/^GMT/, "") || "+00:00";
  return { date: `${get("year")}-${get("month")}-${get("day")}`, clock: `${get("hour")}:${get("minute")}`, offset };
}

/**
 * 一段可以直接放进 `systemPromptOptions.sections.current_date` 的文字。
 *
 * `timeZone` 默认取进程所在时区（桌面端就是用户自己的）；测试里可以传死。
 */
export function currentDateSection(now: Date = new Date(), timeZone?: string): string {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const { date, clock, offset } = zoneParts(now, zone);
  // 星期按同一时区算：跨时区时 `now.getDay()` 会是另一天。
  const weekday = WEEKDAY[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? "";
  return [
    `今天是 ${date}（${weekday}），时区 ${zone}（UTC${offset}），当地现在 ${clock}。`,
    "回答「今天」「最新」「今年」这类问题时以此为准，不要用训练数据里的年份推断；需要时再用 web_search 查现在的事实。",
  ].join("\n");
}

/** 段落名。放在这里而不是散落在 gui-extension 里，测试和调用点共用同一个。 */
export const CURRENT_DATE_SECTION = "current_date";
