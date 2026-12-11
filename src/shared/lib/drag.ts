

export function setGrabbing(on: boolean) {
  document.body.style.cursor = on ? "grabbing" : "";
}

/**
 * `(id) => handler` 工厂包一层：同一个 id 永远拿到同一个函数引用。
 *
 * 拖拽把手是 `onPaneDragStart={onPaneDragStart(panelId)}` 这样现调现取的，每次渲染
 * 都是个新闭包，memo 过的面板（终端船坞、浏览器栏……）就被它打破了。拖拽期间壳层
 * 只需要重画落点提示和透明度，内容不该跟着跑一遍。
 */
export function stableHandlerFor<A extends string, R>(make: (arg: A) => R): (arg: A) => R {
  const cache = new Map<A, R>();
  return (arg) => {
    let handler = cache.get(arg);
    if (handler === undefined) {
      handler = make(arg);
      cache.set(arg, handler);
    }
    return handler;
  };
}

/** Block native text selection for the duration of a reorder gesture. */
export function suppressTextSelection() {
  const onSelectStart = (event: Event) => {
    event.preventDefault();
  };
  window.addEventListener("selectstart", onSelectStart);
  document.documentElement.classList.add("is-reordering");
  window.getSelection()?.removeAllRanges();
  return () => {
    window.removeEventListener("selectstart", onSelectStart);
    document.documentElement.classList.remove("is-reordering");
    window.getSelection()?.removeAllRanges();
  };
}
