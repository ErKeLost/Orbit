//! 省电与打扰策略：给定系统和场景的状态，决定此刻该不该画、画多快。
//!
//! 纯函数，不碰任何系统 API——规则集中在这里，测试可以逐条钉死。

/// 处理器热状态（`NSProcessInfo.thermalState`）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum Thermal {
    #[default]
    Nominal,
    Fair,
    Serious,
    Critical,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PolicyInput {
    /// 用户打开了雪景。
    pub enabled: bool,
    pub screen_locked: bool,
    pub screens_asleep: bool,
    /// 当前用户会话是活动会话（没切到别的用户 / 登录窗口）。
    pub session_active: bool,
    /// 系统低电量模式。
    pub low_power: bool,
    pub thermal: Thermal,
    /// 正在用电池。
    pub on_battery: bool,
    /// 这块显示器被一个全屏窗口完全盖住了。
    pub display_covered: bool,
    /// 系统「减弱动态效果」。
    pub reduce_motion: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PauseReason {
    /// 用户关掉了雪景。
    Disabled,
    ScreenLocked,
    ScreensAsleep,
    SessionInactive,
    DisplayCovered,
}

impl PauseReason {
    /// 给人看的中文说明。
    pub const fn label(self) -> &'static str {
        match self {
            PauseReason::Disabled => "已关闭",
            PauseReason::ScreenLocked => "屏幕已锁定",
            PauseReason::ScreensAsleep => "显示器已休眠",
            PauseReason::SessionInactive => "用户会话不活动",
            PauseReason::DisplayCovered => "显示器被全屏窗口遮挡",
        }
    }

    /// 稳定的机器可读键名。
    pub const fn key(self) -> &'static str {
        match self {
            PauseReason::Disabled => "disabled",
            PauseReason::ScreenLocked => "screen_locked",
            PauseReason::ScreensAsleep => "screens_asleep",
            PauseReason::SessionInactive => "session_inactive",
            PauseReason::DisplayCovered => "display_covered",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Activity {
    Pause(PauseReason),
    Run {
        /// 帧率上限。
        fps: u32,
        /// 空中雪花密度倍率。
        density: f32,
        /// 动态效果倍率（下落速度、摇摆幅度）。
        motion: f32,
    },
}

/// 满帧：与显示器常规刷新率一致，不追 ProMotion 的 120Hz。
pub const FULL_FPS: u32 = 60;

pub fn decide(input: &PolicyInput) -> Activity {
    if !input.enabled {
        return Activity::Pause(PauseReason::Disabled);
    }
    if input.screen_locked {
        return Activity::Pause(PauseReason::ScreenLocked);
    }
    if input.screens_asleep {
        return Activity::Pause(PauseReason::ScreensAsleep);
    }
    if !input.session_active {
        return Activity::Pause(PauseReason::SessionInactive);
    }
    if input.display_covered {
        return Activity::Pause(PauseReason::DisplayCovered);
    }
    let (fps, density) = match input.thermal {
        Thermal::Critical => (15, 0.6),
        Thermal::Serious => (24, 0.75),
        _ if input.low_power => (24, 0.75),
        _ if input.on_battery => (30, 1.0),
        _ => (FULL_FPS, 1.0),
    };
    let motion = if input.reduce_motion { 0.5 } else { 1.0 };
    Activity::Run {
        fps,
        density,
        motion,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> PolicyInput {
        PolicyInput {
            enabled: true,
            screen_locked: false,
            screens_asleep: false,
            session_active: true,
            low_power: false,
            thermal: Thermal::Nominal,
            on_battery: false,
            display_covered: false,
            reduce_motion: false,
        }
    }

    #[test]
    fn happy_path_runs_at_sixty() {
        assert_eq!(
            decide(&base()),
            Activity::Run {
                fps: 60,
                density: 1.0,
                motion: 1.0,
            }
        );
    }

    #[test]
    fn every_pause_reason_has_priority_over_the_rest() {
        let mut i = base();
        i.enabled = false;
        i.screen_locked = true;
        assert_eq!(decide(&i), Activity::Pause(PauseReason::Disabled));
        i.enabled = true;
        i.screens_asleep = true;
        assert_eq!(decide(&i), Activity::Pause(PauseReason::ScreenLocked));
        i.screen_locked = false;
        i.session_active = false;
        assert_eq!(decide(&i), Activity::Pause(PauseReason::ScreensAsleep));
        i.screens_asleep = false;
        i.display_covered = true;
        assert_eq!(decide(&i), Activity::Pause(PauseReason::SessionInactive));
        i.session_active = true;
        assert_eq!(decide(&i), Activity::Pause(PauseReason::DisplayCovered));
    }

    #[test]
    fn battery_and_heat_slow_things_down() {
        let mut i = base();
        i.on_battery = true;
        assert_eq!(
            decide(&i),
            Activity::Run {
                fps: 30,
                density: 1.0,
                motion: 1.0
            }
        );
        i.low_power = true;
        assert_eq!(
            decide(&i),
            Activity::Run {
                fps: 24,
                density: 0.75,
                motion: 1.0
            }
        );
        i.thermal = Thermal::Critical;
        assert_eq!(
            decide(&i),
            Activity::Run {
                fps: 15,
                density: 0.6,
                motion: 1.0
            }
        );
        let mut j = base();
        j.thermal = Thermal::Fair;
        j.reduce_motion = true;
        assert_eq!(
            decide(&j),
            Activity::Run {
                fps: 60,
                density: 1.0,
                motion: 0.5
            }
        );
    }

    #[test]
    fn reasons_have_labels_and_keys() {
        for r in [
            PauseReason::Disabled,
            PauseReason::ScreenLocked,
            PauseReason::ScreensAsleep,
            PauseReason::SessionInactive,
            PauseReason::DisplayCovered,
        ] {
            assert!(!r.label().is_empty());
            assert!(r.key().bytes().all(|b| b.is_ascii_lowercase() || b == b'_'));
        }
    }
}
