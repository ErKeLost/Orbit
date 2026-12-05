import { useSyncExternalStore, type ComponentType } from "react";
import { Brain } from "lucide-react";
import type { ModelIconEntry } from "./modelIconCatalog";

/**
 * Model marks for the composer, the picker and the provider catalogue.
 *
 * The table and the SVG marks come from `@lobehub/icons` — but not through its barrel.
 * `import { ModelIcon } from "@lobehub/icons"` evaluates every provider's `index.js`, and
 * each of those drags in Avatar/Combine/Text: the `antd-style` theme runtime,
 * `@ant-design/cssinjs`, `@rc-component/*`. Measured: a 1.9 MB / 1,065-module chunk and
 * ~300 ms of main thread for 14px logos. `scripts/sync-model-icons.mjs` copies the same
 * 103-entry table bound to the pure-SVG `components/Color|Mono` files instead (no antd),
 * with identical first-match semantics; see `ProviderLogo.tsx` for the provider marks.
 *
 * The result is still loaded after first paint: the first `ModelLogo` sits on the boot
 * composer, and the marks are decoration. A same-sized blank holds the slot until it lands.
 */
type ModelIconComponent = ComponentType<{ size?: number }>;

let catalog: ModelIconEntry[] | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** 首个 `ModelLogo` 挂在首屏 composer 上；空闲时再取，槽位继续用占位尺寸顶着。 */
const whenIdle: (run: () => void) => void = typeof requestIdleCallback === "function"
  ? (run) => { requestIdleCallback(run, { timeout: 2000 }); }
  : (run) => { setTimeout(run, 300); };

function load() {
  if (catalog || loading) return;
  loading = new Promise<void>((resolve) => {
    whenIdle(() => {
      void import("./modelIconCatalog").then((mod) => {
        catalog = mod.modelIconCatalog;
        for (const listener of listeners) listener();
        resolve();
      }, (error) => {
        // 图标是装饰：加载失败就让槽位继续空着，不影响任何交互。
        console.warn("[icons] 模型图标加载失败", error);
        loading = null;
        resolve();
      });
    });
  });
}

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  load();
  return () => {
    listeners.delete(onChange);
  };
}

const snapshot = () => catalog;

/** `ModelIcon` 的匹配规则：小写模型 id 上做大小写不敏感的正则，第一条命中为准。 */
export function matchModelIcon(table: ModelIconEntry[], modelId: string): ModelIconEntry | undefined {
  const model = modelId.toLowerCase();
  return table.find((entry) => entry.pattern.test(model));
}

export function ModelLogo({ modelId, size = 18 }: { modelId: string; size?: number }) {
  const table = useSyncExternalStore(subscribe, snapshot, snapshot);
  const entry = table ? matchModelIcon(table, modelId) : undefined;
  const Icon: ModelIconComponent | undefined = entry?.Icon;
  return (
    <span className="model-logo inline-grid shrink-0 place-items-center" style={{ width: size, height: size }} aria-hidden="true">
      {!table ? null : Icon ? <Icon size={size} {...entry?.props} /> : <Brain size={size} strokeWidth={1.75} className="text-ink-3" />}
    </span>
  );
}

export function ModelModalities({ values, className = "" }: { values?: string[]; className?: string }) {
  if (!values) return <span className={`model-modalities model-modalities-empty ${className}`}>接口未返回</span>;
  if (values.length === 0) return <span className={`model-modalities model-modalities-empty ${className}`}>接口返回空数组</span>;
  return (
    <span className={`model-modalities ${className}`}>
      {values.map((value) => (
        <span className="model-modality" key={value}>{value}</span>
      ))}
    </span>
  );
}
