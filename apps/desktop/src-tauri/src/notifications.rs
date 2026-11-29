use std::collections::{HashSet, VecDeque};

use serde::Deserialize;

pub const MAX_NOTIFICATION_KEYS: usize = 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaskNotificationEvent {
    TurnCompleted,
    UserInputRequested,
    TaskFailed,
}

impl TaskNotificationEvent {
    pub fn copy(self) -> (&'static str, &'static str) {
        match self {
            Self::TurnCompleted => ("Fangcun", "任务已完成。"),
            Self::UserInputRequested => ("Fangcun", "有任务需要你补充信息。"),
            Self::TaskFailed => ("Fangcun", "任务失败，需要查看详情。"),
        }
    }

    fn key_name(self) -> &'static str {
        match self {
            Self::TurnCompleted => "turn_completed",
            Self::UserInputRequested => "user_input_requested",
            Self::TaskFailed => "task_failed",
        }
    }
}

/// Process-local, bounded deduplication. Notification records are deliberately
/// not persisted with task data or user sessions.
#[derive(Default)]
pub struct NotificationDeduper {
    seen: HashSet<String>,
    order: VecDeque<String>,
}

impl NotificationDeduper {
    pub fn first_for(
        &mut self,
        event: TaskNotificationEvent,
        thread_id: &str,
        turn_id: &str,
    ) -> bool {
        let key = format!("{thread_id}:{turn_id}:{}", event.key_name());
        if !self.seen.insert(key.clone()) {
            return false;
        }
        self.order.push_back(key);
        if self.order.len() > MAX_NOTIFICATION_KEYS {
            if let Some(expired) = self.order.pop_front() {
                self.seen.remove(&expired);
            }
        }
        true
    }
}

pub fn valid_event_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_the_required_event_tuple() {
        let mut deduper = NotificationDeduper::default();
        assert!(deduper.first_for(TaskNotificationEvent::TurnCompleted, "thread", "turn"));
        assert!(!deduper.first_for(TaskNotificationEvent::TurnCompleted, "thread", "turn"));
        assert!(deduper.first_for(TaskNotificationEvent::TaskFailed, "thread", "turn"));
        assert!(deduper.first_for(TaskNotificationEvent::TurnCompleted, "thread", "next-turn"));
    }

    #[test]
    fn accepts_only_short_non_path_identifiers() {
        assert!(valid_event_identifier("thread_1.a-2"));
        assert!(!valid_event_identifier("../thread"));
        assert!(!valid_event_identifier(""));
        assert!(!valid_event_identifier(&"a".repeat(161)));
    }
}
