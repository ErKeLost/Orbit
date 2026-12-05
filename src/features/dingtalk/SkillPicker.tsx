import { useState } from "react";
import { Input, Toggle } from "../../shared/ui/controls";
import type { DingtalkSkill } from "../../lib/dingtalk";

/** 和 Rust 侧 `MAX_SKILLS_PER_BINDING` 一致：选得越多，每轮起草和开发前要读的越多。 */
export const MAX_SKILLS = 8;

type Props = {
  skills: DingtalkSkill[];
  selected: string[];
  onChange: (next: string[]) => void;
  /** 无障碍名字前缀，例如「默认技能」「测试群的技能」。 */
  label: string;
};

/**
 * 多选技能。一台电脑上的 Agent Skills 可能很多（dws 自己就装了十几个），所以带筛选，选中的排在前面。
 * 选中的按名字存进配置；目录里找不到的名字（项目换了检出、技能被卸载）仍然列出来标「未找到」，
 * 不悄悄删掉——删除是用户的决定。
 */
export function SkillPicker({ skills, selected, onChange, label }: Props) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const known = new Set(skills.map((skill) => skill.name));
  const missing = selected.filter((name) => !known.has(name));
  const listed = [...skills].sort(
    (a, b) => Number(selected.includes(b.name)) - Number(selected.includes(a.name)) || a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name),
  );
  const visible = listed.filter((skill) => !q || `${skill.name} ${skill.description} ${skill.scope === "project" ? "项目" : "用户"}`.toLowerCase().includes(q));
  const full = selected.length >= MAX_SKILLS;
  const toggle = (name: string, on: boolean) => onChange(on ? [...selected, name] : selected.filter((item) => item !== name));
  const row = "flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0";

  return (
    <div className="w-full min-w-[18rem] max-w-md" data-skill-picker>
      <div className="flex items-center gap-2">
        <Input aria-label={`${label}筛选`} placeholder="筛选技能…" value={query} onChange={(event) => setQuery(event.target.value)} className="h-7 flex-1 text-xs" />
        <span className="shrink-0 text-2xs tabular-nums text-ink-3">已选 {selected.length}/{MAX_SKILLS}</span>
      </div>
      <div className="mt-2 max-h-44 overflow-y-auto rounded-lg border border-line bg-fill-weak">
        {missing.map((name) => (
          <div key={name} className={row}>
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-xs text-ink-1">{name}</div>
              <p className="text-2xs text-ink-3">这台电脑的技能目录里找不到，处理时会跳过</p>
            </div>
            <Toggle label={`${label} · ${name}`} on onChange={(on) => toggle(name, on)} />
          </div>
        ))}
        {visible.map((skill) => {
          const on = selected.includes(skill.name);
          return (
            <div key={skill.name} className={row} title={skill.path}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-xs text-ink-1">
                  <span className="truncate font-mono">{skill.name}</span>
                  <span className="shrink-0 rounded-md bg-fill-strong px-1.5 py-0.5 text-2xs font-semibold tracking-wide text-ink-2">{skill.scope === "project" ? "项目" : "用户"}</span>
                </div>
                <p className="line-clamp-2 text-2xs leading-relaxed text-ink-3">{skill.description}</p>
              </div>
              <Toggle label={`${label} · ${skill.name}`} on={on} disabled={!on && full} onChange={(next) => toggle(skill.name, next)} />
            </div>
          );
        })}
        {!visible.length && !missing.length ? (
          <p className="px-3 py-3 text-center text-2xs text-ink-3">{skills.length ? "没有匹配的技能" : "这个目录里还没有技能"}</p>
        ) : null}
      </div>
    </div>
  );
}
