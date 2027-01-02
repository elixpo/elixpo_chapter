//! Text and pictures from files that are not plain text.

use std::fmt::Write as _;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use crumb_agent::CancellationToken;

use crate::legacy;

/// Largest document or picture that is opened.
pub(crate) const MAX_SOURCE_BYTES: u64 = 10 * 1024 * 1024;
/// Largest text taken from one document, or one archive entry.
const MAX_EXTRACTED_BYTES: usize = 8 * 1024 * 1024;
const POPPLER_TIMEOUT: Duration = Duration::from_secs(30);
/// PDF pages returned as pictures by one read.
pub(crate) const PAGES_PER_READ: u64 = 4;

/// The picture type of a file starting with `head`, when models accept it.
pub(crate) fn image_media_type(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if head.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP".as_slice()) {
        Some("image/webp")
    } else {
        None
    }
}

fn extension(path: &Path) -> String {
    path.extension()
        .and_then(std::ffi::OsStr::to_str)
        .unwrap_or_default()
        .to_ascii_lowercase()
}

/// Whether `path` names a document whose text has to be extracted.
#[must_use]
pub fn is_document(path: &Path) -> bool {
    matches!(
        extension(path).as_str(),
        "pdf"
            | "docx"
            | "xlsx"
            | "pptx"
            | "odt"
            | "ods"
            | "odp"
            | "epub"
            | "rtf"
            | "doc"
            | "xls"
            | "ppt"
    )
}

/// The text of a PDF, office document, e-book or RTF file.
///
/// # Errors
///
/// Fails when the file is too large or damaged, or a PDF reader is missing.
pub fn document_text(path: &Path, cancellation: &CancellationToken) -> Result<String> {
    if std::fs::metadata(path)?.len() > MAX_SOURCE_BYTES {
        bail!("documents can be at most {MAX_SOURCE_BYTES} bytes");
    }
    let kind = extension(path);
    if kind == "pdf" {
        return pdf_text(path, cancellation);
    }
    let data = std::fs::read(path)?;
    // Some programs save RTF under a .doc name.
    if kind == "rtf" || data.starts_with(b"{\\rtf") {
        return Ok(rtf_text(&data));
    }
    if matches!(kind.as_str(), "doc" | "xls" | "ppt") {
        return legacy::text(&data, &kind);
    }
    let entries = zip_entries(&data).context("not a readable document archive")?;
    let text = match kind.as_str() {
        "docx" => part_text(&data, &entries, "word/document.xml")?,
        "odt" | "ods" | "odp" => part_text(&data, &entries, "content.xml")?,
        "pptx" => numbered_parts(&data, &entries, "ppt/slides/slide", "Slide")?,
        "xlsx" => sheet_text(&data, &entries)?,
        "epub" => book_text(&data, &entries)?,
        _ => bail!("unsupported document type"),
    };
    Ok(text)
}

struct ZipEntry {
    name: String,
    method: u16,
    compressed: usize,
    local_header: usize,
}

pub(crate) fn u16_at(data: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(data.get(at..at + 2)?.try_into().ok()?))
}

pub(crate) fn u32_at(data: &[u8], at: usize) -> Option<usize> {
    let value = u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?);
    usize::try_from(value).ok()
}

fn zip_entries(data: &[u8]) -> Option<Vec<ZipEntry>> {
    let end = data.windows(4).rposition(|bytes| bytes == b"PK\x05\x06")?;
    let count = u16_at(data, end + 10)?;
    let mut at = u32_at(data, end + 16)?;
    let mut entries = Vec::new();
    for _ in 0..count {
        if data.get(at..at + 4)? != b"PK\x01\x02" {
            return None;
        }
        let name_length = usize::from(u16_at(data, at + 28)?);
        let skip = usize::from(u16_at(data, at + 30)?) + usize::from(u16_at(data, at + 32)?);
        entries.push(ZipEntry {
            name: String::from_utf8_lossy(data.get(at + 46..at + 46 + name_length)?).into_owned(),
            method: u16_at(data, at + 10)?,
            compressed: u32_at(data, at + 20)?,
            local_header: u32_at(data, at + 42)?,
        });
        at += 46 + name_length + skip;
    }
    Some(entries)
}

