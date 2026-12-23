import { useId, type ReactNode } from "react";
import { MinusIcon, PlusIcon } from "lucide-react";
import * as ShadcnButton from "../../../components/ui/button";
import * as ShadcnButtonGroup from "../../../components/ui/button-group";
import * as ShadcnCheckbox from "../../../components/ui/checkbox";
import * as ShadcnInput from "../../../components/ui/input";
import * as ShadcnLabel from "../../../components/ui/label";
import * as ShadcnRadioGroup from "../../../components/ui/radio-group";
import * as ShadcnSelect from "../../../components/ui/select";
import * as ShadcnSlider from "../../../components/ui/slider";
import * as ShadcnSwitch from "../../../components/ui/switch";
import * as ShadcnToggleGroup from "../../../components/ui/toggle-group";
import { useIuiPrompt } from "../action";
import { bool, num, optionsOf, sameOption, text } from "./shared";
import { Glyph } from "./Glyph";

/**
 * 控件：直接复用 `src/components/ui/` 中由 `shadcn add` 生成的原生 `base-mira`（Base UI）组件，
 * 不另起一套手写控件样式；目录 props 保持不变，模型无感知。
 */

type Change = (value: unknown) => void;
const caller = (onChange: unknown): Change => (typeof onChange === "function" ? (onChange as Change) : () => undefined);

const BUTTON_VARIANT: Record<string, "default" | "outline" | "ghost" | "destructive"> = {
  primary: "default",
  secondary: "outline",
  ghost: "ghost",
  danger: "destructive",
};

export function Button({
  children,
  variant = "secondary",
  icon,
  onClick,
  prompt,
  disabled = false,
  size = "md",
  className = "",
}: {
  children?: ReactNode;
  variant?: unknown;
  icon?: unknown;
  onClick?: unknown;
  prompt?: unknown;
  disabled?: unknown;
  size?: unknown;
  className?: string;
}) {
  const iconName = text(icon);
  const label = text(children).trim() || iconName;
  const promptText = text(prompt).trim();
  const sendPrompt = useIuiPrompt();
  return (
    <ShadcnButton.Button
      type="button"
      variant={BUTTON_VARIANT[text(variant)] ?? "outline"}
      size={text(size) === "sm" ? "sm" : "default"}
      disabled={bool(disabled)}
      aria-label={label || undefined}
      title={promptText || undefined}
      onClick={(event) => {
        caller(onClick)(undefined);
        if (promptText) sendPrompt(promptText, event.currentTarget);
      }}
      className={className || undefined}
    >
      {iconName ? <Glyph name={iconName} size={14} /> : null}
      {children}
    </ShadcnButton.Button>
  );
}

