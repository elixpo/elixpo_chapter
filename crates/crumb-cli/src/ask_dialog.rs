//! The terminal's dialog for `ask_user`: one question, or several as tabs.

use anyhow::Result;
use crumb_agent::{QuestionAnswer, QuestionKind, UserQuestion};
use crumb_ui::Renderer;

use crate::choice_dialog::{self, ChoiceDialog, DialogOutcome, DialogRow};

/// The text width inside the narrowest dialog.
const NOTE_WIDTH: usize = 52;

struct Tab<'a> {
    question: &'a UserQuestion,
    rows: Vec<DialogRow>,
    cursor: usize,
    answer: Option<QuestionAnswer>,
}

enum Step {
    Answered(QuestionAnswer),
    Move { forward: bool },
    Stay,
    Skip,
}

impl<'a> Tab<'a> {
    fn new(question: &'a UserQuestion) -> Self {
        let multiple = question.kind == QuestionKind::Multiple;
        let mut rows = question
            .options
            .iter()
            .map(|option| DialogRow {
                label: if option.recommended {
                    format!("{} (recommended)", option.label)
                } else {
                    option.label.clone()
                },
                detail: option.description.clone().unwrap_or_default(),
                checked: multiple.then_some(option.recommended),
            })
            .collect::<Vec<_>>();
        if question.allow_other {
            rows.push(DialogRow {
                label: "Other…".to_owned(),
                detail: "type your own answer".to_owned(),
                checked: multiple.then_some(false),
            });
        }
        let cursor = question
            .options
            .iter()
            .position(|option| option.recommended)
            .unwrap_or(0);
        Self {
            question,
            rows,
            cursor,
            answer: None,
        }
    }

    fn header(&self) -> &str {
        self.question.header.as_deref().unwrap_or("Question")
    }
}