fn entry_text(data: &[u8], entry: &ZipEntry) -> Result<String> {
    let header = entry.local_header;
    let start = u16_at(data, header + 26)
        .zip(u16_at(data, header + 28))
        .map(|(name, extra)| header + 30 + usize::from(name) + usize::from(extra))
        .context("damaged archive")?;
    let raw = data
        .get(start..start.saturating_add(entry.compressed))
        .context("damaged archive")?;
    let mut bytes = Vec::new();
    let limit = MAX_EXTRACTED_BYTES as u64;
    match entry.method {
        0 => raw.take(limit).read_to_end(&mut bytes)?,
        8 => flate2::read::DeflateDecoder::new(raw)
            .take(limit)
            .read_to_end(&mut bytes)?,
        _ => bail!("unsupported archive compression"),
    };
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn optional_part(data: &[u8], entries: &[ZipEntry], name: &str) -> Result<Option<String>> {
    entries
        .iter()
        .find(|entry| entry.name == name)
        .map(|entry| entry_text(data, entry))
        .transpose()
}

fn part_text(data: &[u8], entries: &[ZipEntry], name: &str) -> Result<String> {
    let xml = optional_part(data, entries, name)?.context("the document has no text part")?;
    Ok(xml_text(&xml))
}

/// Entries named `{prefix}N.xml`, in the order of N.
fn numbered<'a>(entries: &'a [ZipEntry], prefix: &str) -> Vec<(u32, &'a ZipEntry)> {
    let mut parts = entries
        .iter()
        .filter_map(|entry| {
            let number = entry.name.strip_prefix(prefix)?.strip_suffix(".xml")?;
            Some((number.parse().ok()?, entry))
        })
        .collect::<Vec<_>>();
    parts.sort_by_key(|(number, _)| *number);
    parts
}

fn numbered_parts(data: &[u8], entries: &[ZipEntry], prefix: &str, title: &str) -> Result<String> {
    let mut text = String::new();
    for (number, entry) in numbered(entries, prefix) {
        let body = xml_text(&entry_text(data, entry)?);
        let _ = writeln!(text, "## {title} {number}\n{body}");
        if text.len() > MAX_EXTRACTED_BYTES {
            break;
        }
    }
    Ok(text)
}

fn book_text(data: &[u8], entries: &[ZipEntry]) -> Result<String> {
    let mut pages = entries
        .iter()
        .filter(|entry| {
            matches!(
                extension(Path::new(&entry.name)).as_str(),
                "xhtml" | "html" | "htm"
            )
        })
        .collect::<Vec<_>>();
    pages.sort_by(|left, right| left.name.cmp(&right.name));
    let mut text = String::new();
    for entry in pages {
        text.push_str(&xml_text(&entry_text(data, entry)?));
        text.push('\n');
        if text.len() > MAX_EXTRACTED_BYTES {
            break;
        }
    }
    Ok(text)
}

/// The text between `open` (a tag start) and `close`, if both are present.
fn inside<'a>(xml: &'a str, open: &str, close: &str) -> Option<&'a str> {
    let after = &xml[xml.find(open)? + open.len()..];
    let body = &after[after.find('>')? + 1..];
    Some(&body[..body.find(close)?])
}

/// Each worksheet as rows of `cell: value`, with formulas.
fn sheet_text(data: &[u8], entries: &[ZipEntry]) -> Result<String> {
    let shared = optional_part(data, entries, "xl/sharedStrings.xml")?
        .unwrap_or_default()
        .split("</si>")
        .map(|item| xml_text(item).trim().to_owned())
        .collect::<Vec<_>>();
    let mut text = String::new();
    for (number, entry) in numbered(entries, "xl/worksheets/sheet") {
        let _ = writeln!(text, "## Sheet {number}");
        for row in entry_text(data, entry)?.split("</row>") {
            let cells = row
                .split("<c ")
                .skip(1)
                .filter_map(|cell| sheet_cell(cell, &shared))
                .collect::<Vec<_>>();
            if !cells.is_empty() {
                let _ = writeln!(text, "{}", cells.join("\t"));
            }
            if text.len() > MAX_EXTRACTED_BYTES {
                return Ok(text);
            }
        }
    }
    Ok(text)
}

