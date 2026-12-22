import { useId, type ReactNode } from "react";
import { Check, ChevronRight } from "../../../shared/ui/icons";
import type { ResolvedTheme } from "../../../lib/theme";
import { GRADIENT_POSITIONS, gradientCss, type GradientColors } from "../model/gradientPalettes";
import { PALETTE_STOPS, type PaletteRamp } from "../model/pastelPalettes";
import { GRADIENT_THEMES, PASTEL_THEMES, WORKSPACE_THEMES, workspaceTheme, type WorkspacePalette, type WorkspaceThemeId } from "../model/workspaceThemes";

const classicThemes = WORKSPACE_THEMES.filter((theme) => !theme.ramp && !theme.gradient);
const previewStops = [0, 2, 3, 5, 8] as const;

export function WorkspaceThemePicker({ value, scheme, onChange }: {
  value: WorkspaceThemeId;
  scheme: ResolvedTheme;
  onChange: (theme: WorkspaceThemeId) => void;
}) {
  const radioName = useId();
  const selectedTheme = workspaceTheme(value);

  return (
    <div data-setting-id="workspace-theme" role="radiogroup" aria-label="配色" className="space-y-4">
      <div role="group" aria-label="柔和色系" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {PASTEL_THEMES.map((theme) => (
          <ColorOption key={theme.id} name={radioName} theme={theme} selected={value === theme.id} onSelect={() => onChange(theme.id)}>
            <span className="flex h-3.5">
              {previewStops.map((index) => <span key={index} className="flex-1" style={{ background: theme.ramp[index] }} />)}
            </span>
          </ColorOption>
        ))}
      </div>

      {selectedTheme.ramp && <TokenRamp ramp={selectedTheme.ramp} />}

      <details open={Boolean(selectedTheme.gradient)} className="group rounded-xl border border-line">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2.5 text-sm text-ink-1 hover:bg-fill-weak focus-visible:outline-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink-3 group-open:rotate-90" />
          <span className="shrink-0">渐变配色</span>
          <span className="ml-auto min-w-0 truncate text-right text-2xs text-ink-2">
            {selectedTheme.gradient ? selectedTheme.label : `${GRADIENT_THEMES.length} 套`}
          </span>
        </summary>
        <div role="group" aria-label="渐变配色" className="space-y-3 px-2.5 pb-2.5">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {GRADIENT_THEMES.map((theme) => (
              <ColorOption key={theme.id} name={radioName} theme={theme} selected={value === theme.id} onSelect={() => onChange(theme.id)}>
                <span className="block h-6" style={{ background: gradientCss(theme.gradient, "to right") }} />
              </ColorOption>
            ))}
          </div>
          {selectedTheme.gradient && <GradientTokens colors={selectedTheme.gradient} />}
        </div>
      </details>

      <div role="group" aria-label="经典配色" className="grid grid-cols-2 gap-2 border-t border-line pt-4 sm:grid-cols-3">
        {classicThemes.map((theme) => (
          <label key={theme.id} className="relative min-w-0 cursor-pointer">
            <input type="radio" name={radioName} value={theme.id} checked={value === theme.id} onChange={() => onChange(theme.id)} className="peer sr-only" />
            <span className="flex h-full items-center gap-2 rounded-xl border border-line px-2.5 py-2 text-sm text-ink-2 hover:bg-fill-weak peer-checked:border-accent peer-checked:bg-fill peer-checked:text-ink-1 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
              <WorkspaceThemeSwatch palette={theme[scheme]} />
              {theme.id === "default" ? "默认" : theme.label}
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

function ColorOption({ name, theme, selected, onSelect, children }: {
  name: string;
  theme: { id: WorkspaceThemeId; label: string };
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <label className="relative min-w-0 cursor-pointer">
      <input type="radio" name={name} value={theme.id} checked={selected} onChange={onSelect} className="peer sr-only" />
      <span className="flex h-full flex-col gap-2 rounded-xl border border-line px-2.5 py-2.5 text-ink-2 hover:bg-fill-weak peer-checked:border-accent peer-checked:bg-fill peer-checked:text-ink-1 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
        <span className="flex items-center justify-between gap-1.5 text-sm">
          {theme.label}
          {selected && <Check aria-hidden className="size-3.5 shrink-0 text-accent" />}
        </span>
        <span aria-hidden className="mt-auto block overflow-hidden rounded-sm ring-1 ring-inset ring-line">
          {children}
        </span>
      </span>
    </label>
  );
}

function GradientTokens({ colors }: { colors: GradientColors }) {
  return (
    <div className="rounded-xl border border-line bg-surface-card px-2.5 py-2.5 text-2xs">
      <code className="mb-2 block text-ink-2">--palette-gradient</code>
      <ol aria-label="当前渐变色标" className="grid grid-cols-5 gap-1 text-center tabular-nums">
        {GRADIENT_POSITIONS.map((position, index) => {
          const hex = colors[index].toUpperCase();
          return (
            <li key={position} title={`--palette-gradient-${position} · ${hex}`}>
              <span aria-hidden className="block h-5 rounded-sm" style={{ background: colors[index] }} />
              <span className="mt-1 block text-ink-2">{position}%</span>
              <code className="block text-ink-1">{hex}</code>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function TokenRamp({ ramp }: { ramp: PaletteRamp }) {
  return (
    <div className="rounded-xl border border-line bg-surface-card px-2.5 py-2.5">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-2xs text-ink-2">
        <code>--palette-300</code>
        <code className="text-ink-1">{ramp[3].toUpperCase()}</code>
      </div>
      <ol aria-label="当前配色色阶" className="grid grid-cols-10 overflow-hidden rounded-sm text-center text-2xs tabular-nums text-ink-2">
        {PALETTE_STOPS.map((stop, index) => (
          <li key={stop} title={`--palette-${stop} · ${ramp[index].toUpperCase()}`}>
            <span aria-hidden className="block h-5" style={{ background: ramp[index] }} />
            <span className={`mt-1 block ${stop === 300 ? "font-semibold text-ink-1" : ""}`}>{stop}</span>
            <span className="sr-only"> {ramp[index].toUpperCase()}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function WorkspaceThemeSwatch({ palette }: { palette: WorkspacePalette }) {
  return (
    <span aria-hidden className="relative block size-4 shrink-0 overflow-hidden rounded-[4px] border border-line-strong" style={{ background: palette.surface }}>
      <span className="absolute inset-y-[3px] right-0 left-[5px] rounded-l-[2px]" style={{ background: palette.panelSolid }} />
      <span className="absolute top-[6px] left-[8px] size-[5px] rounded-full" style={{ background: palette.accent }} />
    </span>
  );
}
