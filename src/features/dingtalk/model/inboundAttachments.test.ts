import { beforeEach, describe, expect, test, vi } from "vitest";
import type { DingtalkAttachment, DingtalkRecord } from "../../../lib/dingtalk";
import { attachmentSection, loadInboundAttachments } from "./inboundAttachments";

const rpc = vi.hoisted(() => ({ dingtalkImages: vi.fn(), dingtalkFiles: vi.fn() }));
vi.mock("../../../lib/dingtalk", () => rpc);

const record = (text: string, quoted = ""): DingtalkRecord => ({
  id: "record-1", eventKey: "e", messageId: "m1", conversationId: "cid", title: "后端组", sender: "张三", senderId: "u1",
  text, quoted, draftRun: "run-1", createdAt: 0, receivedAt: 0, status: "running", bindingId: "b", cwd: "/repo", sessionPath: "",
  draft: "", confidence: null, needsHuman: false, reply: "", sentAt: null, auto: false, attempts: 0, notes: [], error: "",
});

const attachment = (name: string): DingtalkAttachment => ({ name, path: `/data/dingtalk/attachments/record-1/${name}`, mimeType: "application/pdf", size: 2048 });

beforeEach(() => {
  rpc.dingtalkImages.mockReset();
  rpc.dingtalkFiles.mockReset();
});

describe("inbound attachments", () => {
  test("asks nothing when the message has no attachment markers", async () => {
    await expect(loadInboundAttachments(record("登录接口 500 了"))).resolves.toBeUndefined();
    expect(rpc.dingtalkImages).not.toHaveBeenCalled();
    expect(rpc.dingtalkFiles).not.toHaveBeenCalled();
  });

  test("keeps images as model input and hands files over by path", async () => {
    rpc.dingtalkImages.mockResolvedValue({ images: [{ type: "image", data: "AAA", mimeType: "image/png" }], notes: [] });
    rpc.dingtalkFiles.mockResolvedValue({ files: [attachment("报告.pdf")], notes: [] });
    const result = await loadInboundAttachments(record("[图片] 和 [附件] 一起看"));
    expect(result?.images).toHaveLength(1);
    expect(result?.lines).toEqual(["[文件] /data/dingtalk/attachments/record-1/报告.pdf"]);
    expect(result?.notes).toEqual(["已加载 1 张钉钉图片", "已加载 1 份钉钉附件"]);
    expect(result?.notice).toBe("");
  });

  test("a quoted attachment counts, and one side failing leaves the other alone", async () => {
    rpc.dingtalkFiles.mockResolvedValue({ files: [attachment("日志.txt")], notes: ["另一份过期了"] });
    const result = await loadInboundAttachments(record("看看这个", "原件 [附件]"));
    expect(rpc.dingtalkImages).not.toHaveBeenCalled();
    expect(result?.files?.map((file) => file.name)).toEqual(["日志.txt"]);
    expect(result?.notes).toEqual(["已加载 1 份钉钉附件", "另一份过期了"]);
    expect(result?.notice).toContain("只收到部分附件");

    rpc.dingtalkFiles.mockRejectedValue(new Error("钉钉附件下载失败或已过期"));
    await expect(loadInboundAttachments(record("[附件]"))).rejects.toThrow("没有读到钉钉原消息的附件");
  });

  test("a partial failure is reported to the model instead of being silently dropped", async () => {
    rpc.dingtalkFiles.mockResolvedValue({ files: [], notes: ["钉钉附件下载失败或已过期"] });
    await expect(loadInboundAttachments(record("[附件]"))).rejects.toThrow("钉钉附件下载失败或已过期");
  });

  test("the prompt section names every file, its type, its size and its path", () => {
    expect(attachmentSection(undefined)).toBe("");
    const section = attachmentSection([attachment("报告.pdf"), { name: "录屏.mp4", path: "/tmp/录屏.mp4", mimeType: "video/mp4", size: 3 * 1024 * 1024 }]);
    expect(section.split("\n")).toEqual([
      "【钉钉附件】这些文件是群消息里带来的，已经存在本机，需要时按路径读取：",
      "- 报告.pdf（application/pdf，2KB）：/data/dingtalk/attachments/record-1/报告.pdf",
      "- 录屏.mp4（video/mp4，3.0MB）：/tmp/录屏.mp4",
    ]);
  });
});
