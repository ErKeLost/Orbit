//! 收件箱记录的状态：一条消息（钉钉的 @、抖音的评论）从进来到处理完走过的格子。
//! 钉钉和抖音共用一套，界面的文案和颜色也按这一套来。


/// 没绑定项目的群 @ 了你：等你绑定。
pub const UNBOUND: &str = "unbound";
/// 已经收下，等界面起会话。
pub const QUEUED: &str = "queued";
pub const RUNNING: &str = "running";
/// 草稿就绪，等你确认发送。
pub const DRAFTED: &str = "drafted";
/// 回答不了或需要你本人决定：别自动发。
pub const NEEDS_YOU: &str = "needs_you";
pub const SENT: &str = "sent";
pub const FAILED: &str = "failed";
pub const IGNORED: &str = "ignored";

pub fn is_known(value: &str) -> bool {
    matches!(
        value,
        UNBOUND | QUEUED | RUNNING | DRAFTED | NEEDS_YOU | SENT | FAILED | IGNORED
    )
}

/// 还在等人或等机器的：界面据此显示徽标。
pub fn is_open(value: &str) -> bool {
    matches!(value, UNBOUND | QUEUED | RUNNING | DRAFTED | NEEDS_YOU)
}
