//! Crumb's file edits as ACP `diff` tool-call content.
//!
//! An edit that waits for approval is previewed from its arguments; an edit
//! that already ran is shown from its review checkpoint. Either way the
//! editor gets absolute `locations`, and a `diff` when both sides are UTF-8
//! text within [`MAX_DIFF_SIDE`] and pass the checkpoint's secret checks.
//! Otherwise it gets the locations only.

use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};

use crumb_tools::CheckpointStore;
use serde_json::{Map, Value, json};

/// The most text sent for each side of a diff; larger edits send locations.
pub(crate) const MAX_DIFF_SIDE: usize = 256 * 1024;

/// Crumb's own file-editing tools, whose calls carry a diff.
pub(crate) fn is_edit_tool(name: &str) -> bool {
    matches!(name, "write_file" | "edit_file")
}

/// `locations`, and `content` with one diff when `texts` is shown.
fn edit_fields(path: &Path, texts: Option<(Option<String>, String)>) -> Map<String, Value> {
    let path = path.display().to_string();
    let mut fields = Map::new();
    fields.insert("locations".to_owned(), json!([{"path": path}]));
    if let Some((old_text, new_text)) = texts {
        fields.insert(
            "content".to_owned(),
            json!([{"type": "diff", "path": path, "oldText": old_text, "newText": new_text}]),
        );
    }
    fields
}

/// A preview of an edit that has not run yet, from the tool's arguments.
/// `None` when the call names no safe workspace file (the tool refuses it).
pub(crate) fn proposed(cwd: &Path, tool: &str, arguments: &Value) -> Option<Map<String, Value>> {
    let preview = preview(cwd, tool, arguments)?;
    Some(edit_fields(&preview.target, preview.texts))
}

/// What an edit that waits for approval would change.
pub(crate) struct EditPreview {
    /// The path as the tool call names it, relative to the workspace.
    pub(crate) relative: PathBuf,
    target: PathBuf,
    /// The old text (`None` for a new file) and the new text, when they
    /// can be shown: UTF-8, within [`MAX_DIFF_SIDE`] and free of secrets.
    pub(crate) texts: Option<(Option<String>, String)>,
}

/// Previews a `write_file` or `edit_file` call from its arguments and the
/// file on disk. `None` when it names no safe workspace file.
pub(crate) fn preview(cwd: &Path, tool: &str, arguments: &Value) -> Option<EditPreview> {
    let requested = arguments.get("path").and_then(Value::as_str)?;
    let (relative, target) = workspace_file(cwd, requested)?;
    let texts = current_text(&target).ok().and_then(|before| {
        let (old_text, new_text) = match tool {
            "write_file" => (before, arguments.get("content")?.as_str()?.to_owned()),
            "edit_file" => edited(before, arguments)?,
            _ => return None,
        };
        shown(cwd, &relative, old_text, new_text)
    });
    Some(EditPreview {
        relative,
        target,
        texts,
    })
}

/// The old and new text of a finished edit, from the checkpoint its tool
/// output names. `None` when there is no checkpoint or it is not text.
pub(crate) fn completed_texts(cwd: &Path, output: &str) -> Option<(Option<String>, String)> {
    let id = output
        .lines()
        .find_map(|line| line.strip_prefix("checkpoint: "))?
        .trim();
    let store = CheckpointStore::new(cwd, MAX_DIFF_SIDE).ok()?;
    let (_, before, after) = store.texts(id).ok()?;
    Some((before, after))
}

/// A finished edit from its checkpoint, named in the tool's output.
pub(crate) fn completed(cwd: &Path, output: &str) -> Option<Map<String, Value>> {
    let id = output
        .lines()
        .find_map(|line| line.strip_prefix("checkpoint: "))?
        .trim();
    let store = CheckpointStore::new(cwd, MAX_DIFF_SIDE).ok()?;
    let (path, texts) = match store.texts(id) {
        Ok((checkpoint, before, after)) => (checkpoint.file.path, Some((before, after))),
        // Too large or not text: the file is still worth pointing at.
        Err(_) => (store.load(id).ok()?.file.path, None),
    };
    Some(edit_fields(&cwd.join(path), texts))
}

/// The old and new text of an `edit_file` call: the whole file when its
/// `old_text` matches once, else the replaced block itself.
fn edited(before: Option<String>, arguments: &Value) -> Option<(Option<String>, String)> {
    let old_text = arguments.get("old_text")?.as_str()?;
    let new_text = arguments.get("new_text")?.as_str()?;
    if let Some(before) = before
        && !old_text.is_empty()
        && before.matches(old_text).count() == 1
    {
        let after = before.replacen(old_text, new_text, 1);
        return Some((Some(before), after));
    }
    Some((Some(old_text.to_owned()), new_text.to_owned()))
}

/// The texts if they are small enough and free of secrets.
fn shown(
    cwd: &Path,
    relative: &Path,
    old_text: Option<String>,
    new_text: String,
) -> Option<(Option<String>, String)> {
    let store = CheckpointStore::new(cwd, MAX_DIFF_SIDE).ok()?;
    store
        .validate_edit(
            relative,
            old_text.as_deref().map(str::as_bytes),
            new_text.as_bytes(),
        )
        .ok()?;
    Some((old_text, new_text))
}

