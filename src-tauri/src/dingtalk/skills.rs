//! 群绑定可以勾选的数字员工技能：按 Pi 自己的规则找出本机的 Agent Skills，读出
//! `SKILL.md` frontmatter 里的 `name` / `description`。
//!
//! 和 Pi 的资源加载器保持同一套目录：项目里的 `.pi/skills`、从项目目录往上到仓库根的
//! `.agents/skills`，以及用户目录的 `<agent dir>/skills` 和 `~/.agents/skills`。Orbit 项目的
//! 附加 root 各自按项目目录对待。同名技能先找到的算（项目优先于用户），Pi 也是这样。
//!
//! 多一个只有这里扫的目录：`<agent dir>/dingtalk/skills`。上面两个用户目录 Pi 在每个会话里
//! 都会加载，装进去的技能（比如 `dws` 装的钉钉产品技能）就跟着进了所有项目的系统提示；
//! 放进这个目录的只有群绑定能勾，Pi 的默认会话看不到。同名时它排在其余用户目录前面。
//! 这里只读目录和 frontmatter，不执行任何东西；技能正文由会话里的 agent 自己 read。

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) const SCOPE_PROJECT: &str = "project";
pub(crate) const SCOPE_USER: &str = "user";
pub(crate) const MAX_SKILLS_PER_BINDING: usize = 8;

const MAX_DEPTH: usize = 4;
const MAX_NAME_CHARS: usize = 64;
const MAX_DESCRIPTION_CHARS: usize = 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub name: String,
    pub description: String,
    /// `SKILL.md`（或单文件技能）的绝对路径，提示词里让 agent 直接 read 它。
    pub path: String,
    /// 技能目录：正文里引用的 `references/`、`assets/` 都相对它。
    pub dir: String,
    /// `project`：随项目仓库走；`user`：装在这台机器的用户目录里，哪个项目都能选。
    pub scope: String,
    /// 正文里给起草会话看的三节：`## 角色`、`## 判断…`、`## 回复格式`。只读起草会话读不到
    /// 用户目录里的技能文件，所以由这里抽出来放进起草会话的系统提示；一节都没有就是 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub draft: Option<String>,
}

/// 技能名：小写字母、数字、连字符，和 Agent Skills 规范一致。
pub(crate) fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= MAX_NAME_CHARS
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
}

/// 列出一个项目（含附加 root）和当前用户能选的技能。`cwd` 为空时只列用户级的。
pub(crate) fn discover(cwd: Option<&str>, roots: &[String]) -> Vec<Skill> {
    let mut found: Vec<Skill> = Vec::new();
    let mut seen_dirs: HashSet<PathBuf> = HashSet::new();
    if let Some(cwd) = cwd.filter(|cwd| !cwd.is_empty()) {
        let project = crate::git::expand_home(cwd);
        if project.is_dir() && seen_dirs.insert(project.clone()) {
            collect_project(&project, &mut found);
        }
        for root in roots.iter().filter(|root| !root.is_empty()) {
            let root = crate::git::expand_home(root);
            if root.is_dir() && seen_dirs.insert(root.clone()) {
                collect_project(&root, &mut found);
            }
        }
    }
    let agent_dir = crate::sessions::agent_dir().ok();
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    collect_user(agent_dir.as_deref(), home.as_deref(), &mut found);
    dedupe(found)
}

/// 用户目录里的技能，按这个顺序：`<agent dir>/dingtalk/skills`（只有群绑定能勾，Pi 的默认
/// 会话不加载，见模块说明）、`<agent dir>/skills`、`~/.agents/skills`。后两个 Pi 在每个会话里
/// 都加载；`<agent dir>/skills` 里常是指向 `~/.agents/skills` 的链接，同名会出现两次，
/// 由 [`dedupe`] 留先找到的那个。
fn collect_user(agent_dir: Option<&Path>, home: Option<&Path>, found: &mut Vec<Skill>) {
    if let Some(dir) = agent_dir {
        scan_skills_dir(&dir.join("dingtalk").join("skills"), false, 0, SCOPE_USER, found);
        scan_skills_dir(&dir.join("skills"), true, 0, SCOPE_USER, found);
    }
    if let Some(home) = home {
        scan_skills_dir(&home.join(".agents").join("skills"), false, 0, SCOPE_USER, found);
    }
}