export function ButtonGroup({ value, options, onChange, disabled = false, className = "" }: { value?: unknown; options?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const list = optionsOf(options);
  const change = caller(onChange);
  const off = bool(disabled);
  const matched = list.find((option) => sameOption(option.value, value));
  if (!list.length) return null;
  return (
    <ShadcnToggleGroup.ToggleGroup
      variant="outline"
      spacing={0}
      value={matched ? [String(matched.value)] : []}
      onValueChange={(next) => {
        const picked = next[0];
        if (picked === undefined) return;
        const found = list.find((option) => String(option.value) === picked);
        if (found) change(found.value);
      }}
      disabled={off}
      className={className || undefined}
    >
      {list.map((option) => (
        <ShadcnToggleGroup.ToggleGroupItem key={`${option.value}`} value={String(option.value)}>
          {option.label}
        </ShadcnToggleGroup.ToggleGroupItem>
      ))}
    </ShadcnToggleGroup.ToggleGroup>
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
      {caption ? <ShadcnLabel.Label className="shrink-0 text-muted-foreground">{caption}</ShadcnLabel.Label> : null}
      <ShadcnSlider.Slider
        value={[current]}
        onValueChange={(next) => caller(onChange)(Array.isArray(next) ? next[0] : next)}
        min={lo}
        max={hi}
        step={st}
        disabled={off}
        aria-label={caption || "滑块"}
        className="min-w-0 flex-1"
      />
      <span className="min-w-12 shrink-0 text-right text-xs font-medium text-foreground tabular-nums">{shown}</span>
    </div>
  );
}

export function Stepper({ value, min, max, step = 1, label, onChange, disabled = false, className = "" }: { value?: unknown; min?: unknown; max?: unknown; step?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const st = num(step, 1) || 1;
  const lo = min === undefined || min === null ? Number.NEGATIVE_INFINITY : num(min, 0);
  const hi = max === undefined || max === null ? Number.POSITIVE_INFINITY : num(max, 0);
  const current = Math.max(lo, Math.min(hi, num(value, 0)));
  const change = caller(onChange);
  const visibleLabel = text(label);
  const caption = visibleLabel || "数量";
  const off = bool(disabled);
  const group = (
    <ShadcnButtonGroup.ButtonGroup aria-label={caption} className={visibleLabel ? undefined : className || undefined}>
      <ShadcnButton.Button
        type="button"
        variant="outline"
        size="icon"
        aria-label="减少"
        disabled={off || current - st < lo}
        onClick={() => change(Math.round((current - st) * 1e6) / 1e6)}
      >
        <MinusIcon aria-hidden />
      </ShadcnButton.Button>
      <ShadcnButtonGroup.ButtonGroupText className="min-w-9 justify-center bg-background tabular-nums">
        {Math.round(current * 1e6) / 1e6}
      </ShadcnButtonGroup.ButtonGroupText>
      <ShadcnButton.Button
        type="button"
        variant="outline"
        size="icon"
        aria-label="增加"
        disabled={off || current + st > hi}
        onClick={() => change(Math.round((current + st) * 1e6) / 1e6)}
      >
        <PlusIcon aria-hidden />
      </ShadcnButton.Button>
    </ShadcnButtonGroup.ButtonGroup>
  );
  if (!visibleLabel) return group;
  return (
    <div className={`inline-flex min-w-0 items-center gap-2 ${className}`}>
      <ShadcnLabel.Label className="shrink-0 text-muted-foreground">{visibleLabel}</ShadcnLabel.Label>
      {group}
    </div>
  );
}

export function Toggle({ value, label, onChange, disabled = false, className = "" }: { value?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const on = bool(value);
  const off = bool(disabled);
  const caption = text(label);
  const change = caller(onChange);
  const id = useId();
  return (
    <div className={`inline-flex items-center gap-2 ${className}`}>
      <ShadcnSwitch.Switch id={id} checked={on} onCheckedChange={(checked) => change(checked)} disabled={off} />
      {caption ? (
        <ShadcnLabel.Label htmlFor={id} className={off ? "cursor-default opacity-50" : "cursor-pointer"}>
          {caption}
        </ShadcnLabel.Label>
      ) : null}
    </div>
  );
}

export function Checkbox({ value, label, onChange, disabled = false, className = "" }: { value?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const checked = bool(value);
  const caption = text(label);
  const off = bool(disabled);
  const change = caller(onChange);
  const id = useId();
  return (
    <div className={`inline-flex items-center gap-2 ${className}`}>
      <ShadcnCheckbox.Checkbox id={id} checked={checked} onCheckedChange={(next) => change(Boolean(next))} disabled={off} aria-label={caption || undefined} />
      {caption ? (
        <ShadcnLabel.Label htmlFor={id} className={off ? "cursor-default opacity-50" : "cursor-pointer"}>
          {caption}
        </ShadcnLabel.Label>
      ) : null}
    </div>
  );
}

export function Radio({ value, options, label, onChange, disabled = false, className = "" }: { value?: unknown; options?: unknown; label?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const list = optionsOf(options);
  const change = caller(onChange);
  const off = bool(disabled);
  const caption = text(label);
  const matched = list.find((option) => sameOption(option.value, value));
  const baseId = useId();
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className}`}>
      {caption ? <ShadcnLabel.Label className="text-muted-foreground">{caption}</ShadcnLabel.Label> : null}
      <ShadcnRadioGroup.RadioGroup value={matched?.value} onValueChange={(next) => change(next)} disabled={off} aria-label={caption || undefined} className="gap-1.5">
        {list.map((option, index) => {
          const itemId = `${baseId}-${index}`;
          return (
            <div key={`${option.value}`} className="flex w-fit items-center gap-2">
              <ShadcnRadioGroup.RadioGroupItem id={itemId} value={option.value} />
              <ShadcnLabel.Label htmlFor={itemId} className={off ? "cursor-default font-normal opacity-50" : "cursor-pointer font-normal"}>
                {option.label}
              </ShadcnLabel.Label>
            </div>
          );
        })}
      </ShadcnRadioGroup.RadioGroup>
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
    <div className={`inline-flex min-w-0 items-center gap-2 ${className}`}>
      {caption ? <ShadcnLabel.Label className="shrink-0 text-muted-foreground">{caption}</ShadcnLabel.Label> : null}
      <ShadcnSelect.Select<string | number>
        value={current}
        onValueChange={(next) => {
          if (next !== null) change(next);
        }}
        disabled={off}
      >
        <ShadcnSelect.SelectTrigger aria-label={caption || undefined} className="min-w-28">
          <ShadcnSelect.SelectValue>{(next: unknown) => labelFor(next)}</ShadcnSelect.SelectValue>
        </ShadcnSelect.SelectTrigger>
        <ShadcnSelect.SelectContent>
          {list.map((option) => (
            <ShadcnSelect.SelectItem key={`${option.value}`} value={option.value}>
              {option.label}
            </ShadcnSelect.SelectItem>
          ))}
        </ShadcnSelect.SelectContent>
      </ShadcnSelect.Select>
    </div>
  );
}

export function Input({ value, placeholder, label, type = "text", error, onChange, disabled = false, className = "" }: { value?: unknown; placeholder?: unknown; label?: unknown; type?: unknown; error?: unknown; onChange?: unknown; disabled?: unknown; className?: string }) {
  const caption = text(label);
  const err = text(error).trim();
  const change = caller(onChange);
  const off = bool(disabled);
  const numeric = text(type) === "number";
  const id = useId();
  return (
    <div className={`flex min-w-0 flex-col gap-1 ${className}`}>
      <div className="flex min-w-0 items-center gap-2">
        {caption ? (
          <ShadcnLabel.Label htmlFor={id} className="shrink-0 text-muted-foreground">
            {caption}
          </ShadcnLabel.Label>
        ) : null}
        <ShadcnInput.Input
          id={id}
          type={numeric ? "number" : "text"}
          value={text(value)}
          placeholder={text(placeholder) || undefined}
          aria-label={caption || undefined}
          aria-invalid={err ? true : undefined}
          disabled={off}
          onChange={(event) => change(numeric ? Number(event.target.value) : event.target.value)}
        />
      </div>
      {err ? (
        <p role="alert" className="m-0 text-2xs text-destructive">
          {err}
        </p>
      ) : null}
    </div>
  );
}
