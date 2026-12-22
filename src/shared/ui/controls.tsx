import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { Popover } from "./Popover";
import { Check, ChevronDown, ChevronRight } from "./icons";

/**
 * Orbit's control vocabulary, lifted verbatim from its Settings and
 * composer surfaces so every Orbit form reads the same as Orbit's.
 */

export function Toggle({
  label,
  on,
  onChange,
  disabled = false,
}: {
  label: string;
  on: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={on}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-not-allowed disabled:opacity-40 ${
        on ? "bg-accent hover:brightness-95 dark:hover:brightness-110" : "bg-fill-strong hover:bg-hover-strong"
      }`}
    >
      <span
        className={`absolute top-0.5 size-4 rounded-full bg-white shadow-xs transition-[left] duration-150 ease-[var(--ease)] ${
          on ? "left-4.5" : "left-0.5"
        }`}
      />
    </button>
  );
}

type ButtonProps = Omit<ComponentPropsWithRef<"button">, "className"> & {
  danger?: boolean;
  className?: string;
};

/** Orbit `SecondaryButton`. */
export function SecondaryButton({ danger = false, type = "button", className = "", children, ...props }: ButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={`flex shrink-0 items-center gap-1.5 rounded-sm border border-line bg-surface-card/70 px-2.5 py-1 text-xs transition-[background-color,border-color,color] duration-150 ${
        danger
          ? "text-negative hover:border-negative/35 hover:bg-negative/10 active:bg-negative/15"
          : "text-ink-2 hover:border-hover-line hover:bg-hover hover:text-ink-1 active:bg-hover-strong"
      } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-default disabled:opacity-40 disabled:hover:border-line disabled:hover:bg-surface-card/70 ${className}`}
    >
      {children}
    </button>
  );
}

/** The filled action Orbit uses for a primary choice in a card. */
export function PrimaryButton({ type = "button", className = "", danger = false, children, ...props }: ButtonProps) {
  return (
    <button
      {...props}
      type={type}
      className={`inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-sm px-3 text-xs font-medium transition-[background-color,opacity,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring active:scale-[0.98] disabled:cursor-default disabled:opacity-40 disabled:active:scale-100 ${
        danger ? "bg-negative text-on-status hover:opacity-90" : "bg-ink-1 text-surface-canvas hover:opacity-90"
      } ${className}`}
    >
      {children}
    </button>
  );
}

type ActionButtonVariant = "default" | "outline" | "secondary" | "ghost" | "destructive" | "link";

const ACTION_BUTTON: Record<ActionButtonVariant, string> = {
  default: "bg-ink-1 text-surface-canvas hover:opacity-90 active:scale-[0.98]",
  secondary: "border border-line bg-surface-card/70 text-ink-2 hover:border-hover-line hover:bg-hover hover:text-ink-1 active:bg-hover-strong",
  outline: "border border-line bg-surface-card/70 text-ink-2 hover:border-hover-line hover:bg-hover hover:text-ink-1 active:bg-hover-strong",
  ghost: "text-ink-2 hover:bg-hover hover:text-ink-1 active:bg-hover-strong",
  destructive: "border border-line text-negative hover:border-negative/35 hover:bg-negative/10 active:bg-negative/15",
  link: "text-accent-ink/90 hover:text-accent-ink hover:underline",
};

type ActionButtonProps = Omit<ComponentPropsWithRef<"button">, "className"> & {
  className?: string;
  variant?: ActionButtonVariant;
  /** `icon` and `icon-*` collapse the button to a square, like `IconButton`. */
  size?: string;
};

/**
 * Orbit's general action button. `SecondaryButton` / `PrimaryButton` keep their
 * settings-row shape; this one takes the tone as a prop because panels switch
 * between the six between rows.
 */
export function Button({ type = "button", title, className = "", variant, size, children, ...props }: ActionButtonProps) {
  const inferred = variant ?? (className.includes("secondary") ? "secondary" : className.includes("primary") ? "default" : "ghost");
  const iconOnly = size?.startsWith("icon") || className.includes("icon-button");
  return (
    <button
      {...props}
      type={type}
      title={title}
      aria-label={props["aria-label"] ?? title}
      data-slot="button"
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color,opacity,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:cursor-default disabled:opacity-40 disabled:active:scale-100 [&_svg]:size-3.5 ${
        iconOnly ? "size-7 p-0" : "h-7 px-2.5"
      } ${ACTION_BUTTON[inferred]} ${className}`}
    >
      {children}
    </button>
  );
}

