import { describe, expect, test } from "bun:test";
import {
  GRADIENT_THEMES,
  WORKSPACE_THEMES,
  WORKSPACE_THEME_DEFAULT,
  WORKSPACE_THEME_VARIABLE_NAMES,
  applyWorkspaceTheme,
  workspaceThemeVariables,
} from "../src/features/settings/model/workspaceThemes";

function luminance(color: string) {
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(first: string, second: string) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe("workspace themes", () => {
  test("gives every theme a unique id and complete hex palettes", () => {
    const ids = WORKSPACE_THEMES.map((theme) => theme.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const theme of WORKSPACE_THEMES) {
      for (const palette of [theme.dark, theme.light]) {
        const { syntax, ...shell } = palette;
        for (const color of [...Object.values(shell), ...Object.values(syntax)]) {
          expect(color).toMatch(/^#[0-9a-f]{6}$/);
        }
      }
    }
  });

  test("sets no variables for the default theme", () => {
    expect(workspaceThemeVariables(WORKSPACE_THEME_DEFAULT)).toEqual({});
  });

  test("exposes all ten palette stops and swaps the reference color", () => {
    const sage = workspaceThemeVariables("sage-green");
    expect(Object.keys(sage).filter((name) => name.startsWith("--palette-"))).toHaveLength(10);
    expect(sage["--palette-300"]).toBe("#a8cba0");
    expect(sage["--wt-dark-accent"]).toBe(sage["--palette-300"]);
    expect(sage["--wt-light-surface"]).toBe(sage["--palette-100"]);
    expect(workspaceThemeVariables("amber-glow")["--palette-300"]).toBe("#ffd28a");
  });

  test("keeps the source order for all twenty gradients, including a light midpoint", () => {
    expect(GRADIENT_THEMES).toHaveLength(20);
    const moon = workspaceThemeVariables("moon-haze");
    expect(moon["--palette-gradient"]).toBe("linear-gradient(to bottom, #3a404e 0%, #a19d98 25%, #e2d8c7 50%, #747883 75%, #232836 100%)");
    expect(moon["--palette-gradient-50"]).toBe("#e2d8c7");
  });

  test("keeps gradient theme text and button labels readable in both schemes", () => {
    for (const theme of GRADIENT_THEMES) {
      const variables = workspaceThemeVariables(theme.id);
      for (const scheme of ["light", "dark"] as const) {
        const { surface, panelSolid, content, accent, link } = theme[scheme];
        for (const background of [surface, panelSolid]) {
          for (const text of [content, accent, link, variables[`--wt-${scheme}-muted`]]) {
            expect(contrast(text, background)).toBeGreaterThanOrEqual(4.5);
          }
        }
        expect(contrast(accent, scheme === "light" ? "#ffffff" : "#0b0d13")).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("applies one theme's variables and clears them on switching back", () => {
    const props = new Map<string, string>();
    const classes = new Set<string>();
    const root = {
      style: {
        setProperty(name: string, value: string) { props.set(name, value); },
        removeProperty(name: string) { props.delete(name); },
        getPropertyValue(name: string) { return props.get(name) ?? ""; },
      },
      classList: {
        toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name); },
        contains(name: string) { return classes.has(name); },
      },
    };
    applyWorkspaceTheme("indigo-hour", root as unknown as HTMLElement);
    expect(root.style.getPropertyValue("--palette-gradient-25")).toBe("#403d6e");

    applyWorkspaceTheme("baby-blue", root as unknown as HTMLElement);
    expect(root.style.getPropertyValue("--palette-gradient")).toBe("");
    expect(root.style.getPropertyValue("--palette-gradient-25")).toBe("");
    expect(root.style.getPropertyValue("--palette-300")).toBe("#93c5fd");
    expect(root.style.getPropertyValue("--wt-light-muted")).toMatch(/^#[0-9a-f]{6}$/);

    applyWorkspaceTheme("ember", root as unknown as HTMLElement);
    expect(root.classList.contains("has-workspace-theme")).toBe(true);
    expect(root.style.getPropertyValue("--wt-dark-surface")).toBe("#120e0c");
    expect(root.style.getPropertyValue("--wt-light-panel-solid")).toBe("#ffffff");
    expect(root.style.getPropertyValue("--wt-dark-syntax-keyword")).toBe("#fe8019");
    expect(root.style.getPropertyValue("--palette-300")).toBe("");
    expect(root.style.getPropertyValue("--wt-light-muted")).toBe("");

    applyWorkspaceTheme(WORKSPACE_THEME_DEFAULT, root as unknown as HTMLElement);
    expect(root.classList.contains("has-workspace-theme")).toBe(false);
    for (const name of WORKSPACE_THEME_VARIABLE_NAMES) {
      expect(root.style.getPropertyValue(name)).toBe("");
    }
  });
});
