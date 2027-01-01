//! Bounded, in-memory follow-up steering for active agent turns.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::{Result, bail};

/// Messages for a turn that is already running, read between model steps.
/// Kept in memory only.
#[derive(Clone, Default)]
pub struct TurnInbox(Arc<Mutex<Vec<String>>>);

impl TurnInbox {
    /// # Errors
    ///
    /// Returns an error when the unread messages would pass either limit.
    pub fn push(&self, message: &str, max_messages: usize, max_bytes: usize) -> Result<()> {
        let mut messages = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        let bytes = messages.iter().map(String::len).sum::<usize>();
        if messages.len() >= max_messages || bytes.saturating_add(message.len()) > max_bytes {
            bail!("steering queue limit reached");
        }
        messages.push(message.to_owned());
        Ok(())
    }

    /// Removes the unread messages, oldest first.
    #[must_use]
    pub fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

/// User-selected update behavior for an active turn's follow-up queue.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SteeringAction {
    Steer,
    Queue,
    Replace,
}

/// In-memory steering queue. Its contents are deliberately neither persisted
/// nor exposed through `Debug`.
pub struct SteeringQueue {
    messages: VecDeque<String>,
    bytes: usize,
    max_messages: usize,
    max_bytes: usize,
}

impl SteeringQueue {
    /// Creates a queue with caller-owned hard limits.
    ///
    /// # Errors
    ///
    /// Returns an error when either limit is zero.
    pub fn new(max_messages: usize, max_bytes: usize) -> Result<Self> {
        if max_messages == 0 || max_bytes == 0 {
            bail!("steering queue limits must be positive");
        }
        Ok(Self {
            messages: VecDeque::new(),
            bytes: 0,
            max_messages,
            max_bytes,
        })
    }

    /// Applies a queue or replace operation without persisting message text.
    ///
    /// # Errors
    ///
    /// Returns an error for empty input or when the configured limit would be
    /// exceeded. A rejected operation leaves the queue unchanged.
    pub fn submit(&mut self, action: SteeringAction, message: &str) -> Result<()> {
        let message = message.trim();
        if message.is_empty() {
            bail!("steering message cannot be empty");
        }
        if message.len() > self.max_bytes {
            bail!("steering message exceeds the queue byte limit");
        }
        let (next_messages, next_bytes) = match action {
            SteeringAction::Steer | SteeringAction::Queue => (
                self.messages.len().saturating_add(1),
                self.bytes.saturating_add(message.len()),
            ),
            SteeringAction::Replace => (1, message.len()),
        };
        if next_messages > self.max_messages || next_bytes > self.max_bytes {
            bail!("steering queue limit reached");
        }
        if action == SteeringAction::Replace {
            self.messages.clear();
            self.bytes = 0;
        }
        if action == SteeringAction::Steer {
            self.messages.push_front(message.to_owned());
        } else {
            self.messages.push_back(message.to_owned());
        }
        self.bytes += message.len();
        Ok(())
    }

    #[must_use]
    pub fn pop(&mut self) -> Option<String> {
        let message = self.messages.pop_front()?;
        self.bytes = self.bytes.saturating_sub(message.len());
        Some(message)
    }

    /// `(max_messages, max_bytes)`.
    #[must_use]
    pub fn limits(&self) -> (usize, usize) {
        (self.max_messages, self.max_bytes)
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.messages.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.messages.is_empty()
    }

    pub fn clear(&mut self) {
        self.messages.clear();
        self.bytes = 0;
    }

    /// The queued messages in the order they will run.
    pub fn iter(&self) -> impl Iterator<Item = &str> {
        self.messages.iter().map(String::as_str)
    }

    /// The message at zero-based `index`, if there is one.
    #[must_use]
    pub fn get(&self, index: usize) -> Option<&str> {
        self.messages.get(index).map(String::as_str)
    }

    /// Replaces the message at zero-based `index`, keeping its place.
    ///
    /// # Errors
    ///
    /// Returns an error when `index` is out of range, the new text is empty,
    /// or the queue's byte limit would be exceeded. A rejected edit leaves the
    /// queue unchanged.
    pub fn replace_at(&mut self, index: usize, message: &str) -> Result<()> {
        let message = message.trim();
        if message.is_empty() {
            bail!("steering message cannot be empty");
        }
        let Some(current) = self.messages.get(index) else {
            bail!("no queued message {}", index.saturating_add(1));
        };
        let next_bytes = self
            .bytes
            .saturating_sub(current.len())
            .saturating_add(message.len());
        if next_bytes > self.max_bytes {
            bail!("steering queue limit reached");
        }
        message.clone_into(&mut self.messages[index]);
        self.bytes = next_bytes;
        Ok(())
    }