/** Square ghost icon button (TitleBar `IconButton`). */
export function IconButton({
  label,
  active,
  disabled,
  onClick,
  children,
  className = "",
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      aria-disabled={disabled}
      data-tauri-drag-region="false"
      onClick={() => {
        if (!disabled) onClick?.();
      }}
      className={`grid size-7 shrink-0 place-items-center rounded-sm transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring ${
        disabled
          ? "text-ink-3/60"
          : active
            ? "bg-active text-ink-1 hover:bg-hover-strong"
            : "text-ink-3 hover:bg-hover hover:text-ink-1 active:bg-hover-strong"
      } ${className}`}
    >
      {children}
    </button>
  );
}

/** Bordered text field used across Orbit Settings. */
export function TextField({
  className = "",
  wide = false,
  ...props
}: Omit<ComponentPropsWithRef<"input">, "className"> & { className?: string; wide?: boolean }) {
  return (
    <label
      className={`flex h-7.5 ${wide ? "w-full" : "w-52"} max-w-full shrink-0 items-center rounded-sm border border-line bg-surface-card/70 px-2.5 transition-[border-color,box-shadow,background-color] duration-150 hover:border-hover-line focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15 ${className}`}
    >
      <input
        spellCheck={false}
        {...props}
        className="min-w-0 flex-1 bg-transparent text-xs text-ink-1 outline-none placeholder:text-ink-3 disabled:opacity-50"
      />
    </label>
  );
}

/** Bare single-line field. `TextField` is the same field wrapped in a label box. */
export function Input({ className = "", ...props }: Omit<ComponentPropsWithRef<"input">, "className"> & { className?: string }) {
  return (
    <input
      spellCheck={false}
      {...props}
      data-slot="input"
      className={`h-7.5 w-full min-w-0 rounded-sm border border-line bg-surface-card/70 px-2.5 text-xs text-ink-1 outline-none transition-[border-color,box-shadow,background-color] duration-150 placeholder:text-ink-3 hover:border-hover-line focus:border-accent/60 focus:ring-2 focus:ring-accent/15 disabled:opacity-50 ${className}`}
    />
  );
}

