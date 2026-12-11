//! 群级数字员工定义：岗位、路由、流程、参考资料和定时计划；以及一件任务在流程里的进度。
//!
//! 定义是声明式数据——没有脚本、没有凭据——按「钉钉账号 + 群」隔离并带版本。进度挂在收件箱
//! 记录上（[`Assignment`]），所以任务详情、看板和发送闸看到的都是同一份状态。

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

pub(crate) const MAX_HISTORY: usize = 20;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Worker {
    pub name: String,
    pub duty: String,
}

/// 一份稳定资料：只给某个岗位（空 = 全部）或只对某位群成员（空 = 全部）可见。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Reference {
    pub title: String,
    pub content: String,
    pub source: String,
    pub worker: String,
    /// 平台发送人 ID，不是显示名。
    pub member: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Stage {
    pub title: String,
    pub instruction: String,
    pub worker: String,
    /// 由 agent 结合原始任务判断的适用条件；空 = 必经。
    pub when: String,
    /// 开始前需要本人确认上游结果。
    pub confirm: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Flow {
    pub name: String,
    pub keywords: Vec<String>,
    pub stages: Vec<Stage>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Schedule {
    pub id: String,
    pub flow: String,
    pub input: String,
    pub enabled: bool,
    pub start_at: i64,
    pub interval_minutes: u32,
    /// 0 = 不限。
    pub limit: u32,
    pub until: Option<i64>,
    /// 定时计划跑完后是否允许经由出站过滤与限流闸门自动发送到群里（默认 false，需人工确认）。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_send: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Definition {
    pub workers: Vec<Worker>,
    pub references: Vec<Reference>,
    pub flows: Vec<Flow>,
    /// 配置给 agent 的默认流程。
    pub fallback: String,
    pub schedules: Vec<Schedule>,
}

fn text(value: &str, max: usize, required: bool) -> bool {
    (!required || !value.trim().is_empty()) && value.chars().count() <= max && !value.contains('\0')
}

impl Definition {
    pub(super) fn validate(&self) -> Result<(), String> {
        if self.workers.len() > 24 || self.flows.len() > 24 || self.references.len() > 40 || self.schedules.len() > 15 {
            return Err("每群最多配置 24 个岗位、24 个流程、40 份资料和 15 条计划".into());
        }
        let mut workers = HashSet::new();
        for w in &self.workers {
            if !text(&w.name, 60, true) || w.name.trim() != w.name || !workers.insert(w.name.as_str()) || !text(&w.duty, 2000, true) {
                return Err("请为每个岗位填写唯一名称（首尾不留空格）和职责".into());
            }
        }
        let mut flows = HashSet::new();
        for f in &self.flows {
            if !text(&f.name, 80, true) || f.name.trim() != f.name || !flows.insert(f.name.as_str()) || f.stages.is_empty() || f.stages.len() > 10 {
                return Err("每个流程需要唯一名称和 1 至 10 个阶段".into());
            }
            if f.keywords.len() > 16 {
                return Err(format!("流程「{}」最多 16 条路由提示", f.name));
            }
            for k in &f.keywords {
                if !text(k, 60, true) {
                    return Err(format!("流程「{}」有空的或过长的路由提示", f.name));
                }
            }
            for s in &f.stages {
                if !text(&s.title, 100, true) || !text(&s.instruction, 2000, true) || !text(&s.when, 80, false) || !workers.contains(s.worker.as_str()) {
                    return Err(format!("流程「{}」的阶段「{}」需要名称、任务和一位已配置的岗位", f.name, s.title));
                }
            }
        }
        if !self.fallback.is_empty() && !flows.contains(self.fallback.as_str()) {
            return Err("默认流程不存在".into());
        }
        for r in &self.references {
            if !text(&r.title, 100, true) || !text(&r.content, 8000, true) || !text(&r.source, 500, false) || !text(&r.member, 150, false)
                || (!r.worker.is_empty() && !workers.contains(r.worker.as_str()))
            {
                return Err("请检查资料的标题、正文、来源和绑定的岗位".into());
            }
        }
        let mut ids = HashSet::new();
        for p in &self.schedules {
            if !text(&p.id, 80, true) || !ids.insert(p.id.as_str()) || !flows.contains(p.flow.as_str()) || !text(&p.input, 8000, true)
                || p.start_at <= 0 || !(10..=525_600).contains(&p.interval_minutes) || p.limit > 10_000 || p.until.is_some_and(|end| end < p.start_at)
            {
                return Err("请检查计划的流程、输入、首次时间、间隔（10 分钟起）、次数和截止时间".into());
            }
        }
        Ok(())
    }

    pub(super) fn flow(&self, name: &str) -> Option<&Flow> {
        self.flows.iter().find(|f| f.name == name)
    }

}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoutePlan {
    revision: u64,
    flow: usize,
    pub(super) stages: Vec<usize>,
}

impl RoutePlan {
    pub(super) fn select<'a>(&self, revision: u64, flows: &[&'a Flow], from: usize) -> Result<&'a Flow, String> {
        if self.revision != revision {
            return Err("流程定义已更新，请重新判断".into());
        }
        let flow = *flows.get(self.flow).ok_or("选择的流程不存在")?;
        if self.stages.iter().any(|&stage| stage < from || stage >= flow.stages.len())
            || !self.stages.windows(2).all(|pair| pair[0] < pair[1])
            || flow.stages.iter().enumerate().skip(from).any(|(i, stage)| stage.when.is_empty() && !self.stages.contains(&i))
        {
            return Err("agent 的阶段选择超出范围、顺序错误或漏掉必经阶段".into());
        }
        Ok(flow)
    }
}

