import { dingtalkFiles, dingtalkImages, type DingtalkAttachment, type DingtalkImage, type DingtalkRecord } from "../../../lib/dingtalk";

/** 一条群消息带过来的东西：图片进模型输入，其它附件只给路径。 */
type InboundAttachments = {
  images?: DingtalkImage[];
  files?: DingtalkAttachment[];
  /** 会话提示里多出来的那几行（`[文件] <path>`）。 */
  lines: string[];
  notes: string[];
  notice: string;
};

const IMAGE_MARKER = "[图片]";
const FILE_MARKER = "[附件]";

/** 下载失败不该让整条 @ 处理不下去：记一条说明，照常起草。 */
const silent = () => undefined;

/**
 * 原消息（含被引用的那条）里的附件。
 *
 * 图片读成 base64 交给模型；文件和视频读不动，落盘后把绝对路径写进提示——和用户在
 * 输入框里挂一张文件卡片是同一件事（`[文件] <path>`），Pi 自己去读。两件互不影响：
 * 图片下载失败不影响文件，反之亦然。
 */
export async function loadInboundAttachments(record: DingtalkRecord): Promise<InboundAttachments | undefined> {
  const wantsImages = record.text.includes(IMAGE_MARKER) || record.quoted.includes(IMAGE_MARKER);
  const wantsFiles = record.text.includes(FILE_MARKER) || record.quoted.includes(FILE_MARKER);
  if (!wantsImages && !wantsFiles) return undefined;
  const [images, files] = await Promise.all([
    wantsImages ? dingtalkImages(record.id, record.draftRun).catch(silent) : undefined,
    wantsFiles ? dingtalkFiles(record.id, record.draftRun).catch(silent) : undefined,
  ]);
  const notes = [...(images?.notes ?? []), ...(files?.notes ?? [])];
  const lines = (files?.files ?? []).map((file) => `[文件] ${file.path}`);
  if (!images?.images.length && !lines.length) {
    // 什么都没拿到：说清楚是为什么，而不是让模型以为群里没带东西。
    throw new Error(notes.join("，") || "没有读到钉钉原消息的附件");
  }
  return {
    images: images?.images.length ? images.images : undefined,
    files: files?.files.length ? files.files : undefined,
    lines,
    notes: [
      ...(images?.images.length ? [`已加载 ${images.images.length} 张钉钉图片`] : []),
      ...(files?.files.length ? [`已加载 ${files.files.length} 份钉钉附件`] : []),
      ...notes,
    ],
    notice: notes.length ? "【附件】本轮只收到部分附件，请根据实际收到的内容作答，并说明缺失的附件。" : "",
  };
}

/** 提示里附件那一段：文件名用来称呼它，路径给 Pi 去读。 */
export function attachmentSection(files: readonly DingtalkAttachment[] | undefined): string {
  if (!files?.length) return "";
  const rows = files.map((file) => `- ${file.name}（${file.mimeType || "未知类型"}，${formatSize(file.size)}）：${file.path}`);
  return ["【钉钉附件】这些文件是群消息里带来的，已经存在本机，需要时按路径读取：", ...rows].join("\n");
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "大小未知";
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}
