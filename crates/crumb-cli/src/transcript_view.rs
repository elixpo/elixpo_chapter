//! Fast drawing for the full-screen transcript.
//!
//! Three pieces keep scrolling as quick as the terminal's own scrollback:
//!
//! - a per-line wrap cache, so a line is wrapped once per width instead of
//!   on every frame;
//! - a frame painter that lets the terminal shift rows that only moved and
//!   writes just the rows that changed;
//! - a wheel counter that folds a burst of wheel notches into one redraw,
//!   and a frame pacer that draws at most one scroll frame per display
//!   refresh while always drawing where a burst ends.

use std::cell::RefCell;
use std::fmt::{self, Write as _};
use std::io;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// Lines one wheel notch moves.
pub(crate) const WHEEL_LINES: isize = 3;

/// Host command the prompt sends for counted wheel notches.
pub(crate) const WHEEL_HOST_COMMAND: &str = "crumb:transcript-wheel";

static PENDING_WHEEL: AtomicIsize = AtomicIsize::new(0);

/// Counts one wheel notch; `older` scrolls toward earlier output.
pub(crate) fn add_wheel_notch(older: bool) {
    PENDING_WHEEL.fetch_add(if older { 1 } else { -1 }, Ordering::Relaxed);
}

/// Takes the notches counted since the last call.
pub(crate) fn take_wheel_notches() -> isize {
    PENDING_WHEEL.swap(0, Ordering::Relaxed)
}

/// Whether wheel notches are counted but not drawn yet.
pub(crate) fn has_pending_wheel() -> bool {
    PENDING_WHEEL.load(Ordering::Relaxed) != 0
}

/// How many lines `notches` move the view; positive is toward older output.
pub(crate) const fn wheel_lines(notches: isize) -> isize {
    notches.saturating_mul(WHEEL_LINES)
}

/// Shortest time between two scroll frames: about one display refresh.
pub(crate) const SCROLL_FRAME: Duration = Duration::from_millis(16);

static LAST_SCROLL_FRAME: Mutex<Option<Instant>> = Mutex::new(None);

/// How long to wait before the next scroll frame, `since_last` after the
/// previous one.
pub(crate) fn scroll_frame_wait(since_last: Option<Duration>) -> Duration {
    since_last.map_or(Duration::ZERO, |elapsed| {
        SCROLL_FRAME.saturating_sub(elapsed)
    })
}

/// Waits until a scroll frame is due. Returns `false` when more input
/// arrives first: the counted notches then stay for that input, which draws
/// them, so a fast burst paints at most one frame per [`SCROLL_FRAME`] and
/// its last position is always painted.
pub(crate) fn wait_for_scroll_frame() -> io::Result<bool> {
    let last = *LAST_SCROLL_FRAME
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let wait = scroll_frame_wait(last.map(|last| last.elapsed()));
    Ok(!crossterm::event::poll(wait)?)
}

/// Records that a scroll frame was just painted.
pub(crate) fn mark_scroll_frame() {
    *LAST_SCROLL_FRAME
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
}

/// Turns on mouse reports for clicks and the wheel only. Crossterm's
/// `EnableMouseCapture` also asks for every pointer movement, which floods
/// the input queue while scrolling; Crumb reads no movement.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ClickAndWheelCapture;

impl crossterm::Command for ClickAndWheelCapture {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        // Press and release reports (the wheel is a button), then the
        // extended encodings for columns past 223.
        f.write_str("\x1b[?1000h\x1b[?1015h\x1b[?1006h")
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> io::Result<()> {
        crossterm::Command::execute_winapi(&crossterm::event::EnableMouseCapture)
    }

    #[cfg(windows)]
    fn is_ansi_code_supported(&self) -> bool {
        false
    }
}

/// The rows one transcript line wraps to, kept for the width they were
/// wrapped at. A new width wraps again; new text must call `clear`.
#[derive(Default)]
pub(crate) struct WrapCache(RefCell<Option<(usize, Vec<String>)>>);

impl WrapCache {
    pub(crate) fn rows(&self, text: &str, width: usize) -> Vec<String> {
        self.with(text, width, <[String]>::to_vec)
    }

    pub(crate) fn row_count(&self, text: &str, width: usize) -> usize {
        self.with(text, width, <[String]>::len)
    }

    pub(crate) fn clear(&self) {
        self.0.borrow_mut().take();
    }

    fn with<T>(&self, text: &str, width: usize, read: impl FnOnce(&[String]) -> T) -> T {
        let mut cache = self.0.borrow_mut();
        if cache.as_ref().is_none_or(|(cached, _)| *cached != width) {
            *cache = Some((width, crumb_ui::wrap_styled_line(text, width)));
        }
        read(cache.as_ref().map_or(&[], |(_, rows)| rows.as_slice()))
    }
}