/// A workspace-relative file a write tool may touch, and its absolute path.
fn workspace_file(cwd: &Path, requested: &str) -> Option<(PathBuf, PathBuf)> {
    let relative = Path::new(requested);
    let safe = relative.components().all(|component| {
        matches!(component, Component::Normal(name)
            if !matches!(name.to_str(), Some(".git" | ".crumb" | ".ssh")))
    });
    if requested.is_empty() || !safe {
        return None;
    }
    let root = fs::canonicalize(cwd).ok()?;
    let parent = fs::canonicalize(root.join(relative.parent()?)).ok()?;
    if !parent.starts_with(&root) {
        return None;
    }
    Some((relative.to_path_buf(), parent.join(relative.file_name()?)))
}

/// The file's text now, `None` when it does not exist yet. An error when it
/// cannot be shown: not a regular file, too large, or binary.
fn current_text(target: &Path) -> Result<Option<String>, ()> {
    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
    };
    if !metadata.is_file() || metadata.len() > MAX_DIFF_SIDE as u64 {
        return Err(());
    }
    let mut bytes = Vec::new();
    fs::File::open(target)
        .and_then(|file| file.take(MAX_DIFF_SIDE as u64 + 1).read_to_end(&mut bytes))
        .map_err(|_| ())?;
    if bytes.len() > MAX_DIFF_SIDE {
        return Err(());
    }
    String::from_utf8(bytes).map(Some).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn root(dir: &tempfile::TempDir) -> PathBuf {
        fs::canonicalize(dir.path()).unwrap()
    }

    #[test]
    fn a_new_file_previews_with_no_old_text() {
        let dir = workspace();
        let fields = proposed(
            dir.path(),
            "write_file",
            &json!({"path": "src/new.rs", "content": "fn main() {}\n"}),
        );
        // `src` does not exist yet, so the tool would refuse the write.
        assert!(fields.is_none());
        fs::create_dir(dir.path().join("src")).unwrap();
        let fields = Value::Object(
            proposed(
                dir.path(),
                "write_file",
                &json!({"path": "src/new.rs", "content": "fn main() {}\n"}),
            )
            .unwrap(),
        );
        let path = root(&dir).join("src/new.rs").display().to_string();
        assert_eq!(
            fields,
            json!({
                "locations": [{"path": path}],
                "content": [{
                    "type": "diff",
                    "path": path,
                    "oldText": null,
                    "newText": "fn main() {}\n",
                }],
            })
        );
    }

    #[test]
    fn an_edit_previews_the_whole_file() {
        let dir = workspace();
        fs::write(dir.path().join("lib.rs"), "a\nb\nc\n").unwrap();
        let fields = proposed(
            dir.path(),
            "edit_file",
            &json!({"path": "lib.rs", "old_text": "b\n", "new_text": "B\n"}),
        )
        .unwrap();
        assert_eq!(fields["content"][0]["oldText"], "a\nb\nc\n");
        assert_eq!(fields["content"][0]["newText"], "a\nB\nc\n");
        // An ambiguous block shows just the replacement.
        let fields = proposed(
            dir.path(),
            "edit_file",
            &json!({"path": "lib.rs", "old_text": "\n", "new_text": ";\n"}),
        )
        .unwrap();
        assert_eq!(fields["content"][0]["oldText"], "\n");
        assert_eq!(fields["content"][0]["newText"], ";\n");
    }

    #[test]
    fn large_or_secret_edits_send_locations_only() {
        let dir = workspace();
        let large = "x".repeat(MAX_DIFF_SIDE + 1);
        let fields = proposed(
            dir.path(),
            "write_file",
            &json!({"path": "big.txt", "content": large}),
        )
        .unwrap();
        assert!(fields.get("content").is_none());
        let path = root(&dir).join("big.txt").display().to_string();
        assert_eq!(fields["locations"], json!([{"path": path}]));
        fs::write(dir.path().join("big.txt"), &large).unwrap();
        let fields = proposed(
            dir.path(),
            "write_file",
            &json!({"path": "big.txt", "content": "small"}),
        )
        .unwrap();
        assert!(fields.get("content").is_none(), "the old side is too large");
        let fields = proposed(
            dir.path(),
            "write_file",
            &json!({"path": ".env", "content": "TOKEN=1"}),
        )
        .unwrap();
        assert!(
            fields.get("content").is_none(),
            "credential files are not shown"
        );
    }

    #[test]
    fn paths_outside_the_workspace_are_not_read() {
        let dir = workspace();
        for path in ["../etc/passwd", "/etc/passwd", ".git/config", ""] {
            let arguments = json!({"path": path, "content": "x"});
            assert!(
                proposed(dir.path(), "write_file", &arguments).is_none(),
                "{path}"
            );
        }
    }

    #[test]
    fn a_finished_edit_is_shown_from_its_checkpoint() {
        let dir = workspace();
        fs::write(dir.path().join("notes.txt"), "after\n").unwrap();
        let store = CheckpointStore::new(dir.path(), MAX_DIFF_SIDE).unwrap();
        let checkpoint = store
            .record_edit(Path::new("notes.txt"), Some(b"before\n"), b"after\n")
            .unwrap();
        let output = format!("edited notes.txt (+1 -1)\ncheckpoint: {}", checkpoint.id);
        let fields = completed(&root(&dir), &output).unwrap();
        assert_eq!(fields["content"][0]["type"], "diff");
        assert_eq!(fields["content"][0]["oldText"], "before\n");
        assert_eq!(fields["content"][0]["newText"], "after\n");
        assert!(completed(&root(&dir), "no checkpoint here").is_none());
    }
}
