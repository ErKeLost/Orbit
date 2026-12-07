import { dingtalkImages, type DingtalkRecord } from "../../../lib/dingtalk";

export async function loadMessageImages(record: DingtalkRecord) {
  if (!record.text.includes("[图片]") && !record.quoted.includes("[图片]")) return undefined;
  const attachments = await dingtalkImages(record.id, record.draftRun);
  if (!attachments.images.length) {
    throw new Error(attachments.notes.join("，") || "没有读到钉钉原消息的图片");
  }
  return {
    images: attachments.images,
    notes: [`已加载 ${attachments.images.length} 张钉钉图片`, ...attachments.notes],
    notice: attachments.notes.length ? "【图片】本轮只收到部分附件，请根据实际收到的图片作答，并说明缺失的附件。" : "",
  };
}