/// Where a frame is drawn.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct FrameArea {
    /// Screen row of the first frame row.
    pub(crate) top: u16,
    pub(crate) width: usize,
    /// Leading rows that scroll together: the transcript, not the task panel.
    pub(crate) scroll_rows: usize,
}

struct Painted {
    area: FrameArea,
    rows: Vec<String>,
}

static PAINTED: Mutex<Option<Painted>> = Mutex::new(None);

/// Forgets what is on screen, so the next frame is drawn in full. Called
/// before anything else writes into the transcript rows.
pub(crate) fn invalidate() {
    *PAINTED.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

/// Writes `rows` to `out`, one per screen row from `area.top`. With `reuse`,
/// rows already on screen from the last frame are shifted or kept instead of
/// written again.
pub(crate) fn paint(out: &mut String, area: FrameArea, rows: &[String], reuse: bool) {
    let mut painted = PAINTED.lock().unwrap_or_else(PoisonError::into_inner);
    let previous = painted
        .as_ref()
        .filter(|painted| reuse && painted.area == area && painted.rows.len() == rows.len())
        .map(|painted| painted.rows.as_slice());
    write_frame(out, area, previous, rows);
    *painted = Some(Painted {
        area,
        rows: rows.to_vec(),
    });
}

/// Writes a frame. Without `previous` every row is written; with it, rows
/// that only moved are shifted by the terminal and only changed rows are
/// written.
pub(crate) fn write_frame(
    out: &mut String,
    area: FrameArea,
    previous: Option<&[String]>,
    rows: &[String],
) {
    let Some(previous) = previous.filter(|previous| previous.len() == rows.len()) else {
        for (index, text) in rows.iter().enumerate() {
            write_row(out, area.top, index, text);
        }
        return;
    };
    let scroll_rows = area.scroll_rows.min(rows.len());
    let mut on_screen = previous.iter().map(String::as_str).collect::<Vec<_>>();
    if let Some(shift) = best_shift(&previous[..scroll_rows], &rows[..scroll_rows]) {
        write_shift(out, area.top, scroll_rows, shift);
        apply_shift(&mut on_screen[..scroll_rows], shift);
    }
    for (index, text) in rows.iter().enumerate() {
        if on_screen[index] != text.as_str() {
            write_row(out, area.top, index, text);
        }
    }
}

/// The smallest shift that lines up at least half of the old rows with the
/// new ones. Positive moves content down (toward older output), negative
/// moves it up.
pub(crate) fn best_shift(previous: &[String], rows: &[String]) -> Option<isize> {
    let len = rows.len().min(previous.len());
    let needed = (len / 2).max(2);
    for distance in 1..len {
        let overlap = len - distance;
        if overlap < needed {
            break;
        }
        let meaningful = |slice: &[String]| slice.iter().any(|row| !row.is_empty());
        if previous[..overlap] == rows[distance..len] && meaningful(&rows[distance..len]) {
            return isize::try_from(distance).ok();
        }
        if previous[distance..len] == rows[..overlap] && meaningful(&rows[..overlap]) {
            return isize::try_from(distance).ok().map(|distance| -distance);
        }
    }
    None
}

fn apply_shift(rows: &mut [&str], shift: isize) {
    let distance = shift.unsigned_abs().min(rows.len());
    if shift > 0 {
        rows.rotate_right(distance);
        rows[..distance].fill("");
    } else {
        rows.rotate_left(distance);
        let len = rows.len();
        rows[len - distance..].fill("");
    }
}

fn write_shift(out: &mut String, top: u16, scroll_rows: usize, shift: isize) {
    let first = usize::from(top) + 1;
    let last = usize::from(top) + scroll_rows;
    let command = if shift > 0 { 'T' } else { 'S' };
    let _ = write!(
        out,
        "\x1b[0m\x1b[{first};{last}r\x1b[{}{command}\x1b[r",
        shift.unsigned_abs()
    );
}

fn write_row(out: &mut String, top: u16, index: usize, text: &str) {
    let _ = write!(
        out,
        "\x1b[{};1H{text}\x1b[0m\x1b[K",
        usize::from(top) + index + 1
    );
}

/// The bytes the earlier renderer wrote for a frame: every row cleared and
/// then drawn again. Kept to measure the new painter against.
#[cfg(test)]
pub(crate) fn full_redraw_bytes(area: FrameArea, rows: &[String]) -> usize {
    let mut out = String::new();
    for index in 0..rows.len() {
        let _ = write!(out, "\x1b[{};1H\x1b[2K", usize::from(area.top) + index + 1);
    }
    for (index, text) in rows.iter().enumerate() {
        let _ = write!(out, "\x1b[{};1H{text}", usize::from(area.top) + index + 1);
    }
    out.len()
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{
        ClickAndWheelCapture, FrameArea, SCROLL_FRAME, WrapCache, apply_shift, best_shift,
        scroll_frame_wait, wheel_lines, write_frame,
    };

    fn rows(range: std::ops::Range<usize>) -> Vec<String> {
        range.map(|index| format!("line {index}")).collect()
    }

    const AREA: FrameArea = FrameArea {
        top: 2,
        width: 80,
        scroll_rows: 10,
    };

    #[test]
    fn wrap_cache_rewraps_only_for_a_new_width() {
        let cache = WrapCache::default();
        let text = "abcdefghij".repeat(3);
        assert_eq!(cache.row_count(&text, 10), 3);
        assert_eq!(cache.rows(&text, 10)[0], "abcdefghij");
        assert_eq!(cache.row_count(&text, 15), 2);
        cache.clear();
        assert_eq!(cache.row_count("short", 15), 1);
    }

    #[test]
    fn wheel_notches_become_three_lines_each() {
        assert_eq!(wheel_lines(2), 6);
        assert_eq!(wheel_lines(-2), -6);
        assert_eq!(wheel_lines(0), 0);
    }

    #[test]
    fn scroll_frames_are_paced_to_the_display() {
        assert_eq!(scroll_frame_wait(None), Duration::ZERO);
        assert_eq!(
            scroll_frame_wait(Some(Duration::from_millis(40))),
            Duration::ZERO
        );
        assert_eq!(
            scroll_frame_wait(Some(Duration::from_millis(6))),
            SCROLL_FRAME.saturating_sub(Duration::from_millis(6))
        );
    }

    #[test]
    fn mouse_capture_asks_for_clicks_and_the_wheel_but_not_movement() {
        let mut sequence = String::new();
        crossterm::Command::write_ansi(&ClickAndWheelCapture, &mut sequence)
            .expect("writes to a string");
        assert!(sequence.contains("?1000h") && sequence.contains("?1006h"));
        assert!(!sequence.contains("?1003h") && !sequence.contains("?1002h"));
    }

    #[test]
    fn shift_is_found_in_both_directions() {
        let before = rows(10..20);
        assert_eq!(best_shift(&before, &rows(7..17)), Some(3));
        assert_eq!(best_shift(&before, &rows(13..23)), Some(-3));
        assert_eq!(best_shift(&before, &rows(40..50)), None);
        assert_eq!(best_shift(&before, &before), None);
    }

    #[test]
    fn blank_rows_never_count_as_a_shift() {
        let blank = vec![String::new(); 10];
        assert_eq!(best_shift(&blank, &blank), None);
    }

    #[test]
    fn applied_shift_leaves_blank_rows_where_the_terminal_does() {
        let mut screen = vec!["a", "b", "c", "d"];
        apply_shift(&mut screen, 1);
        assert_eq!(screen, ["", "a", "b", "c"]);
        apply_shift(&mut screen, -2);
        assert_eq!(screen, ["b", "c", "", ""]);
    }

    #[test]
    fn scrolling_writes_only_the_uncovered_rows() {
        let (before, after) = (rows(10..20), rows(7..17));
        let mut out = String::new();
        write_frame(&mut out, AREA, Some(before.as_slice()), &after);
        assert!(out.contains("\x1b[3;12r\x1b[3T"));
        assert_eq!(out.matches("1H").count(), 3);
        assert!(out.contains("line 7") && out.contains("line 9"));
        assert!(!out.contains("line 10"));
    }

    #[test]
    fn unchanged_frame_writes_nothing() {
        let frame = rows(0..10);
        let mut out = String::new();
        write_frame(&mut out, AREA, Some(frame.as_slice()), &frame);
        assert_eq!(out, String::new());
    }

    #[test]
    fn a_frame_without_history_is_drawn_in_full() {
        let frame = rows(0..10);
        let mut out = String::new();
        write_frame(&mut out, AREA, None, &frame);
        assert_eq!(out.matches("\x1b[K").count(), 10);
        assert!(out.starts_with("\x1b[3;1Hline 0"));
    }

    #[test]
    fn rows_below_the_scroll_area_are_diffed_not_shifted() {
        let mut before = rows(10..20);
        before.push("panel".to_owned());
        let mut after = rows(7..17);
        after.push("panel".to_owned());
        let mut out = String::new();
        write_frame(&mut out, AREA, Some(before.as_slice()), &after);
        assert!(!out.contains("panel"));
    }
}