/// 同名只留第一个：项目里的优先于用户目录的，`<agent dir>/dingtalk/skills` 里的优先于其余
/// 用户目录的。最后按作用域、再按名字排序。
fn dedupe(found: Vec<Skill>) -> Vec<Skill> {
    let mut seen = HashSet::new();
    let mut skills: Vec<Skill> = found.into_iter().filter(|skill| seen.insert(skill.name.clone())).collect();
    skills.sort_by(|a, b| a.scope.cmp(&b.scope).then_with(|| a.name.cmp(&b.name)));
    skills
}

/// 项目目录里的技能：`.pi/skills` 只看这一层；`.agents/skills` 和 Pi 一样从目录往上找到仓库根。
fn collect_project(project: &Path, found: &mut Vec<Skill>) {
    scan_skills_dir(&project.join(".pi").join("skills"), true, 0, SCOPE_PROJECT, found);
    let git_root = git_root(project);
    let mut dir = project.to_path_buf();
    loop {
        scan_skills_dir(&dir.join(".agents").join("skills"), false, 0, SCOPE_PROJECT, found);
        if git_root.as_ref() == Some(&dir) || !git_root.is_some() || dir.parent().is_none() {
            break;
        }
        dir = dir.parent().unwrap().to_path_buf();
    }
}

fn git_root(start: &Path) -> Option<PathBuf> {
    let mut dir = start.to_path_buf();
    loop {
        if dir.join(".git").exists() {
            return Some(dir);
        }
        dir = dir.parent()?.to_path_buf();
    }
}

/// 一个技能目录：目录自己带 `SKILL.md` 就是一个技能；否则看子目录。`root_md` 决定目录
/// 这一层的散装 `.md` 算不算技能（Pi 只在 `.pi/skills` 和 `.agents/skills` 的子目录里认）。
fn scan_skills_dir(dir: &Path, root_md: bool, depth: usize, scope: &'static str, found: &mut Vec<Skill>) {
    if depth > MAX_DEPTH || !dir.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|entry| entry.file_name());
    if let Some(skill) = entries.iter().find(|entry| entry.file_name() == "SKILL.md").and_then(|entry| load_skill(&entry.path(), scope)) {
        found.push(skill);
        return;
    }
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        // 符号链接按真实类型算：dws 装的技能就是从 ~/.pi/agent/skills 链到 ~/.agents/skills 的。
        let Ok(metadata) = fs::metadata(entry.path()) else { continue };
        if metadata.is_dir() {
            scan_skills_dir(&entry.path(), true, depth + 1, scope, found);
        } else if metadata.is_file() && root_md && name.ends_with(".md") {
            if let Some(skill) = load_skill(&entry.path(), scope) {
                found.push(skill);
            }
        }
    }
}

fn load_skill(file: &Path, scope: &'static str) -> Option<Skill> {
    let text = fs::read_to_string(file).ok()?;
    let dir = file.parent()?.to_path_buf();
    let fields = frontmatter(&text)?;
    let fallback = if file.file_name()?.to_string_lossy() == "SKILL.md" {
        dir.file_name()?.to_string_lossy().into_owned()
    } else {
        file.file_stem()?.to_string_lossy().into_owned()
    };
    let name = fields.get("name").map(String::as_str).unwrap_or("").trim().to_string();
    let name = if name.is_empty() { fallback } else { name };
    // Pi 不加载没有 description 的技能，这里也不列：选了也没法被 agent 按描述路由。
    let description = fields.get("description").map(String::as_str).unwrap_or("").trim().to_string();
    if !valid_name(&name) || description.is_empty() {
        return None;
    }
    let description: String = description.chars().take(MAX_DESCRIPTION_CHARS).collect();
    Some(Skill {
        name,
        description,
        path: path_to_js(file),
        dir: path_to_js(&dir),
        scope: scope.into(),
        draft: draft_sections(&text),
    })
}

/// 「## 判断」一节的上限：它决定 answer / develop / owner_review，要短。
const MAX_TRIAGE_CHARS: usize = 1500;
/// 三节合计的上限：起草会话每条 @ 都要带，再长就该拆进 references/ 了。
const MAX_DRAFT_CHARS: usize = 4000;
/// 起草会话要看的二级标题（按出现顺序保留）：角色、判断标准、回复格式。流程、边界、开工前
/// 留给开发会话读完整的 SKILL.md。
const DRAFT_HEADINGS: [&str; 3] = ["角色", "判断", "回复"];

