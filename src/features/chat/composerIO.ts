import { readImage } from "@tauri-apps/plugin-clipboard-manager";
import { open } from "@tauri-apps/plugin-dialog";
import type { ClipboardEvent } from "react";
import { base64ToBlob } from "../../lib/image-bytes";
import { encodeBlobToBase64, encodeClipboardImage } from "../../lib/image-encode";
import { invoke } from "../../lib/native";
import { IS_MAC } from "../../lib/platform";
import { report, transcribeAudio } from "../../lib/rpc";
import { generateText } from "../../lib/text-gen";
import { toast } from "../../shared/ui/toast";
import { updateComposerDraft } from "./composerDrafts";
import {
  attachmentNameFromPath,
  clipboardImageName,
  couldBeFileReference,
  imageAttachment,
  isImagePath,
  isLargePaste,
  MAX_PASTE_CHARS,
  pastedTextAttachment,
  pasteIntent,
  pasteTooLarge,
  prepareImageFiles,
  stripPastedSuffix,
  type Attachment,
  type ImageAttachment,
} from "./composerModel";

export const ALT_ENTER = IS_MAC ? "⌥Enter" : "Alt+Enter";

export type UpdateAttachments = (
  update: (current: readonly Attachment[]) => readonly Attachment[],
) => void;

async function prepareAttachments(files: Iterable<File>): Promise<Attachment[]> {
  const { images, errors } = await prepareImageFiles(
    Array.from(files, (file) => ({
      name: file.name,
      type: file.type,
      size: file.size,
      blob: file,
    })),
  );
  errors.forEach(report);
  return images.map(imageAttachment);
}

export function addPreparedAttachments(
  setAttachments: UpdateAttachments,
  files: Iterable<File>,
) {
  void prepareAttachments(files).then((next) => {
    if (next.length) setAttachments((current) => [...current, ...next]);
  });
}

export function addComposerFilePaths(
  setAttachments: UpdateAttachments,
  paths: string[],
) {
  if (!paths.length) return;
  void Promise.all(
    paths.map(async (path): Promise<Attachment> => {
      const name = attachmentNameFromPath(path);
      if (isImagePath(path)) {
        try {
          const file = await invoke<{
            name: string;
            data: string;
            mimeType: string;
          }>("read_file_attachment", { path });
          return {
            kind: "image",
            id: crypto.randomUUID(),
            name: file.name,
            mimeType: file.mimeType,
            blob: base64ToBlob(file.data, file.mimeType),
          };
        } catch {
          /* fall back to a path chip */
        }
      }
      return { kind: "file", id: crypto.randomUUID(), name, path };
    }),
  )
    .then((next) =>
      setAttachments((current) => {
        // 同一个文件拖两次 / 粘两次只应挂一张卡片；图片按内容区分不了，不去重。
        const taken = new Set(
          current.flatMap((item) => (item.kind === "file" ? [item.path] : [])),
        );
        return [
          ...current,
          ...next.filter(
            (item) => item.kind !== "file" || !taken.has(item.path),
          ),
        ];
      }),
    )
    .catch(report);
}

/**
 * 桌面端的「从磁盘选择」：系统对话框交回路径，`add` 再把图片读成字节、
 * 把视频 / PDF / zip 之类做成路径卡片。
 */
export async function pickFilesFromDisk(
  add: (paths: string[]) => void,
  title = "添加文件",
) {
  try {
    const selected = await open({ multiple: true, title, directory: false });
    if (!selected) return;
    add((Array.isArray(selected) ? selected : [selected]).filter(Boolean));
  } catch (error) {
    report(error);
  }
}

async function readClipboardImage(): Promise<ImageAttachment | null> {
  const image = await readImage();
  try {
    const [{ width, height }, rgba] = await Promise.all([
      image.size(),
      image.rgba(),
    ]);
    const { blob, mimeType } = await encodeClipboardImage({
      width,
      height,
      rgba,
    });
    // 超大截图会被编码器回退成 JPEG，附件的类型跟着字节走，而不是假定 PNG。
    return {
      kind: "image",
      id: crypto.randomUUID(),
      name: clipboardImageName(mimeType),
      mimeType,
      blob,
    };
  } finally {
    await image.close();
  }
}