/* ------------------------------------------------------------ 进度 */

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StageResult {
    pub stage: String,
    pub author: String,
    pub text: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Trace {
    pub at: i64,
    pub kind: String,
    pub text: String,
}

/// 一条收件箱记录在流程里的进度。有它的记录只能经 [`super::engine::Core::employee`] 推进。
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Assignment {
    pub flow: String,
    /// 发起时钉住的员工定义版本；中途改定义不影响已开始的任务。
    pub revision: u64,
    /// 群消息 / 手动发起 / 定时计划。
    pub source: String,
    pub cursor: usize,
    pub total: usize,
    /// `confirm`（等本人确认上游结果）/ `input`（岗位要本人补充信息）/ 空。
    pub waiting: String,
    pub history: Vec<StageResult>,
    pub finished: bool,
    pub trace: Vec<Trace>,
    /// 等 agent 从这个阶段起判断适用范围。旧任务没有计划时在完成当前阶段后补齐。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub planning_from: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stages: Option<Vec<usize>>,
    /// 由勾选「自动发送」的定时计划发起时为 true，流程完成后允许经发送闸自动投递。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_send: bool,
}

impl Assignment {
    pub(super) fn new(flow: &Flow, revision: u64, source: &str, at: i64) -> Self {
        Self {
            flow: flow.name.clone(),
            revision,
            source: source.into(),
            total: flow.stages.len(),
            trace: vec![Trace { at, kind: "routed".into(), text: format!("{source} → 流程「{}」", flow.name) }],
            ..Self::default()
        }
    }

    pub(super) fn note(&mut self, at: i64, kind: &str, text: impl Into<String>) {
        self.trace.push(Trace { at, kind: kind.into(), text: text.into() });
        if self.trace.len() > 200 {
            self.trace.remove(0);
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Clock {
    pub slot: i64,
    pub count: u32,
}

impl Schedule {
    /// 到点的计划返回它对应的时间槽；同一个槽只返回一次。
    pub(super) fn due(&self, now: i64, clock: Option<&Clock>) -> Option<i64> {
        if !self.enabled || now < self.start_at || self.until.is_some_and(|end| now > end) || (self.limit > 0 && clock.is_some_and(|c| c.count >= self.limit)) {
            return None;
        }
        let period = i64::from(self.interval_minutes).checked_mul(60_000)?;
        let slot = self.start_at + (now - self.start_at) / period * period;
        clock.is_none_or(|c| slot > c.slot).then_some(slot)
    }
}

/* ------------------------------------------------------------ 文件 */

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Revision {
    pub revision: u64,
    pub saved_at: i64,
    pub spec: Definition,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct File {
    pub owner: String,
    pub binding_id: String,
    pub current: Revision,
    pub history: Vec<Revision>,
    pub clocks: HashMap<String, Clock>,
}

impl File {
    pub(super) fn path(dir: &Path, owner: &str, binding_id: &str) -> PathBuf {
        let digest = format!("{:x}", Sha256::digest(owner.as_bytes()));
        dir.join("dingtalk-employees").join(format!("{}-{binding_id}.json", &digest[..24]))
    }
}

/* ------------------------------------------------------------ 命令 */

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    pub owner: String,
    pub binding_id: String,
    pub conversation_id: String,
    pub cwd: String,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum Operation {
    Get,
    Save { revision: u64, spec: Definition },
    Restore { revision: u64, version: u64 },
    Launch { revision: u64, flow: String, input: String, key: String },
    Dispatch { id: String, run: String, plan: RoutePlan },
    Next { id: String, run: String },
    Commit { id: String, run: String, cursor: usize, text: String, question: Option<String> },
    Decide { id: String, cursor: usize, answer: String, reject: bool },
    Retry { id: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> Definition {
        Definition {
            workers: vec![Worker { name: "协调".into(), duty: "拆分需求".into() }, Worker { name: "研发".into(), duty: "实现".into() }],
            flows: vec![
                Flow { name: "评审".into(), keywords: vec!["评审".into(), "CR".into()], stages: vec![Stage { title: "梳理".into(), instruction: "列风险".into(), worker: "协调".into(), ..Stage::default() }, Stage { title: "技术评审".into(), instruction: "给方案".into(), worker: "研发".into(), when: "需要".into(), confirm: true }] },
                Flow { name: "发布".into(), keywords: vec!["发布".into()], stages: vec![Stage { title: "检查".into(), instruction: "查清单".into(), worker: "协调".into(), ..Stage::default() }] },
            ],
            fallback: "评审".into(),
            ..Definition::default()
        }
    }

    #[test]
    fn a_model_plan_must_match_revision_order_and_required_stages() {
        let s = spec();
        let flows: Vec<_> = s.flows.iter().collect();
        let mut plan = RoutePlan { revision: 1, flow: 0, stages: vec![0] };
        assert_eq!(plan.select(1, &flows, 0).unwrap().name, "评审");
        assert!(plan.select(2, &flows, 0).is_err());
        plan.stages = vec![1];
        assert!(plan.select(1, &flows, 0).is_err());
        plan.stages = vec![1, 0];
        assert!(plan.select(1, &flows, 0).is_err());
    }

    #[test]
    fn validation_allows_overlapping_hints_and_rejects_dangling_references() {
        assert!(spec().validate().is_ok());
        let mut s = spec();
        s.flows[1].keywords.push("评审".into());
        assert!(s.validate().is_ok());
        let mut s = spec();
        s.flows[0].stages[0].worker = "测试".into();
        assert!(s.validate().unwrap_err().contains("已配置的岗位"));
        let mut s = spec();
        s.fallback = "不存在".into();
        assert!(s.validate().unwrap_err().contains("默认流程"));
        let mut s = spec();
        s.schedules.push(Schedule { id: "日报".into(), flow: "发布".into(), input: "汇总".into(), enabled: true, start_at: 1, interval_minutes: 5, ..Schedule::default() });
        assert!(s.validate().unwrap_err().contains("间隔"));
    }

    #[test]
    fn schedules_fire_once_per_slot() {
        let plan = Schedule { id: "p".into(), flow: "评审".into(), input: "x".into(), enabled: true, auto_send: false, start_at: 1_000_000, interval_minutes: 10, limit: 2, until: None };
        assert_eq!(plan.due(999_999, None), None);
        assert_eq!(plan.due(1_500_000, None), Some(1_000_000));
        assert_eq!(plan.due(1_500_000, Some(&Clock { slot: 1_000_000, count: 1 })), None, "the same slot is not launched twice");
        assert_eq!(plan.due(2_600_000, Some(&Clock { slot: 1_000_000, count: 1 })), Some(2_200_000));
        assert_eq!(plan.due(2_600_000, Some(&Clock { slot: 1_000_000, count: 2 })), None, "the run limit stops it");
    }
}