/// 技能正文里给起草会话的几节：标题行加正文，到下一个二级（或一级）标题为止，三级以下的小标题
/// 留在节内。「判断」一节单独限长。
pub(crate) fn draft_sections(text: &str) -> Option<String> {
    let lines: Vec<&str> = text.trim_start_matches('\u{feff}').lines().collect();
    let start = if lines.first().is_some_and(|line| line.trim() == "---") {
        lines.iter().enumerate().skip(1).find(|(_, line)| matches!(line.trim(), "---" | "...")).map_or(lines.len(), |(index, _)| index + 1)
    } else {
        0
    };
    let mut current: Option<(usize, Vec<&str>)> = None;
    let mut sections: Vec<(usize, String)> = Vec::new();
    for line in &lines[start..] {
        let trimmed = line.trim();
        let hashes = trimmed.chars().take_while(|c| *c == '#').count();
        let heading = hashes > 0 && trimmed.chars().nth(hashes).is_some_and(char::is_whitespace);
        if heading && hashes <= 2 {
            if let Some((index, taken)) = current.take() {
                sections.push((index, taken.join("\n").trim().to_string()));
            }
            if hashes == 2 {
                let title = trimmed[hashes..].trim_start();
                if let Some(index) = DRAFT_HEADINGS.iter().position(|heading| title.starts_with(heading)) {
                    current = Some((index, vec![line]));
                }
            }
            continue;
        }
        if let Some((_, taken)) = current.as_mut() {
            taken.push(line);
        }
    }
    if let Some((index, taken)) = current.take() {
        sections.push((index, taken.join("\n").trim().to_string()));
    }
    let total: String = sections
        .into_iter()
        .map(|(index, text)| (index, if index == 1 { text.chars().take(MAX_TRIAGE_CHARS).collect::<String>() } else { text }))
        .filter(|(_, text)| !text.is_empty())
        .map(|(_, text)| text)
        .collect::<Vec<_>>()
        .join("\n\n");
    (!total.is_empty()).then(|| total.chars().take(MAX_DRAFT_CHARS).collect())
}

