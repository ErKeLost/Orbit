import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Companion } from "./Companion";
import "../index.css";

/**
 * Companion overlay 的入口。
 *
 * 这是一个**独立的透明 webview**：没有 store、没有 Pi 连接、没有快捷键。
 * 它只做两件事——把主窗口发来的 `orbit:companion-state` 画出来（环、球、
 * 字幕、确认药丸），以及把用户的点击作为 `orbit:companion-action` 发回去。
 * 窗口默认点击穿透，只有控件区域接收鼠标；这一切换在 Rust 侧按指针位置完成，
 * 这里只负责把控件区域的矩形报上去。
 */
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Companion />
  </StrictMode>,
);
