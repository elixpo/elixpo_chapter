//! Text from Word, Excel and `PowerPoint` 97-2003 files.

use std::fmt::Write as _;

use anyhow::{Context, Result, bail};

use crate::documents::{u16_at, u32_at};

const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;
/// Sector numbers from here up mark the end of a chain or a free sector.
const END_OF_CHAIN: usize = 0xFFFF_FFFA;

/// The text of a `.doc`, `.xls` or `.ppt` file.
pub(crate) fn text(data: &[u8], kind: &str) -> Result<String> {
    let file = Compound::open(data).context("not a readable Office 97-2003 file")?;
    match kind {
        "doc" => word_text(&file),
        "xls" => {
            let book = file
                .stream("Workbook")
                .or_else(|| file.stream("Book"))
                .context("the file has no workbook")?;
            workbook_text(&book)
        }
        "ppt" => Ok(slide_text(
            &file
                .stream("PowerPoint Document")
                .context("the file has no presentation")?,
        )),
        _ => bail!("unsupported document type"),
    }
}

/// An OLE compound file: a small filesystem of named streams.
struct Compound<'a> {
    data: &'a [u8],
    sector: usize,
    table: Vec<usize>,
    mini_table: Vec<usize>,
    mini_stream: Vec<u8>,
    directory: Vec<u8>,
    cutoff: usize,
}

fn entries_of(bytes: &[u8]) -> impl Iterator<Item = usize> + '_ {
    bytes
        .as_chunks::<4>()
        .0
        .iter()
        .filter_map(|chunk| u32_at(chunk, 0))
}

fn chain(table: &[usize], mut next: usize) -> Vec<usize> {
    let mut sectors = Vec::new();
    // The length bound stops a chain that loops.
    while next < END_OF_CHAIN && sectors.len() < table.len() {
        sectors.push(next);
        next = table.get(next).copied().unwrap_or(END_OF_CHAIN);
    }
    sectors
}

impl<'a> Compound<'a> {
    fn open(data: &'a [u8]) -> Option<Self> {
        if !data.starts_with(&[0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]) {
            return None;
        }
        let shift = u16_at(data, 30)?;
        if !matches!(shift, 9 | 12) {
            return None;
        }
        let mut file = Self {
            data,
            sector: 1 << shift,
            table: Vec::new(),
            mini_table: Vec::new(),
            mini_stream: Vec::new(),
            directory: Vec::new(),
            cutoff: u32_at(data, 56)?,
        };
        let mut locations = entries_of(data.get(76..512)?).collect::<Vec<_>>();
        let mut next = u32_at(data, 68)?;
        for _ in 0..u32_at(data, 72)?.min(data.len() / file.sector) {
            let mut more = entries_of(file.read_sector(next)?).collect::<Vec<_>>();
            next = more.pop()?;
            locations.append(&mut more);
        }
        for location in locations.into_iter().take(u32_at(data, 44)?) {
            let part = file.read_sector(location)?;
            file.table.extend(entries_of(part));
        }
        file.directory = file.large(u32_at(data, 48)?);
        file.mini_table = entries_of(&file.large(u32_at(data, 60)?)).collect();
        let root_start = u32_at(&file.directory, 116)?;
        file.mini_stream = file.large(root_start);
        Some(file)
    }

    fn read_sector(&self, number: usize) -> Option<&'a [u8]> {
        let start = number.checked_add(1)?.checked_mul(self.sector)?;
        let end = start.checked_add(self.sector)?.min(self.data.len());
        self.data.get(start..end)
    }

    fn large(&self, start: usize) -> Vec<u8> {
        let mut bytes = Vec::new();
        for number in chain(&self.table, start) {
            let Some(part) = self.read_sector(number) else {
                break;
            };
            bytes.extend_from_slice(part);
            if bytes.len() > self.data.len() {
                break;
            }
        }
        bytes
    }

    fn stream(&self, wanted: &str) -> Option<Vec<u8>> {
        let entry = self.directory.as_chunks::<128>().0.iter().find(|entry| {
            let entry = entry.as_slice();
            let length = u16_at(entry, 64).map_or(0, usize::from).clamp(2, 64) - 2;
            let name = entry[..length]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]));
            entry[66] == 2 && name.eq(wanted.encode_utf16())
        })?;
        let start = u32_at(entry, 116)?;
        let size = u32_at(entry, 120)?;
        let mut bytes = if size < self.cutoff {
            chain(&self.mini_table, start)
                .into_iter()
                .filter_map(|number| self.mini_stream.get(number * 64..number * 64 + 64))
                .flatten()
                .copied()
                .collect()
        } else {
            self.large(start)
        };
        bytes.truncate(size);
        Some(bytes)
    }
}

