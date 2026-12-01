import { useId } from "react";
import { Check } from "../../../shared/ui/icons";
import type { ResolvedTheme } from "../../../lib/theme";
import { PALETTE_STOPS, type PaletteRamp } from "../model/pastelPalettes";
import { PASTEL_THEMES, WORKSPACE_THEMES, workspaceTheme, type WorkspacePalette, type WorkspaceThemeId } from "../model/workspaceThemes";

const classicThemes = WORKSPACE_THEMES.filter((theme) => !theme.ramp);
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
          <label key={theme.id} className="relative min-w-0 cursor-pointer">
            <input type="radio" name={radioName} value={theme.id} checked={value === theme.id} onChange={() => onChange(theme.id)} className="peer sr-only" />
            <span className="flex h-full flex-col gap-2 rounded-xl border border-line px-2.5 py-2.5 text-ink-2 hover:bg-fill-weak peer-checked:border-accent peer-checked:bg-fill peer-checked:text-ink-1 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent">
              <span className="flex items-center justify-between gap-1.5 text-sm">
                {theme.label}
                {value === theme.id && <Check aria-hidden className="size-3.5 shrink-0 text-accent" />}
              </span>
              <span aria-hidden className="mt-auto flex h-3.5 overflow-hidden rounded-sm ring-1 ring-inset ring-line">
                {previewStops.map((index) => <span key={index} className="flex-1" style={{ background: theme.ramp[index] }} />)}
              </span>
            </span>
          </label>
        ))}
      </div>

      {selectedTheme.ramp && <TokenRamp ramp={selectedTheme.ramp} />}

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
    <span aria-hidden className="relative block size-4 shrink-0 overflow-hidden rounded-[4px] border border-content/15" style={{ background: palette.surface }}>
      <span className="absolute inset-y-[3px] right-0 left-[5px] rounded-l-[2px]" style={{ background: palette.panelSolid }} />
      <span className="absolute top-[6px] left-[8px] size-[5px] rounded-full" style={{ background: palette.accent }} />
    </span>
  );
}
