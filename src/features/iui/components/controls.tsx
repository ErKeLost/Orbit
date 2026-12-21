import { useId, type ReactNode } from "react";
import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Radio as BaseRadio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Slider as BaseSlider } from "@base-ui/react/slider";
import { Switch } from "@base-ui/react/switch";
import { CheckIcon, ChevronDownIcon, MinusIcon, PlusIcon } from "lucide-react";
import { bool, num, optionsOf, sameOption, text } from "./shared";
import { Glyph } from "./Glyph";

/**
 * 控件。有状态的（开关 / 复选 / 单选 / 分段 / 下拉 / 滑块）内部是 Base UI 的无样式原语：
 * 键盘、焦点归还、ARIA 都由它负责，我们只给外观；目录里的 props 一个没变，模型无感知。
 * 按钮和 ± 步进器仍是普通 `<button>`（本来就是可访问的），外观和 Orbit 设置页一致。
 */

const CONTROL = "inline-flex items-center gap-1.5 rounded-md border border-line text-xs font-medium text-ink-2 transition-colors hover:bg-fill-strong hover:text-ink-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-40";
const CONTROL_SIZE = "h-8 px-3 [@media(pointer:coarse)]:h-11";
const INPUT = "h-8 min-w-0 rounded-md border border-line bg-surface-card px-2 text-xs text-ink-1 placeholder:text-ink-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [@media(pointer:coarse)]:h-11";
/** Base UI 的根元素带 `data-disabled`，不是 `disabled` 属性。 */
const OFF = "data-disabled:cursor-default data-disabled:opacity-40";
const FOCUS_RING = "outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

type Change = (value: unknown) => void;
const caller = (onChange: unknown): Change => (typeof onChange === "function" ? (onChange as Change) : () => undefined);

const BUTTON_VARIANT: Record<string, string> = {
  primary: "border-transparent bg-ink-1 text-background-base hover:bg-ink-1/80 hover:text-background-base",
  secondary: "",
  ghost: "border-transparent",
  danger: "border-line text-negative hover:border-negative/40 hover:bg-negative/10 hover:text-negative",
};

export function Button({
  children,
  variant = "secondary",
  icon,
  onClick,
  disabled = false,
  size = "md",
  className = "",
}: {
  children?: ReactNode;
  variant?: unknown;
  icon?: unknown;
  onClick?: unknown;
  disabled?: unknown;
  size?: unknown;
  className?: string;
}) {
  const iconName = text(icon);
  const label = text(children).trim() || iconName;
  return (
    <button
      type="button"
      disabled={bool(disabled)}
      aria-label={label || undefined}
      onClick={() => caller(onClick)(undefined)}
      className={`${CONTROL} ${BUTTON_VARIANT[text(variant)] ?? ""} ${text(size) === "sm" ? "h-7 px-2.5 [@media(pointer:coarse)]:h-10" : CONTROL_SIZE} ${className}`}
    >
      {iconName ? <Glyph name={iconName} size={14} /> : null}
      {children}
    </button>
  );
}