/// A byte of the Windows code page these formats use for one-byte text.
fn ansi(byte: u8) -> char {
    const HIGH: &str = "€\u{81}‚ƒ„…†‡ˆ‰Š‹Œ\u{8d}Ž\u{8f}\u{90}‘’“”•–—˜™š›œ\u{9d}žŸ";
    match byte {
        0x80..=0x9F => HIGH
            .chars()
            .nth(usize::from(byte - 0x80))
            .unwrap_or(char::REPLACEMENT_CHARACTER),
        other => char::from(other),
    }
}

fn utf16(bytes: &[u8]) -> String {
    let units = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]));
    char::decode_utf16(units)
        .map(|unit| unit.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect()
}

fn word_text(file: &Compound) -> Result<String> {
    let document = file
        .stream("WordDocument")
        .context("the file has no document")?;
    let flags = u16_at(&document, 10).context("damaged document")?;
    if u16_at(&document, 0) != Some(0xA5EC) {
        bail!("only Word 97 and later documents can be read");
    }
    if flags & 0x0100 != 0 {
        bail!("the document is password protected");
    }
    let table = file
        .stream(if flags & 0x0200 == 0 {
            "0Table"
        } else {
            "1Table"
        })
        .context("damaged document")?;
    let start = u32_at(&document, 0x1A2).context("damaged document")?;
    let length = u32_at(&document, 0x1A6).context("damaged document")?;
    let clx = table
        .get(start..start.saturating_add(length))
        .context("damaged document")?;
    let raw = pieces_text(&document, clx).context("damaged document")?;
    Ok(word_plain(&raw))
}

/// The document's characters, in the order its piece table gives.
fn pieces_text(document: &[u8], clx: &[u8]) -> Option<String> {
    let mut at = 0;
    while *clx.get(at)? == 1 {
        at += 3 + usize::from(u16_at(clx, at + 1)?);
    }
    let length = u32_at(clx, at + 1)?;
    let plc = clx.get(at + 5..(at + 5).checked_add(length)?)?;
    let count = plc.len().checked_sub(4)? / 12;
    let mut text = String::new();
    for index in 0..count {
        let characters = u32_at(plc, (index + 1) * 4)?.checked_sub(u32_at(plc, index * 4)?)?;
        let position = u32_at(plc, (count + 1) * 4 + index * 8 + 2)?;
        if position & 0x4000_0000 == 0 {
            let end = position.checked_add(characters.checked_mul(2)?)?;
            text.push_str(&utf16(document.get(position..end)?));
        } else {
            let start = (position & 0x3FFF_FFFF) / 2;
            let bytes = document.get(start..start.checked_add(characters)?)?;
            text.extend(bytes.iter().copied().map(ansi));
        }
        if text.len() > MAX_TEXT_BYTES {
            break;
        }
    }
    Some(text)
}

/// Turns Word's control characters into layout, dropping field instructions.
fn word_plain(raw: &str) -> String {
    let mut text = String::new();
    // One entry per open field: whether its result has started.
    let mut fields = Vec::new();
    for character in raw.chars() {
        match character {
            '\u{13}' => fields.push(false),
            '\u{14}' => {
                if let Some(shown) = fields.last_mut() {
                    *shown = true;
                }
            }
            '\u{15}' => {
                fields.pop();
            }
            _ if fields.contains(&false) => {}
            '\r' | '\u{b}' | '\u{c}' => text.push('\n'),
            '\u{7}' => text.push('\t'),
            '\t' | '\n' => text.push(character),
            other if other.is_control() => {}
            other => text.push(other),
        }
    }
    text
}

fn slide_text(stream: &[u8]) -> String {
    let mut text = String::new();
    let mut at = 0;
    while let (Some(version), Some(kind), Some(length)) = (
        u16_at(stream, at),
        u16_at(stream, at + 2),
        u32_at(stream, at + 4),
    ) {
        let body = stream.get(at + 8..(at + 8).saturating_add(length));
        // Containers are entered, except the master with its placeholder text.
        if version & 0x0F == 0x0F && kind != 1016 {
            at += 8;
            continue;
        }
        let found = match (kind, body) {
            (4000, Some(body)) => Some(utf16(body)),
            (4008, Some(body)) => Some(body.iter().copied().map(ansi).collect()),
            _ => None,
        };
        if let Some(found) = found {
            text.push_str(&found.replace(['\r', '\u{b}'], "\n"));
            text.push('\n');
        }
        if text.len() > MAX_TEXT_BYTES {
            break;
        }
        at = at.saturating_add(8).saturating_add(length);
    }
    text
}

