//! The line editor for follow-ups typed while an agent turn runs.
//!
//! Reedline owns the terminal only between turns, so this gives the steering
//! line the same everyday editing: cursor and word motions, history, new
//! lines and paste.

use std::sync::Mutex;

use crossterm::event::{KeyCode, KeyModifiers};

/// Follow-ups sent this session, oldest first, shared by every turn.
static HISTORY: Mutex<Vec<String>> = Mutex::new(Vec::new());
const HISTORY_LIMIT: usize = 100;

/// Shown in place of a new line, which the single input row cannot show.
const NEWLINE_MARK: char = '↵';

#[derive(Debug, Default)]
pub(crate) struct SteeringLine {
    text: String,
    /// Byte offset, always on a character boundary.
    cursor: usize,
    max_bytes: usize,
    /// Position while browsing history, and the text typed before browsing.
    history_index: Option<usize>,
    draft: String,
}

impl SteeringLine {
    pub(crate) fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            ..Self::default()
        }
    }

    #[cfg(test)]
    pub(crate) fn as_str(&self) -> &str {
        &self.text
    }

    pub(crate) const fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    pub(crate) fn clear(&mut self) {
        self.text.clear();
        self.cursor = 0;
        self.history_index = None;
    }

    /// Takes the text to send and remembers it for Up.
    pub(crate) fn take(&mut self) -> String {
        let text = std::mem::take(&mut self.text);
        self.clear();
        remember(&text);
        text
    }

    /// Inserts pasted text at the cursor. Returns false when it had to be
    /// cut to fit the steering limit.
    pub(crate) fn insert_paste(&mut self, paste: &str) -> bool {
        let normalized = paste.replace("\r\n", "\n").replace('\r', "\n");
        let cleaned = normalized
            .chars()
            .map(|character| if character == '\t' { ' ' } else { character })
            .filter(|character| *character == '\n' || !character.is_control())
            .collect::<String>();
        self.insert(&cleaned)
    }

    /// Applies an editing key. Returns false for keys it does not edit with,
    /// so the caller can handle them.
    pub(crate) fn edit(&mut self, code: KeyCode, modifiers: KeyModifiers) -> bool {
        let control = modifiers.contains(KeyModifiers::CONTROL);
        let alt = modifiers.contains(KeyModifiers::ALT);
        match code {
            KeyCode::Enter if modifiers.intersects(KeyModifiers::SHIFT | KeyModifiers::ALT) => {
                self.insert("\n");
            }
            KeyCode::Char('j') if control => {
                self.insert("\n");
            }
            KeyCode::Backspace if control || alt => self.delete_word_before(),
            KeyCode::Char('w') if control => self.delete_word_before(),
            KeyCode::Backspace => {
                if let Some(previous) = self.previous_boundary() {
                    self.text.drain(previous..self.cursor);
                    self.cursor = previous;
                }
            }
            KeyCode::Delete => {
                if let Some(next) = self.next_boundary() {
                    self.text.drain(self.cursor..next);
                }
            }
            KeyCode::Left if control || alt => self.cursor = self.word_start_before(),
            KeyCode::Right if control || alt => self.cursor = self.word_end_after(),
            KeyCode::Char('b') if alt => self.cursor = self.word_start_before(),
            KeyCode::Char('f') if alt => self.cursor = self.word_end_after(),
            KeyCode::Left => self.cursor = self.previous_boundary().unwrap_or(self.cursor),
            KeyCode::Right => self.cursor = self.next_boundary().unwrap_or(self.cursor),
            KeyCode::Home => self.cursor = 0,
            KeyCode::Char('a') if control => self.cursor = 0,
            KeyCode::End => self.cursor = self.text.len(),
            KeyCode::Char('e') if control => self.cursor = self.text.len(),
            KeyCode::Char('u') if control => self.clear(),
            KeyCode::Char('k') if control => self.text.truncate(self.cursor),
            KeyCode::Up => self.history_previous(),
            KeyCode::Down => self.history_next(),
            KeyCode::Char(character) if !control && !alt => {
                self.insert(character.encode_utf8(&mut [0; 4]));
            }
            _ => return false,
        }
        true
    }

    /// The part of the text that fits `width` columns, with new lines
    /// marked, and the cursor's column within it. The view follows the
    /// cursor when the text is wider than the row.
    pub(crate) fn view(&self, width: usize) -> (String, usize) {
        let shown = self
            .text
            .chars()
            .map(|character| {
                if character == '\n' {
                    NEWLINE_MARK
                } else {
                    character
                }
            })
            .collect::<Vec<_>>();
        let cursor = self.text[..self.cursor].chars().count();
        let width = width.max(1);
        let start = (cursor + 1).saturating_sub(width);
        let visible = shown.iter().skip(start).take(width).collect::<String>();
        (visible, cursor - start)
    }

    fn insert(&mut self, text: &str) -> bool {
        let room = self.max_bytes.saturating_sub(self.text.len());
        let mut end = text.len().min(room);
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        self.text.insert_str(self.cursor, &text[..end]);
        self.cursor += end;
        self.history_index = None;
        end == text.len()
    }

    fn previous_boundary(&self) -> Option<usize> {
        self.text[..self.cursor]
            .char_indices()
            .next_back()
            .map(|(index, _)| index)
    }

    fn next_boundary(&self) -> Option<usize> {
        self.text[self.cursor..]
            .chars()
            .next()
            .map(|character| self.cursor + character.len_utf8())
    }

    fn word_start_before(&self) -> usize {
        let before = &self.text[..self.cursor];
        let trimmed = before.trim_end();
        trimmed
            .char_indices()
            .rev()
            .find(|(_, character)| character.is_whitespace())
            .map_or(0, |(index, character)| index + character.len_utf8())
    }

    fn word_end_after(&self) -> usize {
        let after = &self.text[self.cursor..];
        let skipped = after.len() - after.trim_start().len();
        let rest = &after[skipped..];
        let word = rest
            .char_indices()
            .find(|(_, character)| character.is_whitespace())
            .map_or(rest.len(), |(index, _)| index);
        self.cursor + skipped + word
    }

    fn delete_word_before(&mut self) {
        let start = self.word_start_before();
        self.text.drain(start..self.cursor);
        self.cursor = start;
    }

    fn history_previous(&mut self) {
        let history = HISTORY
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let index = match self.history_index {
            None if history.is_empty() => return,
            None => {
                self.draft = self.text.clone();
                history.len() - 1
            }
            Some(index) => index.saturating_sub(1),
        };
        let entry = history[index].clone();
        drop(history);
        self.show_history_entry(Some(index), entry);
    }

    fn history_next(&mut self) {
        let Some(index) = self.history_index else {
            return;
        };
        let history = HISTORY
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let next = history.get(index + 1).cloned();
        drop(history);
        if let Some(entry) = next {
            self.show_history_entry(Some(index + 1), entry);
        } else {
            let draft = std::mem::take(&mut self.draft);
            self.show_history_entry(None, draft);
        }
    }

    fn show_history_entry(&mut self, index: Option<usize>, entry: String) {
        self.text = entry;
        self.cursor = self.text.len();
        self.history_index = index;
    }
}

