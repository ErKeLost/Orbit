use super::*;

impl Record {
    pub(super) fn stop_owner_command(&mut self, reason: &str) {
        self.status = status::NEEDS_YOU.into();
        self.error = reason.into();
        self.draft_run.clear();
        self.orbit_only = true;
        self.needs_human = true;
    }
}

const PROJECT_OPENED: &str = "已在电脑上打开本群绑定的项目文件夹。";

impl Core {
    pub(super) fn finish_owner_command(self: &Arc<Self>, id: &str, run: &str, result: Result<(), String>) {
        let auto = {
            let mut inner = self.lock();
            let Some(index) = inner.inbox.iter().position(|r| r.id == id && r.owner_command && r.status == status::RUNNING
                && !run.is_empty() && r.draft_run == run) else { return; };
            let record = &inner.inbox[index];
            let auto = inner.config.binding(&record.binding_id).is_some_and(|b| inner.config.effective_mode(b) == MODE_AUTO);
            let record = &mut inner.inbox[index];
            match result {
                Ok(()) => {
                    record.draft = PROJECT_OPENED.into();
                    record.status = status::DRAFTED.into();
                    record.confidence = Some(1.0);
                    record.orbit_only = false;
                    record.needs_human = false;
                    record.draft_run.clear();
                }
                Err(error) => record.stop_owner_command(&error),
            }
            let ready = auto && record.status == status::DRAFTED;
            match self.write_inbox(&mut inner) {
                Ok(()) => ready,
                Err(error) => {
                    log::warn!("dingtalk: could not persist desktop command result: {error}");
                    if let Some(row) = inner.inbox.iter_mut().find(|r| r.id == id) {
                        row.stop_owner_command("电脑指令的结果未能保存，请检查电脑后重新发起");
                    }
                    false
                }
            }
        };
        if auto {
            if let Err(error) = self.send(id, PROJECT_OPENED, true) {
                // The transport persists failures itself. Record preflight errors (limit, revoked
                // binding, etc.) alongside the receipt so the user sees why it is still pending.
                let mut inner = self.lock();
                if let Some(record) = inner.inbox.iter_mut().find(|r| r.id == id && r.status == status::DRAFTED) {
                    record.error = error;
                    self.persist_inbox(&mut inner);
                }
            }
        }
        self.sink.changed();
    }
}