/// A reader over the shared string table and its continuation records.
struct Segments<'a> {
    parts: Vec<&'a [u8]>,
    part: usize,
    at: usize,
}

impl Segments<'_> {
    fn byte(&mut self) -> Option<u8> {
        while self.at >= self.parts.get(self.part)?.len() {
            self.part += 1;
            self.at = 0;
        }
        let byte = self.parts[self.part][self.at];
        self.at += 1;
        Some(byte)
    }

    fn word(&mut self) -> Option<u16> {
        Some(u16::from_le_bytes([self.byte()?, self.byte()?]))
    }

    fn string(&mut self) -> Option<String> {
        let characters = self.word()?;
        let flags = self.byte()?;
        let runs = if flags & 0x08 == 0 { 0 } else { self.word()? };
        let extra = if flags & 0x04 == 0 {
            0
        } else {
            u32::from(self.word()?) | u32::from(self.word()?) << 16
        };
        let mut wide = flags & 0x01 != 0;
        let mut units = Vec::with_capacity(usize::from(characters));
        for _ in 0..characters {
            // Text that carries over restates its width in the next record.
            if self.at >= self.parts.get(self.part)?.len() {
                wide = self.byte()? & 0x01 != 0;
            }
            units.push(if wide {
                self.word()?
            } else {
                u16::from(self.byte()?)
            });
        }
        for _ in 0..u32::from(runs) * 4 + extra {
            self.byte()?;
        }
        Some(String::from_utf16_lossy(&units))
    }
}

fn shared_strings(parts: Vec<&[u8]>) -> Vec<String> {
    let mut reader = Segments {
        parts,
        part: 0,
        at: 8,
    };
    let count = reader.parts.first().and_then(|part| u32_at(part, 4));
    std::iter::from_fn(|| reader.string())
        .take(count.unwrap_or(0))
        .collect()
}

fn column_name(mut column: u16) -> String {
    let mut name = Vec::new();
    loop {
        name.push(char::from(b'A' + u8::try_from(column % 26).unwrap_or(0)));
        if column < 26 {
            break;
        }
        column = column / 26 - 1;
    }
    name.iter().rev().collect()
}

/// A number packed into four bytes.
fn packed_number(packed: u32) -> f64 {
    let number = if packed & 2 == 0 {
        f64::from_bits(u64::from(packed & 0xFFFF_FFFC) << 32)
    } else {
        f64::from(i32::from_le_bytes(packed.to_le_bytes()) >> 2)
    };
    if packed & 1 == 0 {
        number
    } else {
        number / 100.0
    }
}

fn packed_at(body: &[u8], at: usize) -> Option<f64> {
    Some(packed_number(u32::from_le_bytes(
        body.get(at..at + 4)?.try_into().ok()?,
    )))
}

fn float_at(body: &[u8], at: usize) -> Option<f64> {
    Some(f64::from_le_bytes(body.get(at..at + 8)?.try_into().ok()?))
}

/// A label stored in its cell: UTF-16 aware from Excel 97, code page before.
fn inline_label(body: &[u8], modern: bool) -> Option<String> {
    let length = usize::from(u16_at(body, 6)?);
    if !modern {
        return Some(body.get(8..8 + length)?.iter().copied().map(ansi).collect());
    }
    if body.get(8)? & 1 == 0 {
        Some(body.get(9..9 + length)?.iter().copied().map(ansi).collect())
    } else {
        Some(utf16(body.get(9..9 + length * 2)?))
    }
}

