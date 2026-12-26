//! Jupyter notebooks: a cell-by-cell reading view, and cell edits that keep
//! the rest of the file byte for byte.
//!
//! The workspace's `serde_json` does not enable `preserve_order`, so a parsed
//! notebook cannot be written back without reordering its keys. Edits
//! therefore splice new text into the original bytes. A small scanner finds
//! the byte spans of the `cells` array, of each cell and of each cell's
//! members, and only the spans that change are replaced. New JSON is printed
//! with the notebook's own indent unit and with sorted keys, which is how
//! nbformat writes notebooks.

use std::fmt::Write as _;
use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::{Map, Value, json};

/// The most bytes of one text output shown when reading.
const MAX_OUTPUT_TEXT: usize = 2_000;
/// The most lines of one text output shown when reading.
const MAX_OUTPUT_LINES: usize = 40;

/// Whether `path` names a Jupyter notebook.
pub(crate) fn is_notebook(path: &str) -> bool {
    Path::new(path)
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("ipynb"))
}

/// A notebook as numbered, typed cells with their outputs summarised, or
/// `None` when `text` is not an nbformat 4 notebook.
///
/// Text outputs are shortened, images and other rich outputs become a
/// placeholder with their size, and errors show their name and value.
#[must_use]
pub fn notebook_view(text: &str) -> Option<String> {
    let notebook = parse(text).ok()?;
    let cells = cells(&notebook);
    let minor = notebook
        .get("nbformat_minor")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut view = format!("notebook: nbformat 4.{minor}, {} cells", cells.len());
    if let Some(language) = notebook
        .pointer("/metadata/kernelspec/language")
        .or_else(|| notebook.pointer("/metadata/language_info/name"))
        .and_then(Value::as_str)
    {
        let _ = write!(view, ", language {language}");
    }
    view.push('\n');
    for (index, cell) in cells.iter().enumerate() {
        render_cell(&mut view, index, cell);
    }
    Some(view)
}

fn render_cell(view: &mut String, index: usize, cell: &Value) {
    let kind = cell
        .get("cell_type")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let _ = write!(view, "\n[cell {index}] {kind}");
    if let Some(id) = cell.get("id").and_then(Value::as_str) {
        let _ = write!(view, " · id {id}");
    }
    if let Some(count) = cell.get("execution_count").and_then(Value::as_u64) {
        let _ = write!(view, " · In [{count}]");
    }
    view.push('\n');
    let source = joined(cell.get("source"));
    view.push_str(&source);
    if !source.is_empty() && !source.ends_with('\n') {
        view.push('\n');
    }
    for output in cell
        .get("outputs")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
    {
        render_output(view, output);
    }
}

fn render_output(view: &mut String, output: &Value) {
    match output
        .get("output_type")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
    {
        "stream" => {
            let name = output
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("stream");
            let _ = writeln!(view, "[output: {name}]");
            push_shortened(view, &joined(output.get("text")));
        }
        "error" => {
            let name = output.get("ename").and_then(Value::as_str).unwrap_or("");
            let value = output.get("evalue").and_then(Value::as_str).unwrap_or("");
            let _ = writeln!(view, "[output: error] {name}: {value}");
            let frames = output
                .get("traceback")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            if frames > 0 {
                let _ = writeln!(view, "[traceback: {frames} lines left out]");
            }
        }
        kind @ ("execute_result" | "display_data") => {
            let _ = writeln!(view, "[output: {kind}]");
            let Some(data) = output.get("data").and_then(Value::as_object) else {
                return;
            };
            for (mime, value) in data {
                if mime == "text/plain" {
                    push_shortened(view, &joined(Some(value)));
                } else {
                    let size = human_size(payload_bytes(mime, value));
                    let _ = writeln!(view, "[{mime} output, {size}]");
                }
            }
        }
        other => {
            let _ = writeln!(view, "[output: {other}]");
        }
    }
}

/// Appends `text`, cut to [`MAX_OUTPUT_LINES`] lines and
/// [`MAX_OUTPUT_TEXT`] bytes, ending with a newline.
fn push_shortened(view: &mut String, text: &str) {
    let mut cut = text
        .match_indices('\n')
        .nth(MAX_OUTPUT_LINES - 1)
        .map_or(text.len(), |(offset, _)| offset + 1)
        .min(MAX_OUTPUT_TEXT);
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    view.push_str(&text[..cut]);
    if !view.ends_with('\n') && !text.is_empty() {
        view.push('\n');
    }
    if cut < text.len() {
        let _ = writeln!(view, "[{} more bytes of output left out]", text.len() - cut);
    }
}