/// Asks every tab; skipping any of them dismisses the whole question.
pub(crate) fn ask(
    question: &UserQuestion,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<QuestionAnswer> {
    let mut tabs = question.tabs().map(Tab::new).collect::<Vec<_>>();
    let count = tabs.len();
    let mut current = 0;
    loop {
        let bar = (count > 1).then(|| tab_bar(&tabs, current));
        match step(&mut tabs[current], bar.as_deref(), renderer, fullscreen)? {
            Step::Answered(answer) => {
                tabs[current].answer = Some(answer);
                let open = (1..=count)
                    .map(|offset| (current + offset) % count)
                    .find(|&index| tabs[index].answer.is_none());
                match open {
                    Some(next) => current = next,
                    None => break,
                }
            }
            Step::Move { forward } => {
                current = (current + if forward { 1 } else { count - 1 }) % count;
            }
            Step::Stay => {}
            Step::Skip => return Ok(QuestionAnswer::Dismissed),
        }
    }
    let mut answers = tabs
        .into_iter()
        .filter_map(|tab| tab.answer)
        .collect::<Vec<_>>();
    Ok(if question.more.is_empty() {
        answers.pop().unwrap_or(QuestionAnswer::Dismissed)
    } else {
        QuestionAnswer::Each(answers)
    })
}

/// The transcript line for what the user answered.
pub(crate) fn summary(answer: &QuestionAnswer) -> String {
    match answer {
        QuestionAnswer::Selected(choices) => format!("You chose: {}", choices.join(", ")),
        QuestionAnswer::Text(text) => format!("You answered: {text}"),
        QuestionAnswer::Each(answers) => {
            answers.iter().map(summary).collect::<Vec<_>>().join(" · ")
        }
        QuestionAnswer::Dismissed => "You skipped this question".to_owned(),
    }
}

fn step(
    tab: &mut Tab<'_>,
    bar: Option<&str>,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<Step> {
    let question = tab.question;
    if question.kind == QuestionKind::Text {
        return text_step(tab, bar, renderer, fullscreen);
    }
    let multiple = question.kind == QuestionKind::Multiple;
    let mut notes = wrap(&question.prompt);
    notes.extend(bar.map(str::to_owned));
    let mut hint = if multiple {
        "↑/↓ · Space toggle · Enter confirm · Esc skip".to_owned()
    } else {
        "↑/↓ choose · Enter select · Esc skip".to_owned()
    };
    if bar.is_some() {
        hint = format!("←/→ tabs · {hint}");
    }
    let dialog = ChoiceDialog {
        title: question.header.as_deref().unwrap_or("Crumb asks"),
        notes: &notes,
        hint: &hint,
        actions: if bar.is_some() { &['←', '→'] } else { &[] },
    };
    let ticks = |rows: &[DialogRow]| rows.iter().map(|row| row.checked).collect::<Vec<_>>();
    let before = ticks(&tab.rows);
    let outcome = choice_dialog::run_choice_dialog_at(
        renderer,
        &dialog,
        &mut tab.rows,
        tab.cursor,
        fullscreen,
    )?;
    let highlighted = match outcome {
        DialogOutcome::Chosen(index) => index,
        DialogOutcome::Action(key, index) => {
            tab.cursor = index;
            if ticks(&tab.rows) != before {
                tab.answer = None;
            }
            return Ok(Step::Move {
                forward: key == '→',
            });
        }
        DialogOutcome::Cancelled => return Ok(Step::Skip),
    };
    tab.cursor = highlighted;
    chosen(tab, highlighted, renderer, fullscreen)
}

fn text_step(
    tab: &Tab<'_>,
    bar: Option<&str>,
    renderer: Renderer,
    fullscreen: bool,
) -> Result<Step> {
    let question = tab.question;
    let title = bar.map_or_else(
        || question.prompt.clone(),
        |bar| format!("{bar}  {}", question.prompt),
    );
    let initial = match &tab.answer {
        Some(QuestionAnswer::Text(text)) => text.as_str(),
        _ => "",
    };
    let typed = choice_dialog::run_placeholder_prompt(
        renderer,
        &title,
        initial,
        question.placeholder.as_deref().unwrap_or_default(),
        fullscreen,
    )?;
    Ok(typed.map_or(Step::Skip, |text| {
        Step::Answered(QuestionAnswer::Text(text))
    }))
}

/// Turns Enter on row `highlighted` into an answer, asking for "Other" text.
fn chosen(tab: &Tab<'_>, highlighted: usize, renderer: Renderer, fullscreen: bool) -> Result<Step> {
    let question = tab.question;
    let multiple = question.kind == QuestionKind::Multiple;
    let mut picked = tab
        .rows
        .iter()
        .enumerate()
        .filter(|(_, row)| multiple && row.checked == Some(true))
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    if picked.is_empty() {
        picked.push(highlighted);
    }
    // The row past the options is "Other…".
    let other = picked.contains(&question.options.len());
    let mut selected = picked
        .iter()
        .filter_map(|&index| question.options.get(index))
        .map(|option| option.label.clone())
        .collect::<Vec<_>>();
    if other {
        let typed = choice_dialog::run_placeholder_prompt(
            renderer,
            &question.prompt,
            "",
            question.placeholder.as_deref().unwrap_or_default(),
            fullscreen,
        )?;
        match typed {
            Some(text) if selected.is_empty() => {
                return Ok(Step::Answered(QuestionAnswer::Text(text)));
            }
            Some(text) => selected.push(text),
            None if selected.is_empty() => return Ok(Step::Stay),
            None => {}
        }
    }
    Ok(Step::Answered(QuestionAnswer::Selected(selected)))
}

/// `[Database]  Name ✓`, with the open tab bracketed.
fn tab_bar(tabs: &[Tab<'_>], current: usize) -> String {
    tabs.iter()
        .enumerate()
        .map(|(index, tab)| {
            let done = if tab.answer.is_some() { " ✓" } else { "" };
            if index == current {
                format!("[{}{done}]", tab.header())
            } else {
                format!(" {}{done} ", tab.header())
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn wrap(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for word in text.split_whitespace() {
        match lines.last_mut() {
            Some(line) if line.chars().count() + word.chars().count() < NOTE_WIDTH => {
                line.push(' ');
                line.push_str(word);
            }
            _ => lines.push(word.to_owned()),
        }
    }
    lines
}
