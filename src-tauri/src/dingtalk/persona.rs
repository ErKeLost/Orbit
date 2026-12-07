//! 本人明确设置的群聊表达偏好。业务事实由群账本和 Hindsight 管理。

use serde::{Deserialize, Serialize};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Persona {
    pub revision: u64,
    pub reply_style: String,
    pub reply_example: String,
}

impl Persona {
    pub(crate) fn is_empty(&self) -> bool {
        self.reply_style.is_empty() && self.reply_example.is_empty()
    }

    pub(crate) fn updated(mut self, previous: &Self) -> Result<Self, String> {
        if self.revision != previous.revision {
            return Err("分身偏好已在其他窗口更新，请重新载入后编辑".into());
        }
        self.reply_style = self.reply_style.trim().to_owned();
        self.reply_example = self.reply_example.trim().to_owned();
        if self.reply_style.chars().count() > 240 || self.reply_example.chars().count() > 400 {
            return Err("表达偏好最多 240 字，回复示例最多 400 字".into());
        }
        if &self != previous {
            self.revision = previous.revision.checked_add(1).ok_or("分身偏好版本超出范围")?;
        }
        Ok(self)
    }
}

pub(crate) fn path(dir: &Path, owner: &str) -> PathBuf {
    dir.join("dingtalk-personas").join(format!("{}.json", super::hindsight::personal_bank_id(owner)))
}

pub(crate) fn read(dir: &Path, owner: &str) -> Result<Persona, String> {
    match std::fs::read(path(dir, owner)) {
        Ok(body) => serde_json::from_slice(&body).map_err(|error| format!("读取分身偏好失败：{error}")),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Persona::default()),
        Err(error) => Err(format!("读取分身偏好失败：{error}")),
    }
}