/// The size of one rich output: decoded bytes for base64 images.
fn payload_bytes(mime: &str, value: &Value) -> usize {
    let length = match value {
        Value::String(text) => text.len(),
        Value::Array(items) if items.iter().all(Value::is_string) => joined(Some(value)).len(),
        other => other.to_string().len(),
    };
    if mime.starts_with("image/") && !mime.contains("svg") {
        let encoded = joined(Some(value))
            .bytes()
            .filter(|byte| !byte.is_ascii_whitespace())
            .count();
        encoded / 4 * 3
    } else {
        length
    }
}

fn human_size(bytes: usize) -> String {
    const KB: usize = 1024;
    if bytes < KB {
        format!("{bytes} B")
    } else if bytes < KB * KB {
        format!("{} KB", bytes.div_ceil(KB))
    } else {
        format!("{} MB", bytes.div_ceil(KB * KB))
    }
}

/// A multiline string field, stored as a string or a list of lines.
fn joined(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(lines)) => lines.iter().filter_map(Value::as_str).collect(),
        _ => String::new(),
    }
}

fn parse(text: &str) -> Result<Value> {
    let notebook: Value = serde_json::from_str(text).context("notebook is not valid JSON")?;
    if notebook.get("nbformat").and_then(Value::as_u64) != Some(4) {
        bail!("only nbformat 4 notebooks are supported");
    }
    if !notebook.get("cells").is_some_and(Value::is_array) {
        bail!("notebook has no cells array");
    }
    Ok(notebook)
}