    /// Removes and returns the message at zero-based `index`.
    pub fn remove(&mut self, index: usize) -> Option<String> {
        let message = self.messages.remove(index)?;
        self.bytes = self.bytes.saturating_sub(message.len());
        Some(message)
    }

    /// Moves the message at zero-based `from` so it runs at position `to`.
    ///
    /// # Errors
    ///
    /// Returns an error when either position is out of range; the queue is
    /// then unchanged.
    pub fn move_item(&mut self, from: usize, to: usize) -> Result<()> {
        if from >= self.messages.len() || to >= self.messages.len() {
            bail!("queue positions run from 1 to {}", self.messages.len());
        }
        if let Some(message) = self.messages.remove(from) {
            self.messages.insert(to, message);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_inbox_is_bounded_and_drains_in_order() {
        let inbox = super::TurnInbox::default();
        inbox.push("one", 2, 16).expect("first");
        inbox.push("two", 2, 16).expect("second");
        assert!(inbox.push("three", 2, 16).is_err());
        assert_eq!(inbox.take(), ["one", "two"]);
        assert_eq!(inbox.take().len(), 0);
    }
    use super::{SteeringAction, SteeringQueue};

    #[test]
    fn queue_preserves_order_within_limits() {
        let mut queue = SteeringQueue::new(2, 16).expect("valid limits");
        queue
            .submit(SteeringAction::Queue, "first")
            .expect("first message queues");
        queue
            .submit(SteeringAction::Queue, "second")
            .expect("second message queues");
        assert_eq!(queue.pop().as_deref(), Some("first"));
        assert_eq!(queue.pop().as_deref(), Some("second"));
    }

    #[test]
    fn replace_discards_pending_messages() {
        let mut queue = SteeringQueue::new(2, 16).expect("valid limits");
        queue
            .submit(SteeringAction::Queue, "first")
            .expect("message queues");
        queue
            .submit(SteeringAction::Replace, "new")
            .expect("message replaces queue");
        assert_eq!(queue.len(), 1);
        assert_eq!(queue.pop().as_deref(), Some("new"));
    }

    #[test]
    fn steer_runs_before_queued_follow_ups() {
        let mut queue = SteeringQueue::new(3, 32).expect("valid limits");
        queue
            .submit(SteeringAction::Queue, "later")
            .expect("follow-up queues");
        queue
            .submit(SteeringAction::Steer, "now")
            .expect("steering message queues first");

        assert_eq!(queue.pop().as_deref(), Some("now"));
        assert_eq!(queue.pop().as_deref(), Some("later"));
    }

    #[test]
    fn queued_messages_can_be_listed_edited_removed_and_moved() {
        let mut queue = SteeringQueue::new(3, 32).expect("valid limits");
        for message in ["one", "two", "three"] {
            queue
                .submit(SteeringAction::Queue, message)
                .expect("message queues");
        }
        assert_eq!(queue.iter().collect::<Vec<_>>(), ["one", "two", "three"]);
        assert_eq!(queue.get(1), Some("two"));

        queue.replace_at(1, "  2  ").expect("edit fits");
        assert_eq!(queue.get(1), Some("2"));

        queue.move_item(2, 0).expect("positions are valid");
        assert_eq!(queue.iter().collect::<Vec<_>>(), ["three", "one", "2"]);

        assert_eq!(queue.remove(1).as_deref(), Some("one"));
        assert_eq!(queue.iter().collect::<Vec<_>>(), ["three", "2"]);
        assert_eq!(queue.remove(5), None);

        // The freed bytes can be used again.
        queue
            .submit(SteeringAction::Queue, "a much longer one")
            .expect("message fits after the removal");
    }

    #[test]
    fn rejected_edits_and_moves_leave_the_queue_unchanged() {
        let mut queue = SteeringQueue::new(2, 10).expect("valid limits");
        queue
            .submit(SteeringAction::Queue, "abc")
            .expect("message queues");
        queue
            .submit(SteeringAction::Queue, "def")
            .expect("message queues");

        assert!(queue.replace_at(0, "far too long").is_err());
        assert!(queue.replace_at(0, "   ").is_err());
        assert!(queue.replace_at(2, "x").is_err());
        assert!(queue.move_item(0, 2).is_err());
        assert_eq!(queue.iter().collect::<Vec<_>>(), ["abc", "def"]);

        // The byte count still matches: an edit to the limit fits.
        queue.replace_at(0, "abcdefg").expect("edit fits exactly");
        assert!(queue.replace_at(1, "defg").is_err());
    }

    #[test]
    fn rejected_submit_does_not_mutate_the_queue() {
        let mut queue = SteeringQueue::new(1, 8).expect("valid limits");
        queue
            .submit(SteeringAction::Queue, "kept")
            .expect("message queues");
        assert!(queue.submit(SteeringAction::Queue, "extra").is_err());
        assert_eq!(queue.pop().as_deref(), Some("kept"));
    }
}
