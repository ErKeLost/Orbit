import { useState } from "react";
import { Button } from "../../../shared/ui/controls";
import { toast } from "../../../shared/ui/toast";
import { useWorkspace } from "../../../lib/store";
import { IuiActionProvider } from "../action";
import { CATALOG, COMPONENT_CATEGORIES, catalogNames, type ComponentCategory } from "../catalog";
import { ANSWER_EXAMPLES, COMPONENT_EXAMPLES, type GalleryExample } from "./examples";
import { IntelligentUIBlock, IntelligentUIFence } from "../IntelligentUIBlock";
import { generateSpec } from "../spec";

/**
 * Intelligent UI 画廊（面板 `iui-gallery`，从「运行诊断」页进入）。
 *
 * 两件事：文章里的 7 个回答示例证明表达力够；目录里每个组件的最小用法证明零属性
 * 默认值好看。改了组件或目录，先来这里看一眼——这里的程序就是模型该写出来的样子。
 */
export function IntelligentUIGallery() {
  const [showSpec, setShowSpec] = useState(false);
  const categories = Object.keys(COMPONENT_CATEGORIES) as ComponentCategory[];
  return (
    <IuiActionProvider onPrompt={(prompt) => toast.info(`将发送给 Agent：${prompt}`)}>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex items-start gap-3 border-b border-line px-6 py-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold leading-tight text-ink-1">Intelligent UI 画廊</h1>
          <p className="mt-1.5 max-w-2xl text-ui leading-relaxed text-ink-3">
            模型在回答里写 ```ui 围栏时得到的东西。上面是 ChatGPT 文章里的例子，下面是目录里每个组件不带任何属性的样子。
          </p>
        </div>
        <div className="flex shrink-0 gap-2 pt-1">
          <Button variant="outline" onClick={() => setShowSpec(!showSpec)}>
            {showSpec ? "收起规范" : "模型规范"}
          </Button>
          <Button variant="ghost" onClick={() => useWorkspace.getState().set({ panel: "chat" })}>
            关闭
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-none px-6 py-6">
        {showSpec ? (
          <pre className="mb-8 max-h-[50vh] overflow-auto rounded-lg border border-line bg-surface-card p-4 font-mono text-2xs leading-5 text-ink-2 whitespace-pre-wrap">
            {generateSpec()}
          </pre>
        ) : null}

        <section className="mb-10">
          <h2 className="mb-3 text-sm font-semibold text-ink-1">回答示例</h2>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,440px),1fr))] gap-4">
            {ANSWER_EXAMPLES.map((example) => (
              <ExampleCard key={example.id} example={example} />
            ))}
          </div>
        </section>

        {categories.map((category) => (
          <section key={category} className="mb-10">
            <h2 className="mb-3 text-sm font-semibold text-ink-1">{COMPONENT_CATEGORIES[category]}</h2>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,360px),1fr))] gap-4">
              {catalogNames()
                .filter((name) => CATALOG[name].category === category)
                .map((name) => {
                  const spec = CATALOG[name];
                  const example = COMPONENT_EXAMPLES[name];
                  return (
                    <article key={name} className="min-w-0 rounded-lg border border-line bg-surface-card p-4">
                      <div className="mb-2 flex items-baseline gap-2">
                        <code className="font-mono text-xs text-accent-ink">{name}</code>
                        <span className="text-2xs text-ink-3">{spec.summary}</span>
                      </div>
                      <p className="m-0 mb-3 text-xs leading-5 text-ink-2">{spec.description}</p>
                      {example ? <IntelligentUIFence code={example} /> : null}
                    </article>
                  );
                })}
            </div>
          </section>
        ))}
      </div>
    </div>
    </IuiActionProvider>
  );
}

function ExampleCard({ example }: { example: GalleryExample }) {
  const [open, setOpen] = useState(false);
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-lg border border-line bg-surface-card p-4">
      <div>
        <h3 className="text-sm font-semibold text-ink-1">{example.title}</h3>
        <p className="m-0 mt-0.5 text-2xs text-ink-3">{example.note}</p>
      </div>
      <div className="rounded-md border border-line bg-background-base p-4">
        <IntelligentUIBlock source={example.source} />
      </div>
      <Button variant="ghost" size="sm" onClick={() => setOpen(!open)}>
        {open ? "收起源码" : "模型写的源码"}
      </Button>
      {open ? (
        <pre className="m-0 max-h-80 overflow-auto rounded-md border border-line bg-background-base p-3 font-mono text-2xs leading-5 text-ink-2 whitespace-pre-wrap">
          {example.source}
        </pre>
      ) : null}
    </article>
  );
}

export default IntelligentUIGallery;