export function ButtonGroup({ value, options, onChange, disabled = false, className = "" }: { value?: unknown; options?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const list = optionsOf(options);
  const change = caller(onChange);
  const off = bool(disabled);
  const matched = list.find((option) => sameOption(option.value, value));
  if (!list.length) return null;
  return (
    <RadioGroup
      value={matched?.value}
      onValueChange={(next) => change(next)}
      disabled={off}
      className={`inline-flex max-w-full flex-wrap gap-0.5 rounded-md border border-line bg-surface-card p-0.5 ${className}`}
    >
      {list.map((option) => (
        <BaseRadio.Root
          key={`${option.value}`}
          value={option.value}
          className={`h-7 rounded-[6px] px-2.5 text-xs text-ink-2 transition-colors hover:text-ink-1 data-checked:bg-fill-strong data-checked:font-medium data-checked:text-ink-1 [@media(pointer:coarse)]:h-10 ${FOCUS_RING} ${OFF}`}
        >
          {option.label}
        </BaseRadio.Root>
      ))}
    </RadioGroup>
  );
}

export function Slider({ value, min = 0, max = 100, step = 1, label, format, onChange, disabled = false, className = "" }: { value?: unknown; min?: unknown; max?: unknown; step?: unknown; label?: unknown; format?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const lo = num(min, 0);
  const hi = Math.max(lo, num(max, 100));
  const st = num(step, 1) || 1;
  const current = Math.max(lo, Math.min(hi, num(value, lo)));
  const shown = typeof format === "function" ? text((format as (value: number) => unknown)(current)) : String(Math.round(current * 100) / 100);
  const caption = text(label);
  const off = bool(disabled);
  return (
    <div className={`flex min-w-0 items-center gap-3 ${className}`}>
      {caption ? <span className="shrink-0 text-xs text-ink-3">{caption}</span> : null}
      <BaseSlider.Root
        value={current}
        onValueChange={(next) => caller(onChange)(next)}
        min={lo}
        max={hi}
        step={st}
        disabled={off}
        className={`relative flex w-full min-w-0 items-center ${OFF}`}
      >
        <BaseSlider.Control className="relative flex w-full items-center">
          <BaseSlider.Track className="relative h-1 w-full overflow-hidden rounded-full bg-fill-strong">
            <BaseSlider.Indicator className="absolute inset-y-0 left-0 rounded-full bg-accent" />
          </BaseSlider.Track>
          <BaseSlider.Thumb
            getAriaLabel={() => caption || "滑块"}
            getAriaValueText={() => shown}
            className={`absolute top-1/2 block size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent [@media(pointer:coarse)]:size-5 ${FOCUS_RING}`}
          />
        </BaseSlider.Control>
      </BaseSlider.Root>
      <span className="min-w-12 shrink-0 text-right text-xs font-medium text-ink-1 tabular-nums">{shown}</span>
    </div>
  );
}

export function Stepper({ value, min, max, step = 1, label, onChange, disabled = false, className = "" }: { value?: unknown; min?: unknown; max?: unknown; step?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const st = num(step, 1) || 1;
  const lo = min === undefined || min === null ? Number.NEGATIVE_INFINITY : num(min, 0);
  const hi = max === undefined || max === null ? Number.POSITIVE_INFINITY : num(max, 0);
  const current = Math.max(lo, Math.min(hi, num(value, 0)));
  const change = caller(onChange);
  const caption = text(label) || "数量";
  const off = bool(disabled);
  const stepButton = "grid h-8 w-8 place-items-center text-ink-2 hover:bg-fill-strong hover:text-ink-1 disabled:cursor-default disabled:opacity-40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11";
  return (
    <div role="group" aria-label={caption} className={`inline-flex items-center overflow-hidden rounded-md border border-line bg-surface-card ${className}`}>
      <button type="button" aria-label="减少" className={stepButton} disabled={off || current - st < lo} onClick={() => change(Math.round((current - st) * 1e6) / 1e6)}>
        <MinusIcon size={14} aria-hidden />
      </button>
      <span className="min-w-9 text-center text-sm font-semibold text-ink-1 tabular-nums">{Math.round(current * 1e6) / 1e6}</span>
      <button type="button" aria-label="增加" className={stepButton} disabled={off || current + st > hi} onClick={() => change(Math.round((current + st) * 1e6) / 1e6)}>
        <PlusIcon size={14} aria-hidden />
      </button>
    </div>
  );
}

export function Toggle({ value, label, onChange, disabled = false, className = "" }: { value?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const on = bool(value);
  const off = bool(disabled);
  const caption = text(label);
  const change = caller(onChange);
  return (
    <div className={`inline-flex items-center gap-2 text-xs text-ink-1 ${className}`}>
      <Switch.Root
        checked={on}
        onCheckedChange={(checked) => change(checked)}
        disabled={off}
        className={`relative h-5 w-9 shrink-0 rounded-full p-0.5 transition-colors ${FOCUS_RING} ${OFF} ${on ? "bg-accent" : "bg-fill-strong"}`}
      >
        <Switch.Thumb className="block size-4 rounded-full bg-white shadow-sm transition-transform data-checked:translate-x-4" />
      </Switch.Root>
      {caption ? (
        <span className={`cursor-pointer select-none hover:text-ink-1 ${off ? "cursor-default opacity-40" : ""}`} onClick={() => change(!on)}>
          {caption}
        </span>
      ) : null}
    </div>
  );
}

export function Checkbox({ value, label, onChange, disabled = false, className = "" }: { value?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const checked = bool(value);
  const caption = text(label);
  const off = bool(disabled);
  const change = caller(onChange);
  return (
    <div className={`inline-flex items-center gap-2 text-xs text-ink-1 ${className}`}>
      <BaseCheckbox.Root
        checked={checked}
        onCheckedChange={(next) => change(next)}
        disabled={off}
        aria-label={caption || undefined}
        className={`grid size-4 shrink-0 place-items-center rounded-[4px] border border-line bg-surface-card transition-colors data-checked:border-accent data-checked:bg-accent ${FOCUS_RING} ${OFF}`}
      >
        <BaseCheckbox.Indicator className="text-background-base">
          <CheckIcon size={12} strokeWidth={3} aria-hidden />
        </BaseCheckbox.Indicator>
      </BaseCheckbox.Root>
      {caption ? (
        <span className={`select-none ${off ? "cursor-default opacity-40" : "cursor-pointer"}`} onClick={() => change(!checked)}>
          {caption}
        </span>
      ) : null}
    </div>
  );
}

const RADIO_GROUP = `flex min-w-0 flex-col gap-1.5 ${OFF}`;

export function Radio({ value, options, label, onChange, disabled = false, className = "" }: { value?: unknown; options?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const list = optionsOf(options);
  const change = caller(onChange);
  const off = bool(disabled);
  const caption = text(label);
  const matched = list.find((option) => sameOption(option.value, value));
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      {caption ? <span className="text-xs text-ink-3">{caption}</span> : null}
      <RadioGroup value={matched?.value} onValueChange={(next) => change(next)} disabled={off} aria-label={caption || undefined} className={RADIO_GROUP}>
        {list.map((option) => (
          <BaseRadio.Root key={`${option.value}`} value={option.value} className={`group flex w-fit cursor-pointer items-center gap-2 text-xs text-ink-1 ${FOCUS_RING}`}>
            <BaseRadio.Indicator className="grid size-4 shrink-0 place-items-center rounded-full border border-line bg-surface-card data-checked:border-accent">
              <span className="hidden size-2 rounded-full bg-accent group-data-checked:block" />
            </BaseRadio.Indicator>
            {option.label}
          </BaseRadio.Root>
        ))}
      </RadioGroup>
    </div>
  );
}

export function Select({ value, options, label, onChange, disabled = false, className = "" }: { value?: unknown; options?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const list = optionsOf(options);
  const change = caller(onChange);
  const off = bool(disabled);
  const caption = text(label);
  const current = (list.find((option) => sameOption(option.value, value)) ?? list[0])?.value;
  const labelFor = (next: unknown) => list.find((option) => sameOption(option.value, next))?.label ?? "";
  if (!list.length) return null;
  return (
    <div className={`inline-flex min-w-0 items-center gap-2 text-xs text-ink-1 ${className}`}>
      {caption ? <span className="shrink-0 text-ink-3">{caption}</span> : null}
      <BaseSelect.Root<string | number> value={current} onValueChange={(next) => change(next)} disabled={off}>
        <BaseSelect.Trigger className={`${INPUT} min-w-28 justify-between gap-2 text-left data-popup-open:border-accent ${FOCUS_RING} ${OFF}`} aria-label={caption || undefined}>
          <BaseSelect.Value>{(next: unknown) => labelFor(next)}</BaseSelect.Value>
          <BaseSelect.Icon className="flex shrink-0 text-ink-3">
            <ChevronDownIcon size={12} aria-hidden />
          </BaseSelect.Icon>
        </BaseSelect.Trigger>
        <BaseSelect.Portal>
          <BaseSelect.Positioner sideOffset={4} className="z-50 outline-none" style={{ minWidth: "var(--anchor-width)" }}>
            <BaseSelect.Popup className="max-h-72 overflow-y-auto rounded-md border border-line bg-surface-card p-1 shadow-menu outline-none">
              {list.map((option) => (
                <BaseSelect.Item
                  key={`${option.value}`}
                  value={option.value}
                  className={`flex cursor-pointer items-center gap-2 rounded-[6px] px-2 py-1.5 text-xs text-ink-1 outline-none data-highlighted:bg-fill-strong data-selected:font-medium ${OFF}`}
                >
                  <BaseSelect.ItemText>{option.label}</BaseSelect.ItemText>
                  <BaseSelect.ItemIndicator className="ml-auto text-accent-ink">
                    <CheckIcon size={12} aria-hidden />
                  </BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.Popup>
          </BaseSelect.Positioner>
        </BaseSelect.Portal>
      </BaseSelect.Root>
    </div>
  );
}

export function Input({ value, placeholder, label, type = "text", onChange, disabled = false, className = "" }: { value?: unknown; placeholder?: unknown; label?: unknown; type?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const caption = text(label);
  const change = caller(onChange);
  const off = bool(disabled);
  const numeric = text(type) === "number";
  const id = useId();
  return (
    <div className={`flex min-w-0 items-center gap-2 text-xs text-ink-1 ${className}`}>
      {caption ? (
        <label htmlFor={id} className="shrink-0 text-ink-3">
          {caption}
        </label>
      ) : null}
      <input
        id={id}
        type={numeric ? "number" : "text"}
        value={text(value)}
        placeholder={text(placeholder) || undefined}
        aria-label={caption || undefined}
        disabled={off}
        onChange={(event) => change(numeric ? Number(event.target.value) : event.target.value)}
        className={`${INPUT} w-full disabled:cursor-default disabled:opacity-40`}
      />
    </div>
  );
}