fn cells(notebook: &Value) -> &[Value] {
    notebook
        .get("cells")
        .and_then(Value::as_array)
        .map_or(&[][..], Vec::as_slice)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum CellType {
    Code,
    Markdown,
    Raw,
}

impl CellType {
    fn parse(name: &str) -> Result<Self> {
        match name {
            "code" => Ok(Self::Code),
            "markdown" => Ok(Self::Markdown),
            "raw" => Ok(Self::Raw),
            other => bail!("cell_type must be code, markdown or raw, not `{other}`"),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Markdown => "markdown",
            Self::Raw => "raw",
        }
    }
}

/// A notebook after one cell edit.
#[derive(Debug)]
pub struct NotebookEdit {
    /// The whole new file.
    pub text: String,
    /// What changed, such as `replaced cell 2 (code)`.
    pub summary: String,
    /// The index of the cell that was replaced, inserted or deleted.
    pub cell_index: usize,
}

/// Applies one `notebook_edit` call to a notebook's text.
///
/// Bytes outside the edited cell are kept as they are. Replacing a code
/// cell's source also clears its outputs and execution count.
///
/// # Errors
///
/// Returns an error when the text is not an nbformat 4 notebook, or the
/// arguments name no valid cell or operation.
pub fn edit_notebook(before: &str, arguments: &Value) -> Result<NotebookEdit> {
    let notebook = parse(before)?;
    let layout = Layout::scan(before)?;
    if layout.cells.len() != cells(&notebook).len() {
        bail!("notebook cells could not be located");
    }
    match arguments
        .get("edit_mode")
        .map_or(Some("replace"), Value::as_str)
    {
        Some("replace") => replace(before, &notebook, &layout, arguments),
        Some("insert") => insert(before, &notebook, &layout, arguments),
        Some("delete") => delete(before, &notebook, &layout, arguments),
        _ => bail!("edit_mode must be replace, insert or delete"),
    }
}

fn replace(
    before: &str,
    notebook: &Value,
    layout: &Layout,
    arguments: &Value,
) -> Result<NotebookEdit> {
    let index = target(notebook, arguments)?;
    let source = new_source(arguments)?;
    let cell = &cells(notebook)[index];
    let current = CellType::parse(cell.get("cell_type").and_then(Value::as_str).unwrap_or(""))?;
    let wanted = match arguments.get("cell_type") {
        None => current,
        Some(value) => CellType::parse(value.as_str().context("cell_type must be a string")?)?,
    };
    let (start, end) = layout.cells[index];
    let replacement = if wanted == current {
        respliced_cell(
            before,
            (start, end),
            layout.unit.as_deref(),
            cell,
            source,
            wanted,
        )?
    } else {
        let rebuilt = converted_cell(cell, wanted, source);
        to_json(&rebuilt, layout.unit.as_deref(), &layout.cell_indent)?
    };
    Ok(NotebookEdit {
        text: splice(before, start, end, &replacement),
        summary: format!("replaced cell {index} ({})", wanted.name()),
        cell_index: index,
    })
}

/// The cell's text with only its source, and for a code cell its outputs
/// and execution count, rewritten.
fn respliced_cell(
    text: &str,
    (start, end): (usize, usize),
    unit: Option<&str>,
    cell: &Value,
    source: &str,
    kind: CellType,
) -> Result<String> {
    let members = members(text, start)?;
    if !members.iter().any(|member| member.key == "source") {
        bail!("the cell has no source");
    }
    let as_string = cell.get("source").is_some_and(Value::is_string);
    let mut cell_text = text[start..end].to_owned();
    for member in members.iter().rev() {
        let value = match member.key.as_str() {
            "source" => source_value(source, as_string),
            "outputs" if kind == CellType::Code => json!([]),
            "execution_count" if kind == CellType::Code => Value::Null,
            _ => continue,
        };
        let indent = line_indent(text, member.key_start);
        let unit = indent.and(unit);
        let printed = to_json(&value, unit, indent.unwrap_or(""))?;
        let (value_start, value_end) = member.value;
        cell_text.replace_range(value_start - start..value_end - start, &printed);
    }
    Ok(cell_text)
}

/// An existing cell turned into another type, keeping its id and metadata.
fn converted_cell(cell: &Value, kind: CellType, source: &str) -> Value {
    let mut map = cell.as_object().cloned().unwrap_or_default();
    let as_string = cell.get("source").is_some_and(Value::is_string);
    map.insert("cell_type".to_owned(), Value::from(kind.name()));
    map.insert("source".to_owned(), source_value(source, as_string));
    if kind == CellType::Code {
        map.remove("attachments");
        map.insert("execution_count".to_owned(), Value::Null);
        map.insert("outputs".to_owned(), json!([]));
    } else {
        map.remove("execution_count");
        map.remove("outputs");
    }
    Value::Object(map)
}

fn insert(
    before: &str,
    notebook: &Value,
    layout: &Layout,
    arguments: &Value,
) -> Result<NotebookEdit> {
    let count = layout.cells.len();
    let index = match (arguments.get("cell_index"), arguments.get("cell_id")) {
        (Some(_), Some(_)) => bail!("give cell_index or cell_id, not both"),
        (Some(value), None) => {
            let index = as_index(value)?;
            if index > count {
                bail!(
                    "cell_index {index} is out of range: an insert takes 0 to {count} for a notebook of {count} cells"
                );
            }
            index
        }
        (None, Some(id)) => find_id(notebook, id)? + 1,
        (None, None) => count,
    };
    let kind = CellType::parse(
        arguments
            .get("cell_type")
            .and_then(Value::as_str)
            .context("an insert needs cell_type: code, markdown or raw")?,
    )?;
    let id = wants_ids(notebook).then(|| new_id(notebook)).transpose()?;
    let cell = new_cell(kind, new_source(arguments)?, id.as_deref());
    let printed = to_json(&cell, layout.unit.as_deref(), &layout.cell_indent)?;
    let text = if count == 0 {
        let inner = if layout.unit.is_some() {
            format!("\n{}{printed}\n{}", layout.cell_indent, layout.key_indent)
        } else {
            printed
        };
        splice(before, layout.open + 1, layout.close, &inner)
    } else if index < count {
        let start = layout.cells[index].0;
        let gap = gap_before(before, start);
        splice(before, start, start, &format!("{printed},{gap}"))
    } else {
        let (start, end) = layout.cells[count - 1];
        let gap = gap_before(before, start);
        splice(before, end, end, &format!(",{gap}{printed}"))
    };
    Ok(NotebookEdit {
        text,
        summary: format!("inserted {} cell {index}", kind.name()),
        cell_index: index,
    })
}

fn delete(
    before: &str,
    notebook: &Value,
    layout: &Layout,
    arguments: &Value,
) -> Result<NotebookEdit> {
    let index = target(notebook, arguments)?;
    let count = layout.cells.len();
    let (start, end) = layout.cells[index];
    let text = if count == 1 {
        splice(before, layout.open + 1, layout.close, "")
    } else if index + 1 < count {
        // The cell, its comma and the whitespace before the next cell.
        splice(before, start, layout.cells[index + 1].0, "")
    } else {
        // The previous cell's comma, the whitespace and the last cell.
        splice(before, layout.cells[index - 1].1, end, "")
    };
    Ok(NotebookEdit {
        text,
        summary: format!("deleted cell {index}"),
        cell_index: index,
    })
}

/// The cell a replace or delete names, by `cell_index` or `cell_id`.
fn target(notebook: &Value, arguments: &Value) -> Result<usize> {
    let count = cells(notebook).len();
    match (arguments.get("cell_index"), arguments.get("cell_id")) {
        (Some(_), Some(_)) => bail!("give cell_index or cell_id, not both"),
        (Some(value), None) => {
            let index = as_index(value)?;
            if count == 0 {
                bail!("cell_index {index} is out of range: the notebook has no cells");
            }
            if index >= count {
                bail!(
                    "cell_index {index} is out of range: the notebook has {count} cells (0 to {})",
                    count - 1
                );
            }
            Ok(index)
        }
        (None, Some(id)) => find_id(notebook, id),
        (None, None) => bail!("give cell_index or cell_id"),
    }
}

fn as_index(value: &Value) -> Result<usize> {
    value
        .as_u64()
        .and_then(|index| usize::try_from(index).ok())
        .context("cell_index must be a non-negative integer")
}

fn find_id(notebook: &Value, id: &Value) -> Result<usize> {
    let id = id.as_str().context("cell_id must be a string")?;
    cells(notebook)
        .iter()
        .position(|cell| cell.get("id").and_then(Value::as_str) == Some(id))
        .with_context(|| format!("no cell has id `{id}`"))
}

fn new_source(arguments: &Value) -> Result<&str> {
    arguments
        .get("new_source")
        .and_then(Value::as_str)
        .context("new_source must be a string")
}

/// Whether new cells get an id: nbformat 4.5 and later, or any cell has one.
fn wants_ids(notebook: &Value) -> bool {
    notebook
        .get("nbformat_minor")
        .and_then(Value::as_u64)
        .is_some_and(|minor| minor >= 5)
        || cells(notebook).iter().any(|cell| cell.get("id").is_some())
}

/// A random eight-character hex id that no cell uses yet.
fn new_id(notebook: &Value) -> Result<String> {
    loop {
        let mut random = [0_u8; 4];
        getrandom::fill(&mut random).context("cell id generation failed")?;
        let id = format!("{:08x}", u32::from_le_bytes(random));
        if find_id(notebook, &Value::from(id.as_str())).is_err() {
            return Ok(id);
        }
    }
}

fn new_cell(kind: CellType, source: &str, id: Option<&str>) -> Value {
    let mut cell = Map::new();
    cell.insert("cell_type".to_owned(), Value::from(kind.name()));
    if kind == CellType::Code {
        cell.insert("execution_count".to_owned(), Value::Null);
    }
    if let Some(id) = id {
        cell.insert("id".to_owned(), Value::from(id));
    }
    cell.insert("metadata".to_owned(), json!({}));
    if kind == CellType::Code {
        cell.insert("outputs".to_owned(), json!([]));
    }
    cell.insert("source".to_owned(), source_value(source, false));
    Value::Object(cell)
}

/// Source as nbformat stores it: a list of lines that keep their newlines,
/// or one string when the cell already used one.
fn source_value(source: &str, as_string: bool) -> Value {
    if as_string {
        Value::from(source)
    } else {
        Value::Array(
            source
                .split_inclusive('\n')
                .map(Value::from)
                .collect::<Vec<_>>(),
        )
    }
}

/// `value` printed with `unit` as the indent and every line after the first
/// starting with `indent`; on one line when `unit` is `None`.
fn to_json(value: &Value, unit: Option<&str>, indent: &str) -> Result<String> {
    let Some(unit) = unit else {
        return serde_json::to_string(value).context("failed to print notebook JSON");
    };
    let mut printed = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(unit.as_bytes());
    let mut serializer = serde_json::Serializer::with_formatter(&mut printed, formatter);
    value
        .serialize(&mut serializer)
        .context("failed to print notebook JSON")?;
    let printed = String::from_utf8(printed).context("printed notebook JSON is not UTF-8")?;
    // Newlines inside JSON strings are escaped, so every raw one is layout.
    Ok(printed.replace('\n', &format!("\n{indent}")))
}

fn splice(text: &str, start: usize, end: usize, replacement: &str) -> String {
    let mut spliced = String::with_capacity(text.len() - (end - start) + replacement.len());
    spliced.push_str(&text[..start]);
    spliced.push_str(replacement);
    spliced.push_str(&text[end..]);
    spliced
}

/// The whitespace between the token before `position` and `position`.
fn gap_before(text: &str, position: usize) -> &str {
    let trimmed = text[..position].trim_end_matches([' ', '\t', '\n', '\r']);
    &text[trimmed.len()..position]
}

/// The whitespace from the start of `position`'s line to `position`, or
/// `None` when something else comes first on that line.
fn line_indent(text: &str, position: usize) -> Option<&str> {
    let line_start = text[..position].rfind('\n')? + 1;
    let indent = &text[line_start..position];
    indent
        .bytes()
        .all(|byte| byte == b' ' || byte == b'\t')
        .then_some(indent)
}

/// Where the cells sit in a notebook's text, and how it is indented.
struct Layout {
    /// The byte offsets of the cells array's `[` and `]`.
    open: usize,
    close: usize,
    /// Each cell's byte span.
    cells: Vec<(usize, usize)>,
    /// One level of indent, or `None` for a notebook printed on one line.
    unit: Option<String>,
    /// The indent of the `cells` key, and of each cell.
    key_indent: String,
    cell_indent: String,
}

impl Layout {
    fn scan(text: &str) -> Result<Self> {
        let start = skip_whitespace(text.as_bytes(), 0);
        let cells_member = members(text, start)?
            .into_iter()
            .find(|member| member.key == "cells")
            .context("notebook has no cells array")?;
        let open = cells_member.value.0;
        let (cells, close) = elements(text, open)?;
        // A top-level key is indented by exactly one level.
        let unit = line_indent(text, cells_member.key_start).map(str::to_owned);
        let key_indent = unit.clone().unwrap_or_default();
        let cell_indent = cells
            .first()
            .and_then(|&(first, _)| line_indent(text, first))
            .map_or_else(|| key_indent.repeat(2), str::to_owned);
        Ok(Self {
            open,
            close,
            cells,
            unit,
            key_indent,
            cell_indent,
        })
    }
}

/// One `"key": value` member of a JSON object.
struct Member {
    key: String,
    key_start: usize,
    /// The value's byte span.
    value: (usize, usize),
}

/// The members of the object whose `{` is at `open`.
fn members(text: &str, open: usize) -> Result<Vec<Member>> {
    let bytes = text.as_bytes();
    if bytes.get(open) != Some(&b'{') {
        bail!("expected a JSON object");
    }
    let mut members = Vec::new();
    let mut position = skip_whitespace(bytes, open + 1);
    if bytes.get(position) == Some(&b'}') {
        return Ok(members);
    }
    loop {
        let key_start = position;
        let key_end = string_end(bytes, key_start)?;
        let key: String =
            serde_json::from_str(&text[key_start..key_end]).context("bad notebook key")?;
        position = skip_whitespace(bytes, key_end);
        if bytes.get(position) != Some(&b':') {
            bail!("expected `:` in notebook JSON");
        }
        let value_start = skip_whitespace(bytes, position + 1);
        let value_end = value_end(bytes, value_start)?;
        members.push(Member {
            key,
            key_start,
            value: (value_start, value_end),
        });
        position = skip_whitespace(bytes, value_end);
        match bytes.get(position) {
            Some(b',') => position = skip_whitespace(bytes, position + 1),
            Some(b'}') => return Ok(members),
            _ => bail!("malformed object in notebook JSON"),
        }
    }
}

/// The element spans of the array whose `[` is at `open`, and the offset
/// of its `]`.
fn elements(text: &str, open: usize) -> Result<(Vec<(usize, usize)>, usize)> {
    let bytes = text.as_bytes();
    if bytes.get(open) != Some(&b'[') {
        bail!("notebook cells is not an array");
    }
    let mut elements = Vec::new();
    let mut position = skip_whitespace(bytes, open + 1);
    if bytes.get(position) == Some(&b']') {
        return Ok((elements, position));
    }
    loop {
        let end = value_end(bytes, position)?;
        elements.push((position, end));
        position = skip_whitespace(bytes, end);
        match bytes.get(position) {
            Some(b',') => position = skip_whitespace(bytes, position + 1),
            Some(b']') => return Ok((elements, position)),
            _ => bail!("malformed array in notebook JSON"),
        }
    }
}

fn skip_whitespace(bytes: &[u8], mut position: usize) -> usize {
    while bytes
        .get(position)
        .is_some_and(|byte| matches!(byte, b' ' | b'\t' | b'\n' | b'\r'))
    {
        position += 1;
    }
    position
}

/// The offset just past the string whose opening quote is at `start`.
fn string_end(bytes: &[u8], start: usize) -> Result<usize> {
    if bytes.get(start) != Some(&b'"') {
        bail!("expected a JSON string");
    }
    let mut position = start + 1;
    loop {
        match bytes.get(position) {
            Some(b'\\') => position += 2,
            Some(b'"') => return Ok(position + 1),
            Some(_) => position += 1,
            None => bail!("unterminated string in notebook JSON"),
        }
    }
}

/// The offset just past the JSON value that starts at `start`.
fn value_end(bytes: &[u8], start: usize) -> Result<usize> {
    match bytes.get(start) {
        Some(b'"') => string_end(bytes, start),
        Some(b'{' | b'[') => {
            let mut depth = 0_usize;
            let mut position = start;
            loop {
                match bytes.get(position) {
                    Some(b'"') => {
                        position = string_end(bytes, position)?;
                        continue;
                    }
                    Some(b'{' | b'[') => depth += 1,
                    Some(b'}' | b']') => {
                        depth -= 1;
                        if depth == 0 {
                            return Ok(position + 1);
                        }
                    }
                    Some(_) => {}
                    None => bail!("unterminated value in notebook JSON"),
                }
                position += 1;
            }
        }
        Some(_) => {
            let mut position = start;
            while bytes.get(position).is_some_and(|byte| {
                !matches!(byte, b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r')
            }) {
                position += 1;
            }
            Ok(position)
        }
        None => bail!("unexpected end of notebook JSON"),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{edit_notebook, notebook_view};

    // An nbformat 4.5 notebook as Jupyter writes it: indent 1, sorted keys.
    const HEAD: &str = "{\n \"cells\": [\n";
    const INTRO: &str = r##"  {
   "cell_type": "markdown",
   "id": "intro",
   "metadata": {},
   "source": [
    "# Title\n",
    "Some *text*"
   ]
  }"##;
    const PLOT: &str = r#"  {
   "cell_type": "code",
   "execution_count": 3,
   "id": "plot",
   "metadata": {
    "tags": [
     "keep"
    ]
   },
   "outputs": [
    {
     "name": "stdout",
     "output_type": "stream",
     "text": [
      "hello\n"
     ]
    },
    {
     "data": {
      "image/png": "IMAGE",
      "text/plain": [
       "<Figure size 640x480>"
      ]
     },
     "metadata": {},
     "output_type": "display_data"
    }
   ],
   "source": [
    "print('hello')"
   ]
  }"#;
    const BOOM: &str = r#"  {
   "cell_type": "code",
   "execution_count": 4,
   "id": "boom",
   "metadata": {},
   "outputs": [
    {
     "ename": "ValueError",
     "evalue": "bad value",
     "output_type": "error",
     "traceback": [
      "Traceback (most recent call last)",
      "ValueError: bad value"
     ]
    }
   ],
   "source": [
    "raise ValueError('bad value')"
   ]
  }"#;
    const TAIL: &str = r#"
 ],
 "metadata": {
  "kernelspec": {
   "display_name": "Python 3",
   "language": "python",
   "name": "python3"
  }
 },
 "nbformat": 4,
 "nbformat_minor": 5
}
"#;

    // An nbformat 4.4 notebook, whose cells have no ids.
    const OLD_A: &str = r#"  {
   "cell_type": "code",
   "execution_count": null,
   "metadata": {},
   "outputs": [],
   "source": [
    "a = 1"
   ]
  }"#;
    const OLD_B: &str = r#"  {
   "cell_type": "markdown",
   "metadata": {},
   "source": [
    "note"
   ]
  }"#;
    const OLD_TAIL: &str = r#"
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 4
}
"#;

    fn notebook(cells: &[&str], tail: &str) -> String {
        format!("{HEAD}{}{tail}", cells.join(",\n"))
    }

    fn current() -> String {
        // 16 KiB of base64 decodes to 12 KiB.
        notebook(&[INTRO, PLOT, BOOM], TAIL).replace("IMAGE", &"A".repeat(16 * 1024))
    }

    fn old() -> String {
        notebook(&[OLD_A, OLD_B], OLD_TAIL)
    }

    fn edit(before: &str, arguments: &Value) -> String {
        edit_notebook(before, arguments).expect("edit applies").text
    }

    fn error(before: &str, arguments: &Value) -> String {
        edit_notebook(before, arguments)
            .expect_err("edit is refused")
            .to_string()
    }

    #[test]
    fn cells_read_with_their_type_id_and_source() {
        let view = notebook_view(&current()).expect("a notebook");
        assert!(
            view.starts_with("notebook: nbformat 4.5, 3 cells, language python\n"),
            "{view}"
        );
        assert!(
            view.contains("\n[cell 0] markdown · id intro\n# Title\nSome *text*\n"),
            "{view}"
        );
        assert!(
            view.contains("\n[cell 1] code · id plot · In [3]\nprint('hello')\n"),
            "{view}"
        );
        assert!(!view.contains("\"cell_type\""), "{view}");
    }

    #[test]
    fn outputs_are_summarised() {
        let view = notebook_view(&current()).expect("a notebook");
        assert!(
            view.contains(
                "print('hello')\n[output: stdout]\nhello\n[output: display_data]\n\
                 [image/png output, 12 KB]\n<Figure size 640x480>\n"
            ),
            "{view}"
        );
        assert!(!view.contains("AAAA"), "image data is left out");
        assert!(
            view.contains("[output: error] ValueError: bad value\n[traceback: 2 lines left out]\n"),
            "{view}"
        );
    }

    #[test]
    fn long_text_outputs_are_shortened() {
        let text = (0..100)
            .map(|line| format!("line {line}\n"))
            .collect::<Vec<_>>();
        let cell = json!({
            "cell_type": "code",
            "execution_count": 1,
            "metadata": {},
            "outputs": [{"name": "stdout", "output_type": "stream", "text": text}],
            "source": "for i in range(100): print(f'line {i}')"
        });
        let notebook = json!({"cells": [cell], "metadata": {}, "nbformat": 4, "nbformat_minor": 4});
        let view = notebook_view(&notebook.to_string()).expect("a notebook");
        assert!(view.contains("line 39\n"), "{view}");
        assert!(!view.contains("line 40\n"), "{view}");
        assert!(view.contains("more bytes of output left out]"), "{view}");
    }

    #[test]
    fn notebooks_without_ids_read_too() {
        let view = notebook_view(&old()).expect("a notebook");
        assert!(
            view.starts_with("notebook: nbformat 4.4, 2 cells\n"),
            "{view}"
        );
        assert!(view.contains("\n[cell 0] code\na = 1\n"), "{view}");
        assert!(view.contains("\n[cell 1] markdown\nnote\n"), "{view}");
        assert!(!view.contains(" id "), "{view}");
    }

    #[test]
    fn other_json_is_not_a_notebook() {
        assert!(notebook_view("{}").is_none());
        assert!(notebook_view("not json").is_none());
        assert!(notebook_view(r#"{"nbformat": 3, "worksheets": []}"#).is_none());
        assert!(error("{}", &json!({"cell_index": 0, "new_source": "x"})).contains("nbformat 4"));
    }

    #[test]
    fn replacing_a_code_cell_clears_its_outputs_and_keeps_the_rest() {
        let before = current();
        let after = edit(
            &before,
            &json!({"cell_index": 1, "new_source": "print('bye')\nx = 1"}),
        );
        let new_plot = r#"  {
   "cell_type": "code",
   "execution_count": null,
   "id": "plot",
   "metadata": {
    "tags": [
     "keep"
    ]
   },
   "outputs": [],
   "source": [
    "print('bye')\n",
    "x = 1"
   ]
  }"#;
        assert_eq!(after, notebook(&[INTRO, new_plot, BOOM], TAIL));
    }

    #[test]
    fn a_cell_can_be_named_by_id() {
        let after = edit(
            &current(),
            &json!({"cell_id": "intro", "new_source": "# New title\n"}),
        );
        let new_intro = INTRO.replace("\"# Title\\n\",\n    \"Some *text*\"", "\"# New title\\n\"");
        let expected =
            notebook(&[&new_intro, PLOT, BOOM], TAIL).replace("IMAGE", &"A".repeat(16 * 1024));
        assert_eq!(after, expected);
    }

    #[test]
    fn an_unchanged_source_round_trips_byte_for_byte() {
        let before = current();
        let after = edit(
            &before,
            &json!({"cell_index": 0, "new_source": "# Title\nSome *text*"}),
        );
        assert_eq!(after, before);
        let before = old();
        assert_eq!(
            edit(&before, &json!({"cell_index": 0, "new_source": "a = 1"})),
            before
        );
    }

    #[test]
    fn string_sources_stay_strings() {
        let before = r#"{"cells":[{"cell_type":"raw","metadata":{},"source":"a"}],"metadata":{},"nbformat":4,"nbformat_minor":4}"#;
        let after = edit(before, &json!({"cell_index": 0, "new_source": "b\nc"}));
        assert_eq!(
            after,
            before.replace(r#""source":"a""#, r#""source":"b\nc""#)
        );
    }

    #[test]
    fn changing_a_cell_type_rebuilds_only_that_cell() {
        let before = current();
        let after = edit(
            &before,
            &json!({"cell_index": 0, "cell_type": "code", "new_source": "1 + 1"}),
        );
        let parsed: Value = serde_json::from_str(&after).expect("valid JSON");
        assert_eq!(
            parsed["cells"][0],
            json!({
                "cell_type": "code",
                "execution_count": null,
                "id": "intro",
                "metadata": {},
                "outputs": [],
                "source": ["1 + 1"]
            })
        );
        assert!(after.starts_with("{\n \"cells\": [\n  {\n   \"cell_type\": \"code\",\n"));
        let rest = &before[HEAD.len() + INTRO.len()..];
        assert!(after.ends_with(rest), "{after}");

        let back = edit(
            &after,
            &json!({"cell_index": 0, "cell_type": "markdown", "new_source": "text"}),
        );
        let parsed: Value = serde_json::from_str(&back).expect("valid JSON");
        assert!(parsed["cells"][0].get("outputs").is_none());
        assert!(parsed["cells"][0].get("execution_count").is_none());
    }

    #[test]
    fn inserting_keeps_the_notebooks_layout() {
        let added = r##"  {
   "cell_type": "markdown",
   "metadata": {},
   "source": [
    "# Added\n",
    "text"
   ]
  }"##;
        let arguments = |extra: Value| {
            let mut arguments = json!({"edit_mode": "insert", "cell_type": "markdown", "new_source": "# Added\ntext"});
            arguments
                .as_object_mut()
                .expect("an object")
                .extend(extra.as_object().expect("an object").clone());
            arguments
        };
        let before = old();
        assert_eq!(
            edit(&before, &arguments(json!({"cell_index": 0}))),
            notebook(&[added, OLD_A, OLD_B], OLD_TAIL)
        );
        assert_eq!(
            edit(&before, &arguments(json!({"cell_index": 1}))),
            notebook(&[OLD_A, added, OLD_B], OLD_TAIL)
        );
        assert_eq!(
            edit(&before, &arguments(json!({}))),
            notebook(&[OLD_A, OLD_B, added], OLD_TAIL)
        );
        let empty = notebook(&[], OLD_TAIL).replace("[\n\n ]", "[]");
        assert_eq!(
            edit(&empty, &arguments(json!({}))),
            notebook(&[added], OLD_TAIL)
        );
    }

    #[test]
    fn inserted_code_cells_get_an_id_in_nbformat_4_5() {
        let before = current();
        let after = edit(
            &before,
            &json!({"edit_mode": "insert", "cell_id": "intro", "cell_type": "code", "new_source": "x"}),
        );
        let parsed: Value = serde_json::from_str(&after).expect("valid JSON");
        let cell = &parsed["cells"][1];
        assert_eq!(cell["cell_type"], "code");
        assert_eq!(cell["outputs"], json!([]));
        assert_eq!(cell["execution_count"], Value::Null);
        let id = cell["id"].as_str().expect("an id");
        assert!(id.len() == 8 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
        let head = &before[..HEAD.len() + INTRO.len()];
        let tail = &before[HEAD.len() + INTRO.len()..];
        assert!(after.starts_with(head));
        assert!(after.ends_with(tail));
        assert!(after[head.len()..].starts_with(",\n  {\n   \"cell_type\": \"code\",\n"));
    }

    #[test]
    fn deleting_removes_exactly_one_cell() {
        let before = old();
        let delete = |index: usize| {
            edit(
                &before,
                &json!({"edit_mode": "delete", "cell_index": index}),
            )
        };
        assert_eq!(delete(0), notebook(&[OLD_B], OLD_TAIL));
        assert_eq!(delete(1), notebook(&[OLD_A], OLD_TAIL));
        let single = notebook(&[OLD_A], OLD_TAIL);
        let emptied = edit(&single, &json!({"edit_mode": "delete", "cell_index": 0}));
        assert_eq!(emptied, notebook(&[], OLD_TAIL).replace("[\n\n ]", "[]"));
        let after = edit(
            &current(),
            &json!({"edit_mode": "delete", "cell_id": "plot"}),
        );
        assert_eq!(after, notebook(&[INTRO, BOOM], TAIL));
    }

    #[test]
    fn one_line_notebooks_stay_on_one_line() {
        let before = r#"{"cells":[{"cell_type":"raw","metadata":{},"source":["a"]}],"metadata":{},"nbformat":4,"nbformat_minor":4}"#;
        let after = edit(
            before,
            &json!({"edit_mode": "insert", "cell_type": "raw", "new_source": "b"}),
        );
        assert_eq!(
            after,
            r#"{"cells":[{"cell_type":"raw","metadata":{},"source":["a"]},{"cell_type":"raw","metadata":{},"source":["b"]}],"metadata":{},"nbformat":4,"nbformat_minor":4}"#
        );
        assert_eq!(
            edit(&after, &json!({"edit_mode": "delete", "cell_index": 1})),
            before
        );
    }

    #[test]
    fn bad_targets_are_refused() {
        let before = current();
        let message = error(&before, &json!({"cell_index": 3, "new_source": "x"}));
        assert!(message.contains("out of range"), "{message}");
        assert!(message.contains("3 cells (0 to 2)"), "{message}");
        let message = error(
            &before,
            &json!({"edit_mode": "insert", "cell_index": 4, "cell_type": "code", "new_source": "x"}),
        );
        assert!(message.contains("out of range"), "{message}");
        let message = error(&before, &json!({"edit_mode": "delete", "cell_index": 9}));
        assert!(message.contains("out of range"), "{message}");
        let message = error(&before, &json!({"cell_id": "nope", "new_source": "x"}));
        assert!(message.contains("no cell has id `nope`"), "{message}");
        let message = error(
            &before,
            &json!({"cell_index": 0, "cell_id": "intro", "new_source": "x"}),
        );
        assert!(message.contains("not both"), "{message}");
        let message = error(&before, &json!({"new_source": "x"}));
        assert!(message.contains("give cell_index or cell_id"), "{message}");
        let message = error(&before, &json!({"edit_mode": "insert", "new_source": "x"}));
        assert!(message.contains("cell_type"), "{message}");
        let message = error(&before, &json!({"edit_mode": "move", "cell_index": 0}));
        assert!(message.contains("edit_mode"), "{message}");
    }
}