fn sheet_cell(cell: &str, shared: &[String]) -> Option<String> {
    let attributes = &cell[..cell.find('>')?];
    let reference = attributes.split("r=\"").nth(1)?.split('"').next()?;
    let raw = inside(cell, "<v", "</v>");
    let value = if attributes.contains("t=\"s\"") {
        shared.get(raw?.parse::<usize>().ok()?)?.clone()
    } else if attributes.contains("t=\"inlineStr\"") {
        xml_text(inside(cell, "<is", "</is>")?).trim().to_owned()
    } else {
        xml_text(raw.unwrap_or_default())
    };
    let formula = inside(cell, "<f", "</f>")
        .map(|formula| format!(" (={})", xml_text(formula)))
        .unwrap_or_default();
    (!value.is_empty() || !formula.is_empty()).then(|| format!("{reference}: {value}{formula}"))
}

/// Character data of an XML or XHTML document, one paragraph per line.
fn xml_text(xml: &str) -> String {
    let mut text = String::new();
    let mut rest = xml;
    while let Some(open) = rest.find('<') {
        push_unescaped(&mut text, &rest[..open]);
        let Some(close) = rest[open..].find('>') else {
            return text;
        };
        let tag = &rest[open + 1..open + close];
        rest = &rest[open + close + 1..];
        let name = tag
            .trim_end_matches('/')
            .split_whitespace()
            .next()
            .unwrap_or_default();
        if matches!(name, "style" | "script") && !tag.ends_with('/') {
            let end = format!("</{name}>");
            rest = rest.find(&end).map_or("", |at| &rest[at + end.len()..]);
            continue;
        }
        match name {
            "/w:p" | "/a:p" | "/text:p" | "/text:h" | "/p" | "/div" | "/li" | "/tr"
            | "/table:table-row" | "/h1" | "/h2" | "/h3" | "/h4" | "/h5" | "/h6" | "br"
            | "w:br" | "text:line-break" => text.push('\n'),
            "w:tab" | "text:tab" | "/w:tc" | "/table:table-cell" | "/td" | "/th" => {
                text.push('\t');
            }
            _ => {}
        }
    }
    push_unescaped(&mut text, rest);
    text
}

fn push_unescaped(output: &mut String, mut text: &str) {
    while let Some(at) = text.find('&') {
        output.push_str(&text[..at]);
        text = &text[at..];
        let decoded = text.find(';').filter(|end| *end <= 10).and_then(|end| {
            let character = match &text[1..end] {
                "amp" => '&',
                "lt" => '<',
                "gt" => '>',
                "quot" => '"',
                "apos" => '\'',
                "nbsp" => ' ',
                number => {
                    let number = number.strip_prefix('#')?;
                    let code = match number.strip_prefix('x') {
                        Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                        None => number.parse().ok()?,
                    };
                    char::from_u32(code)?
                }
            };
            Some((character, end + 1))
        });
        let (character, length) = decoded.unwrap_or(('&', 1));
        output.push(character);
        text = &text[length..];
    }
    output.push_str(text);
}

fn rtf_text(data: &[u8]) -> String {
    let mut text = String::new();
    let mut bytes = data.iter().copied().peekable();
    let mut depth = 0_usize;
    // Depth of the group whose contents are not document text.
    let mut hidden: Option<usize> = None;
    while let Some(byte) = bytes.next() {
        let mut emit = None;
        match byte {
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if hidden.is_some_and(|start| depth < start) {
                    hidden = None;
                }
            }
            b'\r' | b'\n' => {}
            b'\\' => match bytes.next() {
                Some(b'*') => hidden = hidden.or(Some(depth)),
                Some(b'\'') => {
                    let hex = [bytes.next(), bytes.next()]
                        .into_iter()
                        .flatten()
                        .map(char::from)
                        .collect::<String>();
                    emit = u8::from_str_radix(&hex, 16).ok().map(char::from);
                }
                Some(first) if first.is_ascii_alphabetic() => {
                    let mut word = char::from(first).to_string();
                    while let Some(next) = bytes.next_if(u8::is_ascii_alphabetic) {
                        word.push(char::from(next));
                    }
                    let mut number = String::new();
                    while let Some(next) =
                        bytes.next_if(|next| next.is_ascii_digit() || *next == b'-')
                    {
                        number.push(char::from(next));
                    }
                    bytes.next_if_eq(&b' ');
                    match word.as_str() {
                        "par" | "line" => emit = Some('\n'),
                        "tab" | "cell" => emit = Some('\t'),
                        "fonttbl" | "colortbl" | "stylesheet" | "info" | "pict" => {
                            hidden = hidden.or(Some(depth));
                        }
                        "u" => {
                            emit = number
                                .parse::<i32>()
                                .ok()
                                .and_then(|code| u32::try_from(code.rem_euclid(65_536)).ok())
                                .and_then(char::from_u32);
                            // The next byte is the fallback for older readers.
                            bytes.next_if(|next| !matches!(next, b'\\' | b'{' | b'}'));
                        }
                        _ => {}
                    }
                }
                Some(symbol) => emit = Some(char::from(symbol)),
                None => {}
            },
            other => emit = Some(char::from(other)),
        }
        if let Some(character) = emit
            && hidden.is_none()
        {
            text.push(character);
        }
    }
    text
}