fn path_to_js(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

/// 够用的 YAML frontmatter：顶层 `key: value`，值可以是单引号 / 双引号字符串，或 `>` / `|`
/// 块（描述常写成多行）。嵌套在别的键下面的行（`metadata:` 里面）跳过。
pub(crate) fn frontmatter(text: &str) -> Option<BTreeMap<String, String>> {
    let mut lines = text.trim_start_matches('\u{feff}').lines().skip_while(|line| line.trim().is_empty());
    if lines.next()?.trim() != "---" {
        return None;
    }
    let mut fields = BTreeMap::new();
    let mut block: Option<(String, bool, Vec<String>)> = None;
    for line in lines {
        let trimmed = line.trim();
        if trimmed == "---" || trimmed == "..." {
            break;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if line.starts_with([' ', '\t']) {
            if let Some((_, _, parts)) = block.as_mut() {
                parts.push(trimmed.to_string());
            }
            continue;
        }
        if let Some((key, folded, parts)) = block.take() {
            fields.insert(key, if folded { parts.join(" ") } else { parts.join("\n") });
        }
        let (key, value) = line.split_once(':')?;
        let key = key.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return None;
        }
        let mut value = value.trim();
        if value.starts_with('#') {
            value = ""; // `key: # comment`
        }
        let value = if let Some(rest) = value.strip_prefix('"') {
            rest.strip_suffix('"').unwrap_or(rest)
        } else if let Some(rest) = value.strip_prefix('\'') {
            rest.strip_suffix('\'').unwrap_or(rest)
        } else {
            value
        };
        if matches!(value, ">" | ">-" | "|-" | "|") {
            block = Some((key.to_string(), value.starts_with('>'), Vec::new()));
        } else {
            fields.insert(key.to_string(), value.trim().to_string());
        }
    }
    if let Some((key, folded, parts)) = block.take() {
        fields.insert(key, if folded { parts.join(" ") } else { parts.join("\n") });
    }
    Some(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill_dir(root: &Path, scope: &str, name: &str, body: &str) -> PathBuf {
        let dir = match scope {
            "pi" => root.join(".pi").join("skills").join(name),
            "agents" => root.join(".agents").join("skills").join(name),
            "user" => root.join("home").join(".agents").join("skills").join(name),
            "agent-skills" => root.join("skills").join(name),
            "dingtalk" => root.join("dingtalk").join("skills").join(name),
            _ => unreachable!(),
        };
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("SKILL.md"), body).unwrap();
        dir
    }

    #[test]
    fn frontmatter_reads_plain_quoted_and_folded_values() {
        let fields = frontmatter("---\nname: pdf\ndescription: >-\n  Extract text and\n  tables from PDFs.\nmetadata:\n  author: me\n  version: \"1.0\"\nlicense: 'Apache-2.0'\n---\n# body\n").unwrap();
        assert_eq!(fields["name"], "pdf");
        assert_eq!(fields["description"], "Extract text and tables from PDFs.");
        assert_eq!(fields["license"], "Apache-2.0");
        assert!(!fields.contains_key("author"), "nested keys are not top-level fields");
        assert!(frontmatter("# no frontmatter\ndescription: x").is_none());
        let literal = frontmatter("---\ndescription: |\n  line one\n  line two\nname: x\n---\n").unwrap();
        assert_eq!(literal["description"], "line one\nline two");
    }

    #[test]
    fn a_skill_needs_a_valid_name_and_a_description() {
        assert!(valid_name("ide-agent-team") && valid_name("deliver-mr") && valid_name("a1"));
        assert!(!valid_name("") && !valid_name("-x") && !valid_name("x-") && !valid_name("Team") && !valid_name("a--b"));
        let root = std::env::temp_dir().join("orbit-dingtalk-skills-load");
        let _ = fs::remove_dir_all(&root);
        let dir = skill_dir(&root, "agents", "no-desc", "---\nname: no-desc\n---\nbody");
        assert!(load_skill(&dir.join("SKILL.md"), SCOPE_PROJECT).is_none());
        let dir = skill_dir(&root, "agents", "dir-name", "---\ndescription: Uses the directory name.\n---\nbody");
        let skill = load_skill(&dir.join("SKILL.md"), SCOPE_PROJECT).unwrap();
        assert_eq!(skill.name, "dir-name");
        assert_eq!(skill.scope, SCOPE_PROJECT);
        assert!(skill.path.ends_with("/SKILL.md"), "{}", skill.path);
        let dir = skill_dir(&root, "agents", "bad", "---\nname: Bad_Name\ndescription: x\n---\n");
        assert!(load_skill(&dir.join("SKILL.md"), SCOPE_PROJECT).is_none());
    }

    #[test]
    fn project_skills_come_before_user_skills_and_win_on_collisions() {
        let root = std::env::temp_dir().join(format!("orbit-dingtalk-skills-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let project = root.join("project");
        fs::create_dir_all(project.join(".git")).unwrap();
        skill_dir(&project, "pi", "zeta", "---\ndescription: pi root skill\n---\n");
        skill_dir(&project, "agents", "alpha", "---\ndescription: agents skill\n---\n");
        // 仓库之上的 .agents/skills：Pi 从目录往上找到仓库根就停。
        let parent = root.join("above");
        fs::create_dir_all(&parent).unwrap();
        skill_dir(&parent, "agents", "outside", "---\ndescription: above the repo\n---\n");
        // 仓库里的子目录下再开一层工作目录：`.pi/skills` 只认项目根那一层，`.agents/skills` 往上找到仓库根。
        let nested = project.join("packages").join("app");
        fs::create_dir_all(&nested).unwrap();
        let names = |cwd: &Path| discover(cwd.to_str(), &[]).into_iter().filter(|skill| skill.scope == SCOPE_PROJECT).map(|skill| skill.name).collect::<Vec<_>>();
        assert_eq!(names(&project), ["alpha", "zeta"], "project skills, sorted, nothing above the repo");
        assert_eq!(names(&nested), ["alpha"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn standalone_markdown_counts_in_pi_dirs_and_subdirs_only() {
        let root = std::env::temp_dir().join(format!("orbit-dingtalk-skills-md-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let project = root.join("project");
        fs::create_dir_all(project.join(".pi").join("skills")).unwrap();
        fs::write(project.join(".pi").join("skills").join("loose.md"), "---\ndescription: loose in .pi/skills\n---\n").unwrap();
        let agents = project.join(".agents").join("skills");
        fs::create_dir_all(agents.join("team")).unwrap();
        fs::write(agents.join("root.md"), "---\ndescription: ignored at agents root\n---\n").unwrap();
        fs::write(agents.join("team").join("nested.md"), "---\ndescription: nested single file\n---\n").unwrap();
        let names: Vec<String> = discover(project.to_str(), &[]).into_iter().filter(|skill| skill.scope == SCOPE_PROJECT).map(|skill| skill.name).collect();
        assert!(names.contains(&"loose".to_string()) && names.contains(&"nested".to_string()), "{names:?}");
        assert!(!names.contains(&"root".to_string()), "{names:?}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_draft_sections_carry_role_criteria_and_reply_format_but_not_the_workflow() {
        let body = "---\nname: team\ndescription: x\n---\n# Team\n## 角色\n我是 IDE 组的数字员工。\n## 开工前\n读 uniapp.md\n## 判断：聊天还是需求\n- 要改代码并交付的算需求。\n- 问进度、问用法的算聊天。\n### 细节\n仍然算这一节\n## 流程\n建分支\n## 回复格式\n第一行给 MR 链接。\n## 边界\n不 force push\n";
        let draft = draft_sections(body).unwrap();
        assert_eq!(draft, "## 角色\n我是 IDE 组的数字员工。\n\n## 判断：聊天还是需求\n- 要改代码并交付的算需求。\n- 问进度、问用法的算聊天。\n### 细节\n仍然算这一节\n\n## 回复格式\n第一行给 MR 链接。");
        assert_eq!(draft_sections("# 没有这几节\n## 流程\nx"), None);
        let long = format!("## 判断\n{}", "规则".repeat(2000));
        assert_eq!(draft_sections(&long).map(|text| text.chars().count()), Some(MAX_TRIAGE_CHARS));
        assert!(draft_sections(&format!("## 角色\n{}\n## 判断\n{}", "a".repeat(3000), "b".repeat(3000))).unwrap().chars().count() <= MAX_DRAFT_CHARS);
    }

    #[test]
    fn the_dingtalk_directory_under_the_agent_dir_is_listed_first_among_user_dirs() {
        let root = std::env::temp_dir().join(format!("orbit-dingtalk-skills-dir-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let agent = root.join("agent");
        skill_dir(&agent, "dingtalk", "dws-tool", "---\ndescription: only bindings pick this\n---\n");
        skill_dir(&agent, "agent-skills", "plain", "---\ndescription: pi loads this everywhere\n---\n");
        skill_dir(&root, "user", "shared", "---\ndescription: agents dir\n---\n");
        // 同名两份：dingtalk/skills 里的赢，~/.agents/skills 里的是旧位置。
        skill_dir(&agent, "dingtalk", "both", "---\ndescription: from dingtalk dir\n---\n");
        skill_dir(&root, "user", "both", "---\ndescription: from agents dir\n---\n");

        let mut found = Vec::new();
        collect_user(Some(&agent), Some(&root.join("home")), &mut found);
        let skills = dedupe(found);
        let names: Vec<&str> = skills.iter().map(|skill| skill.name.as_str()).collect();
        assert_eq!(names, ["both", "dws-tool", "plain", "shared"], "{names:?}");
        assert!(skills[0].path.contains("dingtalk/skills/both/SKILL.md"), "{}", skills[0].path);
        assert_eq!(skills[0].description, "from dingtalk dir");
        assert!(skills.iter().all(|skill| skill.scope == SCOPE_USER));

        // 没有 agent dir（读不到配置）时只剩 ~/.agents/skills；没有 home 时什么都不扫。
        let mut found = Vec::new();
        collect_user(None, Some(&root.join("home")), &mut found);
        assert_eq!(found.iter().map(|skill| skill.name.as_str()).collect::<Vec<_>>(), ["both", "shared"]);
        let mut found = Vec::new();
        collect_user(Some(&agent), None, &mut found);
        assert_eq!(found.iter().map(|skill| skill.name.as_str()).collect::<Vec<_>>(), ["both", "dws-tool", "plain"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_skill_directories_are_followed_and_deduplicated() {
        let root = std::env::temp_dir().join(format!("orbit-dingtalk-skills-link-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let real = skill_dir(&root, "user", "linked", "---\ndescription: real file\n---\n");
        let link = root.join("link-skills");
        fs::create_dir_all(&link).unwrap();
        std::os::unix::fs::symlink(&real, link.join("linked")).unwrap();
        let mut found = Vec::new();
        scan_skills_dir(&link, false, 0, SCOPE_USER, &mut found);
        assert_eq!(found.len(), 1);
        assert!(found[0].path.contains("link-skills/linked/SKILL.md"), "{}", found[0].path);
        let _ = fs::remove_dir_all(&root);
    }
}