async function nativeClipboardImage() {
  try {
    return await readClipboardImage();
  } catch {
    try {
      return await readClipboardImage();
    } catch {
      return null;
    }
  }
}

/** Shared clipboard paste handling for images, native file paths, and large text blocks. */
export async function handleComposerPaste(options: {
  event: ClipboardEvent<HTMLDivElement>;
  visible: boolean;
  field: HTMLTextAreaElement | null;
  desktop: boolean;
  draftKey: string;
  setAttachments: UpdateAttachments;
  addFilePaths: (paths: string[]) => void;
}) {
  const { event, visible, field, desktop, draftKey, setAttachments, addFilePaths } =
    options;
  if (!visible || event.defaultPrevented || event.target !== field) return;
  const files = Array.from(event.clipboardData?.files ?? []);
  const text =
    files.length === 0 ? (event.clipboardData?.getData("text/plain") ?? "") : "";
  // 只在没有文件时才读文本：有文件就是附件粘贴，文本是什么都不影响。
  const intent = pasteIntent({ files, text, desktop });
  if (intent.kind === "images") {
    event.preventDefault();
    addPreparedAttachments(setAttachments, intent.images);
    return;
  }
  // 视频 / PDF / zip：DOM 给了文件但没给路径，路径得问系统剪贴板。
  if (intent.kind === "files") {
    event.preventDefault();
    const paths = await invoke<string[]>("clipboard_file_paths").catch(
      () => [] as string[],
    );
    if (paths.length) {
      addFilePaths(paths);
      return;
    }
    // 拿不到路径（远程会话、权限），至少把图片的字节留下。
    const images = intent.files.filter((file) =>
      file.type.startsWith("image/"),
    );
    if (images.length) addPreparedAttachments(setAttachments, images);
    else toast.error("无法读取这个文件，请用 + 号从磁盘选择");
    return;
  }
  if (intent.kind === "native-clipboard") {
    event.preventDefault();
    const paths = await invoke<string[]>("clipboard_file_paths").catch(
      () => [] as string[],
    );
    if (paths.length) {
      addFilePaths(paths);
      return;
    }
    const image = await nativeClipboardImage();
    if (image) setAttachments((current) => [...current, image]);
    return;
  }
  // 大文本（>1000 字）不进 textarea，改成一张「粘贴的文本」卡片。
  if (pasteTooLarge(text)) {
    event.preventDefault();
    toast.error("粘贴内容太大了", {
      description: `上限 ${MAX_PASTE_CHARS.toLocaleString()} 字，请只粘需要的部分`,
    });
    return;
  }
  if (isLargePaste(text)) {
    event.preventDefault();
    setAttachments((current) => [...current, pastedTextAttachment(text)]);
    return;
  }
  // Finder 可能只在 DOM 上给出文件名。保留原生插入，确认有路径才换成附件。
  if (!desktop || !couldBeFileReference(text)) return;
  const paths = await invoke<string[]>("clipboard_file_paths").catch(
    () => [] as string[],
  );
  if (!paths.length) return;
  addFilePaths(paths);
  updateComposerDraft(draftKey, (draft) => ({
    ...draft,
    text: stripPastedSuffix(draft.text, text),
  }));
}

/** 语音输入：录音 → speech.json 配置的转写端点 → 文字追加进草稿。 */
export async function transcribeComposerRecording(blob: Blob): Promise<string> {
  try {
    const heard = await transcribeAudio(
      await encodeBlobToBase64(blob),
      blob.type || "audio/webm",
    );
    const { text: raw, noSpeech } = heard;
    if (noSpeech) {
      toast.warning("没听到你说话", {
        description:
          "点开后正常说一句话再点停止；仍然失败就检查系统麦克风输入设备",
        showTimestamp: false,
      });
      return "";
    }
    const cleaned = await generateText(
      [
        "Clean up a voice transcript. Reply with ONLY the cleaned text.",
        "Fix obvious recognition mistakes, drop filler, keep the user's meaning and language. Do not add anything they did not say.",
        "",
        raw,
      ].join("\n"),
    ).catch(() => null);
    return (cleaned || raw).trim();
  } catch (error) {
    report(error);
    toast.warning("语音转写失败", {
      description: error instanceof Error ? error.message : String(error),
    });
    return "";
  }
}