/// A program from an absolute `PATH` entry, so a workspace cannot supply it.
fn installed(program: &str) -> Result<PathBuf> {
    std::env::var_os("PATH")
        .and_then(|paths| {
            std::env::split_paths(&paths)
                .filter(|directory| directory.is_absolute())
                .map(|directory| {
                    directory.join(format!("{program}{}", std::env::consts::EXE_SUFFIX))
                })
                .find(|candidate| candidate.is_file())
        })
        .with_context(|| format!("reading PDFs needs `{program}`; install poppler-utils"))
}

/// Runs a poppler program and returns its bounded standard output.
fn poppler(mut command: Command, cancellation: &CancellationToken) -> Result<Vec<u8>> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = child.stdout.take().context("PDF reader has no output")?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout
            .take(MAX_EXTRACTED_BYTES as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes)
    });
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if cancellation.is_cancelled() || started.elapsed() > POPPLER_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            bail!("reading the PDF was stopped or took too long");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let bytes = reader
        .join()
        .map_err(|_| anyhow::anyhow!("reading the PDF failed"))??;
    if !status.success() && bytes.len() < MAX_EXTRACTED_BYTES {
        bail!("the PDF could not be read; it may be damaged or password protected");
    }
    Ok(bytes)
}

fn pdf_text(path: &Path, cancellation: &CancellationToken) -> Result<String> {
    let mut command = Command::new(installed("pdftotext")?);
    command
        .args(["-layout", "-enc", "UTF-8"])
        .arg(path)
        .arg("-");
    Ok(String::from_utf8_lossy(&poppler(command, cancellation)?).into_owned())
}

/// PNG pictures of up to [`PAGES_PER_READ`] pages, starting at `first`.
pub(crate) fn pdf_pages(
    path: &Path,
    first: u64,
    cancellation: &CancellationToken,
) -> Result<Vec<Vec<u8>>> {
    let program = installed("pdftoppm")?;
    let directory = tempfile::tempdir()?;
    let mut command = Command::new(program);
    command
        .args(["-png", "-r", "80", "-f"])
        .arg(first.to_string())
        .arg("-l")
        .arg(first.saturating_add(PAGES_PER_READ - 1).to_string())
        .arg(path)
        .arg(directory.path().join("page"));
    poppler(command, cancellation)?;
    let mut files = std::fs::read_dir(directory.path())?
        .map(|entry| entry.map(|entry| entry.path()))
        .collect::<std::io::Result<Vec<_>>>()?;
    files.sort();
    files
        .into_iter()
        .map(|file| std::fs::read(file).map_err(Into::into))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{rtf_text, sheet_cell, xml_text};

    #[test]
    fn markup_becomes_plain_text() {
        assert_eq!(
            xml_text("<w:p><w:t>A &amp; B</w:t></w:p><w:p><w:t>&#x43;</w:t></w:p>"),
            "A & B\nC\n"
        );
        assert_eq!(
            rtf_text(br"{\rtf1{\fonttbl{\f0 Arial;}}Hello\par World}"),
            "Hello\nWorld"
        );
        assert_eq!(
            sheet_cell(r#"r="B2" t="s"><v>0</v></c>"#, &["Name".to_owned()]),
            Some("B2: Name".to_owned())
        );
    }
}