export function TextArea({
  className = "",
  ...props
}: Omit<ComponentPropsWithRef<"textarea">, "className"> & { className?: string }) {
  return (
    <textarea
      spellCheck={false}
      {...props}
      className={`w-full resize-y rounded-sm border border-line bg-surface-card/70 px-2.5 py-1.5 font-sans text-xs leading-5 text-ink-1 outline-none transition-[border-color,box-shadow,background-color] duration-150 placeholder:text-ink-3 hover:border-hover-line focus:border-accent/60 focus:ring-2 focus:ring-accent/15 ${className}`}
    />
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-grid max-w-full shrink-0 gap-0.5 rounded-control border border-line bg-fill-weak p-0.5 text-xs"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={`min-w-0 rounded-sm px-2.5 py-1 transition-[background-color,color,box-shadow] duration-150 ${
            value === option.value
              ? "bg-surface-card font-medium text-ink-1 shadow-card"
              : "text-ink-3 hover:bg-hover/60 hover:text-ink-1"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Slider({
  label,
  value,
  display,
  min,
  max,
  step = 1,
  onChange,
  disabled = false,
  layout = "inline",
}: {
  label: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  layout?: "inline" | "stacked";
}) {
  const stacked = layout === "stacked";
  return (
    <label className={`${stacked ? "grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-2" : "flex w-56 max-w-full items-center gap-3"} ${disabled ? "opacity-40" : ""}`}>
      {stacked ? <span className="text-xs font-medium text-ink-2">{label}</span> : null}
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        aria-valuetext={display}
        disabled={disabled}
        className={`sidebar-opacity-slider min-w-0 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-4 focus-visible:ring-offset-background-base disabled:cursor-not-allowed ${stacked ? "col-span-2 row-start-2 my-1 w-full" : "flex-1"}`}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <span aria-hidden="true" className={`whitespace-nowrap text-right text-xs tabular-nums text-ink-1 ${stacked ? "col-start-2 row-start-1" : "min-w-10 shrink-0"}`}>{display}</span>
    </label>
  );
}

type SelectOption = { value: string; label: ReactNode; icon?: ReactNode; description?: string; disabled?: boolean };

/** Orbit Settings `Select`: a trigger plus a Popover listbox. */
export function Select({
  label,
  value,
  options,
  onChange,
  disabled = false,
  width = 280,
  className = "max-w-52",
  variant = "field",
  title,
}: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  width?: number;
  className?: string;
  variant?: "field" | "compact";
  title?: string;
}) {
  const compact = variant === "compact";
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const activeOption = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const selected = options.find((option) => option.value === value);

  useEffect(() => {
    if (open) setActive(Math.max(0, options.findIndex((option) => option.value === value)));
  }, [open, value, options]);

  useEffect(() => {
    if (open) activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  const pick = (next: string) => {
    if (options.find((option) => option.value === next)?.disabled) return;
    onChange(next);
    setOpen(false);
    trigger.current?.focus();
  };

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setActive((i) => Math.min(options.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (e.key === "Enter") { e.preventDefault(); const option = options[active]; if (option) pick(option.value); }
  };

  return (
    <div ref={root} className={`relative ${className}`}>
      <button
        type="button"
        ref={trigger}
        disabled={disabled}
        title={title}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex w-full items-center justify-between gap-2 rounded-sm text-left text-xs text-ink-1 transition-[background-color,border-color,color] duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
          compact
            ? "h-6.5 bg-transparent px-2 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring aria-expanded:bg-active"
            : "h-7.5 border border-line bg-surface-card/70 px-2.5 outline-none hover:border-hover-line hover:bg-hover aria-expanded:border-hover-line"
        }`}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {selected?.icon ? <span className="grid size-4 shrink-0 place-items-center">{selected.icon}</span> : null}
          <span className="min-w-0 truncate">{selected ? selected.label : value}</span>
        </span>
        <ChevronDown className={`size-3.5 shrink-0 text-ink-3 transition-transform ${open ? "rotate-180" : ""}`} strokeWidth={1.75} />
      </button>
      {open ? (
        <Popover
          anchor={root}
          side={compact ? "top" : "bottom"}
          align={compact ? "start" : "end"}
          width={width}
          maxHeight={320}
          autoFocus
          onDismiss={(reason) => {
            setOpen(false);
            if (reason === "escape") trigger.current?.focus();
          }}
          id={listId}
          role="listbox"
          aria-label={label}
          aria-activedescendant={options[active] ? `${listId}-opt-${active}` : undefined}
          tabIndex={-1}
          onKeyDown={onMenuKey}
          className="overflow-y-auto overscroll-contain p-1.5"
        >
          {options.map((option, index) => {
            const isSelected = option.value === value;
            const highlighted = index === active;
            return (
              <button
                key={option.value}
                ref={highlighted ? activeOption : undefined}
                type="button"
                id={`${listId}-opt-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={isSelected}
                disabled={option.disabled}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(option.value)}
                className={`flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-xs transition-colors duration-120 disabled:opacity-40 ${
                  highlighted || isSelected ? "bg-active text-ink-1" : "text-ink-1 hover:bg-hover"
                }`}
              >
                {option.icon ? <span className="grid size-4 shrink-0 place-items-center">{option.icon}</span> : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{option.label}</span>
                  {option.description ? (
                    <span title={option.description} className="block truncate text-2xs text-ink-3">{option.description}</span>
                  ) : null}
                </span>
                {isSelected ? <Check className="size-3.5 shrink-0" strokeWidth={2.25} /> : null}
              </button>
            );
          })}
        </Popover>
      ) : null}
    </div>
  );
}