fn remember(text: &str) {
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let mut history = HISTORY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if history.last().is_some_and(|last| last == text) {
        return;
    }
    history.push(text.to_owned());
    if history.len() > HISTORY_LIMIT {
        history.remove(0);
    }
}

#[cfg(test)]
mod tests {
    use crossterm::event::{KeyCode, KeyModifiers};

    use super::SteeringLine;

    fn typed(text: &str) -> SteeringLine {
        let mut line = SteeringLine::new(1024);
        for character in text.chars() {
            assert!(line.edit(KeyCode::Char(character), KeyModifiers::NONE));
        }
        line
    }

    #[test]
    fn the_cursor_moves_and_edits_in_place() {
        let mut line = typed("fix the tst");
        line.edit(KeyCode::Left, KeyModifiers::NONE);
        line.edit(KeyCode::Char('e'), KeyModifiers::NONE);
        assert_eq!(line.as_str(), "fix the tset");
        line.edit(KeyCode::Home, KeyModifiers::NONE);
        line.edit(KeyCode::Delete, KeyModifiers::NONE);
        line.edit(KeyCode::Char('F'), KeyModifiers::NONE);
        assert_eq!(line.as_str(), "Fix the tset");
        line.edit(KeyCode::End, KeyModifiers::NONE);
        line.edit(KeyCode::Backspace, KeyModifiers::NONE);
        assert_eq!(line.as_str(), "Fix the tse");
    }

    #[test]
    fn word_motions_and_ctrl_w_work_on_words() {
        let mut line = typed("run the slow tests");
        line.edit(KeyCode::Char('w'), KeyModifiers::CONTROL);
        assert_eq!(line.as_str(), "run the slow ");
        line.edit(KeyCode::Left, KeyModifiers::CONTROL);
        assert_eq!(line.view(80).1, "run the ".len());
        line.edit(KeyCode::Left, KeyModifiers::ALT);
        line.edit(KeyCode::Right, KeyModifiers::CONTROL);
        assert_eq!(line.view(80).1, "run the".len());
        line.edit(KeyCode::Char('k'), KeyModifiers::CONTROL);
        assert_eq!(line.as_str(), "run the");
    }

    #[test]
    fn shift_enter_and_paste_keep_new_lines_in_one_message() {
        let mut line = typed("first");
        assert!(line.edit(KeyCode::Enter, KeyModifiers::SHIFT));
        assert!(line.insert_paste("second\r\nthird\tend\x07"));
        assert_eq!(line.as_str(), "first\nsecond\nthird end");
        assert_eq!(line.view(80).0, "first↵second↵third end");
        // Plain Enter submits, so the editor leaves it to the caller.
        assert!(!line.edit(KeyCode::Enter, KeyModifiers::NONE));
        line.edit(KeyCode::Char('u'), KeyModifiers::CONTROL);
        assert!(line.is_empty());
    }

    #[test]
    fn a_paste_past_the_limit_is_cut_on_a_character_boundary() {
        let mut line = SteeringLine::new(5);
        assert!(!line.insert_paste("abcdé"));
        assert_eq!(line.as_str(), "abcd");
    }

    #[test]
    fn the_view_follows_the_cursor_on_long_text() {
        let line = typed("abcdefghij");
        assert_eq!(line.view(4), ("hij".to_owned(), 3));
        let mut line = typed("abcdefghij");
        line.edit(KeyCode::Home, KeyModifiers::NONE);
        assert_eq!(line.view(4), ("abcd".to_owned(), 0));
    }

    // The only test that sends, so the shared history holds just these.
    #[test]
    fn up_and_down_walk_through_sent_follow_ups() {
        let mut first = typed("history one");
        first.take();
        let mut second = typed("history two");
        second.take();
        let mut line = typed("draft");
        line.edit(KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(line.as_str(), "history two");
        line.edit(KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(line.as_str(), "history one");
        line.edit(KeyCode::Down, KeyModifiers::NONE);
        line.edit(KeyCode::Down, KeyModifiers::NONE);
        assert_eq!(line.as_str(), "draft");
    }
}