/// The values a cell record holds, as `(column, text)`.
fn cell_values(kind: u16, body: &[u8], shared: &[String], modern: bool) -> Vec<(u16, String)> {
    let Some(column) = u16_at(body, 2) else {
        return Vec::new();
    };
    let value = match kind {
        0x00FD => u32_at(body, 6).and_then(|index| shared.get(index).cloned()),
        0x0203 => float_at(body, 6).map(|number| number.to_string()),
        0x027E => packed_at(body, 6).map(|number| number.to_string()),
        0x0204 => inline_label(body, modern),
        0x0205 => body.get(6..8).map(|value| match value {
            [_, 1] => "#ERROR".to_owned(),
            [0, _] => "FALSE".to_owned(),
            _ => "TRUE".to_owned(),
        }),
        // A text result follows in its own record.
        0x0006 if body.get(12..14) != Some(&[0xFF, 0xFF]) => {
            float_at(body, 6).map(|number| number.to_string())
        }
        0x00BD => {
            return body
                .get(4..body.len().saturating_sub(2))
                .unwrap_or_default()
                .as_chunks::<6>()
                .0
                .iter()
                .zip(column..)
                .filter_map(|(cell, column)| Some((column, packed_at(cell, 2)?.to_string())))
                .collect();
        }
        _ => None,
    };
    value
        .filter(|value| !value.is_empty())
        .map(|value| (column, value))
        .into_iter()
        .collect()
}

fn records(stream: &[u8]) -> Vec<(usize, u16, &[u8])> {
    let mut found = Vec::new();
    let mut at = 0;
    while let (Some(kind), Some(length)) = (u16_at(stream, at), u16_at(stream, at + 2)) {
        let Some(body) = stream.get(at + 4..at + 4 + usize::from(length)) else {
            break;
        };
        found.push((at, kind, body));
        at += 4 + usize::from(length);
    }
    found
}

/// A sheet's starting offset and name.
fn sheet_name(body: &[u8], modern: bool) -> Option<(usize, String)> {
    let length = usize::from(*body.get(6)?);
    let name = if modern && body.get(7)? & 1 != 0 {
        utf16(body.get(8..8 + length * 2)?)
    } else {
        let start = if modern { 8 } else { 7 };
        body.get(start..start + length)?
            .iter()
            .copied()
            .map(ansi)
            .collect()
    };
    Some((u32_at(body, 0)?, name))
}

fn workbook_text(stream: &[u8]) -> Result<String> {
    let records = records(stream);
    let modern = records
        .first()
        .is_some_and(|(_, _, body)| u16_at(body, 0) == Some(0x0600));
    if records.iter().any(|(_, kind, _)| *kind == 0x002F) {
        bail!("the workbook is password protected");
    }
    let shared = records
        .iter()
        .position(|(_, kind, _)| *kind == 0x00FC)
        .map(|start| {
            let parts = records[start..]
                .iter()
                .enumerate()
                .take_while(|(index, (_, kind, _))| *index == 0 || *kind == 0x003C)
                .map(|(_, (_, _, body))| *body)
                .collect();
            shared_strings(parts)
        })
        .unwrap_or_default();
    let sheets = records
        .iter()
        .filter(|(_, kind, _)| *kind == 0x0085)
        .filter_map(|(_, _, body)| sheet_name(body, modern))
        .collect::<Vec<_>>();
    let mut text = String::new();
    let mut current_row = None;
    for (offset, kind, body) in records {
        if let Some((_, name)) = sheets.iter().find(|(start, _)| *start == offset) {
            let _ = write!(text, "\n## {name}");
            current_row = None;
        }
        let Some(row) = u16_at(body, 0) else {
            continue;
        };
        for (column, value) in cell_values(kind, body, &shared, modern) {
            let separator = if current_row == Some(row) { '\t' } else { '\n' };
            current_row = Some(row);
            let cell = column_name(column);
            let _ = write!(text, "{separator}{cell}{}: {value}", u32::from(row) + 1);
        }
        if text.len() > MAX_TEXT_BYTES {
            break;
        }
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::{column_name, packed_number, shared_strings, word_plain};

    #[test]
    fn legacy_records_decode() {
        // Two strings, the first split across a continuation record.
        let first: &[u8] = &[2, 0, 0, 0, 2, 0, 0, 0, 4, 0, 0, b'N', b'a'];
        let rest: &[u8] = &[0, b'm', b'e', 1, 0, 0, b'x'];
        assert_eq!(shared_strings(vec![first, rest]), ["Name", "x"]);
        assert_eq!(column_name(0), "A");
        assert_eq!(column_name(27), "AB");
        assert!((packed_number((150 << 2) | 3) - 1.5).abs() < f64::EPSILON);
        assert_eq!(word_plain("a\u{13}HYPERLINK\u{14}b\u{15}\r"), "ab\n");
    }
}