/** A menu row inside a Popover (Orbit's project/plus menus). */
export function MenuItem({
  icon,
  shortcut,
  children,
  danger = false,
  disabled = false,
  onClick,
}: {
  icon?: ReactNode;
  shortcut?: string;
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left text-ui outline-none transition-colors duration-120 focus-visible:bg-hover disabled:cursor-default disabled:opacity-40 ${
        danger ? "text-negative hover:bg-negative/10 focus-visible:bg-negative/10" : "text-ink-1 hover:bg-hover hover:text-ink-1"
      }`}
    >
      {icon ? <span className="grid size-3.5 shrink-0 place-items-center [&>svg]:size-3.5">{icon}</span> : null}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shortcut ? (
        <span className="ml-auto shrink-0 rounded-keycap bg-keycap px-1.5 py-0.5 font-sans text-[11px] font-medium leading-none text-ink-3">
          {shortcut}
        </span>
      ) : null}
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-stroke" />;
}

/** A Popover menu opened at a point, used for context menus. */
export function PointMenu({
  x,
  y,
  label,
  onClose,
  children,
  width = 220,
}: {
  x: number;
  y: number;
  label: string;
  onClose: () => void;
  children: ReactNode;
  width?: number;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const root = menuRef.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'));
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };

  return (
    <Popover
      ref={menuRef}
      anchor={{ x, y }}
      align="start"
      width={width}
      constrainHeight={false}
      onDismiss={onClose}
      role="menu"
      aria-label={label}
      onKeyDown={onKeyDown}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      className="p-1.5"
    >
      {children}
    </Popover>
  );
}

/** Settings page header (Orbit `PageHeader`). */
export function PageHeader({ title, description }: { title: string; description?: string }) {
  return (
    <header className="pb-4">
      <h1 className="text-xl font-semibold leading-tight text-ink-1">{title}</h1>
      {description ? <p className="mt-1.5 max-w-xl text-ui leading-relaxed text-ink-3">{description}</p> : null}
    </header>
  );
}

/** The plain card surface; `Group` is the same surface with a title above it. */
export function Card({ className = "", children, ...props }: Omit<ComponentPropsWithRef<"div">, "className"> & { className?: string }) {
  return (
    <div {...props} className={`overflow-hidden rounded-card border border-line bg-surface-card shadow-card ${className}`}>
      {children}
    </div>
  );
}

/** A titled card of settings rows (Orbit `Group`). */
export function Group({
  title,
  description,
  action,
  children,
}: {
  title: ReactNode;
  description?: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="pt-8 first:pt-0">
      <div className="flex items-end gap-4 pb-2.5">
        <div className="min-w-0 flex-1">
          <h2 className="text-ui font-semibold text-ink-1">{title}</h2>
          {description ? <p className="mt-1 text-xs leading-relaxed text-ink-3">{description}</p> : null}
        </div>
        {action ? <div className="shrink-0 pb-0.5">{action}</div> : null}
      </div>
      <div className="overflow-hidden rounded-card border border-line bg-surface-card shadow-card">{children}</div>
    </section>
  );
}

/** One settings row (Orbit `Row`). */
export function Row({
  label,
  description,
  anchorId,
  children,
}: {
  label: ReactNode;
  description?: ReactNode;
  /** 设置搜索的行级锚点：`data-setting-id`，搜索命中后滚动定位用。 */
  anchorId?: string;
  children?: ReactNode;
}) {
  return (
    <div
      data-setting-id={anchorId}
      className="flex items-start gap-6 border-b border-line px-4 py-3.5 last:border-b-0"
    >
      <div className="min-w-0 flex-1">
        <div className="text-ui font-medium text-ink-1">{label}</div>
        {description ? <div className="mt-1 text-xs leading-relaxed text-ink-3">{description}</div> : null}
      </div>
      <div className="flex min-w-0 max-w-[60%] shrink-0 flex-wrap items-center justify-end gap-2">{children}</div>
    </div>
  );
}

/** Quiet empty/notice line used inside cards. */
export function Notice({ children }: { children: ReactNode }) {
  return <p className="px-4 py-3.5 text-xs leading-relaxed text-ink-3">{children}</p>;
}

/** Pulsing placeholder; `paragraph` stacks rows for a block of text. */
export function Skeleton({
  paragraph,
  className = "",
  ...props
}: Omit<ComponentPropsWithRef<"div">, "className"> & { className?: string; paragraph?: { rows?: number } }) {
  if (paragraph) {
    return (
      <div className={`flex flex-col gap-2 ${className}`} {...props}>
        {Array.from({ length: paragraph.rows ?? 3 }, (_, index) => (
          <div key={index} className="h-6 w-full animate-pulse rounded-sm bg-fill" />
        ))}
      </div>
    );
  }
  return <div className={`animate-pulse rounded-sm bg-fill ${className}`} {...props} />;
}

/** Collapsible section used for raw metadata and per-model details. */
export function Disclosure({
  title,
  children,
  className = "",
  defaultOpen = false,
}: {
  title: ReactNode;
  children: ReactNode;
  className?: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className="group flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-1 text-left text-xs text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink-1"
      >
        <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} strokeWidth={1.75} />
        <span className="min-w-0 truncate">{title}</span>
      </button>
      {open ? (
        <div id={id} className="pt-1">
          {children}
        </div>
      ) : null}
    </div>
  );
}
