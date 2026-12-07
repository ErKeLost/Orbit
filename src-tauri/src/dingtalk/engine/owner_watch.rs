use super::*;

const POLL_INTERVAL: Duration = Duration::from_secs(12);
// A short overlap catches messages that become visible just after a successful history read.
const OVERLAP_MS: i64 = 3_000;
const MAX_FETCHES: usize = 4;

#[derive(Clone, Default)]
pub(super) struct Cursor {
    granted_at: i64,
    end: Option<i64>,
    failures: u32,
    retry_at: Option<Instant>,
    error: Option<String>,
}

impl Cursor {
    fn fail(&mut self, error: String) {
        self.failures = self.failures.saturating_add(1);
        let delay = 12 * (1_u64 << self.failures.saturating_sub(1).min(3));
        self.retry_at = Some(Instant::now() + Duration::from_secs(delay.min(60)));
        self.error = Some(error);
    }
}

pub(super) enum Source<'a> {
    Event { generation: u64, token: u64 },
    History { generation: u64, binding: &'a str, granted_at: i64 },
}

impl Source<'_> {
    pub(super) fn accepts(&self, inner: &Inner, message: &Incoming) -> bool {
        match self {
            Self::Event { generation, token } => (inner.generation, inner.token) == (*generation, *token),
            Self::History { generation, binding, granted_at } => {
                inner.generation == *generation && inner.config.enabled && message.owner_command
                    && message.created_at >= *granted_at && inner.owner_grants.get(*binding) == Some(granted_at)
                    && inner.config.binding(binding).is_some_and(|b| b.enabled && b.conversation_id == message.conversation_id
                        && !b.owner_computer.is_empty() && b.owner_computer == message.owner_profile)
            }
        }
    }
}

impl Inner {
    pub(super) fn refresh_owner_grants(&mut self, next: &Config, reset: bool) {
        let now = now_ms();
        self.owner_grants = next.bindings.iter().filter(|b| next.enabled && b.enabled && !b.owner_computer.is_empty()).map(|b| {
            let kept = !reset && self.config.enabled && self.config.binding(&b.id).is_some_and(|old|
                old.enabled && old.owner_computer == b.owner_computer && old.cwd == b.cwd && old.conversation_id == b.conversation_id);
            let since = kept.then(|| self.owner_grants.get(&b.id).copied()).flatten().unwrap_or(now);
            (b.id.clone(), since)
        }).collect();
    }
}

impl Core {
    pub(super) fn dispatch_incoming(self: &Arc<Self>, message: Incoming, source: Source<'_>) {
        if let Some((id, run)) = self.intake_from(message, Some(source)) {
            let core = self.clone();
            thread::spawn(move || {
                let opened = core.open_bound_project(&id, &run);
                core.finish_owner_command(&id, &run, opened);
            });
        }
    }

    pub(super) fn watch_owner_commands(self: Arc<Self>, generation: u64) {
        let mut cursors = HashMap::new();
        while self.is_current(generation) {
            let error = self.poll_owner_commands(generation, &mut cursors, owner_history::fetch, |message, source| {
                self.dispatch_incoming(message, source);
            }).err().unwrap_or_default();
            let mut inner = self.lock();
            if inner.generation != generation { return; }
            if inner.listener.owner_command_error != error {
                inner.listener.owner_command_error = error;
                drop(inner);
                self.sink.changed();
            } else {
                drop(inner);
            }
            thread::sleep(POLL_INTERVAL);
        }
    }

    pub(super) fn poll_owner_commands(
        &self, generation: u64, cursors: &mut HashMap<String, Cursor>,
        fetch: impl Fn(&Path, &str, &str, i64, i64) -> Result<Vec<Incoming>, String> + Sync,
        accept: impl Fn(Incoming, Source<'_>) + Sync,
    ) -> Result<(), String> {
        {
            let inner = self.lock();
            cursors.retain(|id, cursor| inner.owner_grants.get(id) == Some(&cursor.granted_at));
            if inner.generation != generation || inner.owner_grants.is_empty() { return Ok(()); }
        }
        let (config, owner, grants) = {
            let (inner, owner) = self.verified_owner()?;
            if inner.generation != generation || !inner.config.enabled { return Ok(()); }
            (inner.config.clone(), owner, inner.owner_grants.clone())
        };
        let program = dws::resolve(&config.dws_path, &self.dir)?.path;
        let mut jobs = Vec::new();
        for binding in config.bindings.iter().filter(|b| b.enabled && b.owner_computer == owner) {
            let Some(&granted_at) = grants.get(&binding.id) else { continue };
            let cursor = cursors.entry(binding.id.clone()).or_insert_with(|| Cursor { granted_at, ..Default::default() });
            if cursor.retry_at.is_none_or(|deadline| deadline <= Instant::now()) {
                jobs.push((binding, cursor.end, granted_at));
            }
        }
        // The longest-waiting groups go first. A failed group keeps its own backoff.
        jobs.sort_by_key(|(_, last_end, _)| *last_end);
        let queue = Mutex::new(jobs.iter());
        let (tx, rx) = std::sync::mpsc::channel();
        thread::scope(|threads| {
            for _ in 0..MAX_FETCHES.min(jobs.len()) {
                let tx = tx.clone();
                let (queue, program, owner, fetch, accept) = (&queue, &program, &owner, &fetch, &accept);
                threads.spawn(move || loop {
                    let Some(&(binding, last_end, granted_at)) = queue.lock().unwrap().next() else { break };
                    let end = now_ms();
                    let age = config.max_message_age_secs.min(600) as i64 * 1_000;
                    let start = last_end.map(|last| last - OVERLAP_MS).unwrap_or(granted_at).max(granted_at).max(end - age);
                    if start >= end { continue; }
                    {
                        let inner = self.lock();
                        if inner.generation != generation || inner.owner_grants.get(&binding.id) != Some(&granted_at) { continue; }
                    }
                    let result = fetch(program, owner, &binding.conversation_id, start, end).map(|messages| {
                        for message in messages {
                            if message.created_at >= start && message.created_at < end && message.owner_profile == *owner
                                && message.conversation_id == binding.conversation_id && message.owner_command {
                                accept(message, Source::History { generation, binding: &binding.id, granted_at });
                            }
                        }
                        end
                    });
                    let _ = tx.send((binding.id.clone(), result));
                });
            }
            drop(tx);
            for (id, result) in rx {
                if let Some(cursor) = cursors.get_mut(&id) {
                    match result {
                        Ok(end) => *cursor = Cursor { end: Some(end), granted_at: cursor.granted_at, ..Default::default() },
                        Err(error) => cursor.fail(error),
                    }
                }
            }
        });
        let inner = self.lock();
        cursors.iter().find_map(|(id, cursor)| {
            inner.config.binding(id).filter(|b| b.owner_computer == owner && inner.owner_grants.get(id) == Some(&cursor.granted_at))?;
            cursor.error.clone()
        }).map_or(Ok(()), Err)
    }
}
