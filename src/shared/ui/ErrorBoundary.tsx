import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * A render error inside one surface must not blank the window.
 *
 * Without a boundary React unmounts the whole tree: the app turns black and the
 * in-memory workspace — open session, active project, drafts, panel — goes with
 * it, which reads to the user as "配置都没了". A provider can always hand back a
 * shape the UI did not expect (GitLab notes carry no commits, for one), so the
 * blast radius is capped here instead: the broken surface shows what failed and
 * offers a retry, everything around it keeps running.
 */
type Props = {
  children: ReactNode;
  /** Shown above the error message, e.g. "收件箱条目". */
  label?: string;
  /** Changing this clears the error — a new item deserves a clean attempt. */
  resetKey?: unknown;
};

type State = { error: Error | null; resetKey: unknown };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    if (props.resetKey !== state.resetKey) return { error: null, resetKey: props.resetKey };
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[orbit] surface crashed", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    // React.lazy caches a rejected import, so retrying the render alone can't recover it.
    const moduleLoadFailed = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css/i.test(error.message);
    return (
      <div role="alert" className="flex min-h-0 flex-1 flex-col items-start gap-2 overflow-y-auto overscroll-none px-6 py-5">
        <p className="text-ui font-medium text-ink-1">{this.props.label ?? "这块界面"}出错了</p>
        <p className="max-w-prose break-words font-mono text-xs leading-relaxed text-ink-3">{error.message || String(error)}</p>
        <button
          type="button"
          onClick={() => {
            if (moduleLoadFailed) window.location.reload();
            else this.setState({ error: null });
          }}
          className="mt-1 h-7 rounded-md border border-stroke px-2.5 text-xs text-ink-2 hover:bg-fill hover:text-ink-1"
        >
          {moduleLoadFailed ? "刷新界面" : "重试"}
        </button>
        <p className="text-2xs text-ink-3">其它面板不受影响，可以继续使用。</p>
      </div>
    );
  }
}
