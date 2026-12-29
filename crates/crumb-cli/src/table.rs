//! Boxed tables for command output, indented like the rest of it.

use unicode_width::UnicodeWidthStr;

const INDENT: &str = "  ";
const MIN_COLUMN: usize = 4;

/// The terminal's width, or a readable default when there is none.
pub(crate) fn terminal_width() -> usize {
    crossterm::terminal::size().map_or(100, |(columns, _)| usize::from(columns))
}

/// Draws `rows` under `headers`, cutting the widest columns to fit `width`.
pub(crate) fn render(headers: &[&str], rows: &[Vec<String>], width: usize) -> String {
    let rows = rows
        .iter()
        .map(|row| row.iter().map(|cell| clean(cell)).collect::<Vec<_>>())
        .collect::<Vec<_>>();
    let mut columns = headers
        .iter()
        .enumerate()
        .map(|(index, header)| {
            rows.iter()
                .filter_map(|row| row.get(index))
                .map(|cell| cell.width())
                .fold(header.width(), usize::max)
        })
        .collect::<Vec<_>>();
    // Each column costs two spaces and a border, plus the closing border.
    let frame = INDENT.len() + 3 * columns.len() + 1;
    while frame + columns.iter().sum::<usize>() > width {
        match columns.iter_mut().max() {
            Some(widest) if *widest > MIN_COLUMN => *widest -= 1,
            _ => break,
        }
    }
    let rule = |left: char, middle: &str, right: char| {
        let parts = columns
            .iter()
            .map(|column| "─".repeat(column + 2))
            .collect::<Vec<_>>();
        format!("{INDENT}{left}{}{right}", parts.join(middle))
    };
    let line = |cells: &[&str]| {
        let parts = columns
            .iter()
            .enumerate()
            .map(|(index, column)| pad(cells.get(index).copied().unwrap_or_default(), *column))
            .collect::<Vec<_>>();
        format!("{INDENT}│ {} │", parts.join(" │ "))
    };
    let mut lines = vec![rule('╭', "┬", '╮'), line(headers), rule('├', "┼", '┤')];
    for row in &rows {
        lines.push(line(&row.iter().map(String::as_str).collect::<Vec<_>>()));
    }
    lines.push(rule('╰', "┴", '╯'));
    lines.join("\n")
}

/// Cell text may come from a model or a peer: no escapes or reordering.
fn clean(text: &str) -> String {
    text.chars()
        .map(|character| {
            if character.is_control()
                || matches!(character, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            {
                ' '
            } else {
                character
            }
        })
        .collect()
}

fn pad(text: &str, column: usize) -> String {
    let mut fitted = text.to_owned();
    if fitted.width() > column {
        while fitted.width() >= column && fitted.pop().is_some() {}
        fitted.push('…');
    }
    let room = column.saturating_sub(fitted.width());
    fitted.push_str(&" ".repeat(room));
    fitted
}

#[cfg(test)]
mod tests {
    use unicode_width::UnicodeWidthStr;

    use super::render;

    #[test]
    fn tables_line_up_fit_the_width_and_drop_escapes() {
        let rows = vec![vec![
            "a1".to_owned(),
            "\x1b]0;x\x07 a long summary with 漢字 that must be cut".to_owned(),
        ]];
        let table = render(&["Id", "Summary"], &rows, 30);

        assert!(!table.contains('\x1b'));
        assert!(table.contains('…'), "{table}");
        let widths = table
            .lines()
            .map(UnicodeWidthStr::width)
            .collect::<Vec<_>>();
        assert!(widths.iter().all(|width| *width == widths[0]), "{table}");
        assert!(widths[0] <= 30, "{table}");
    }
}
