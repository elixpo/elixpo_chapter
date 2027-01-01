//! Offline core skills compiled into the Crumb binary.

use std::path::{Path, PathBuf};

use crumb_agent::{AgentConfig, SkillConfig};

pub(crate) const PREFIX: &str = "builtin:";
pub(crate) const DEFAULT_IDS: &[&str] = &[
    "codebase-map",
    "failure-autopsy",
    "test-repair",
    "safe-refactor",
    "security-review",
    "plan-execute",
    "web-research",
    "github-workflow",
    "karpathy-guidelines",
    "skill-authoring",
    "crumb-commands",
    "crumb-support",
    "crumb-awareness",
    "polli",
];

pub(crate) struct BundledSkill {
    pub id: &'static str,
    pub description: &'static str,
    pub instructions: &'static str,
}

macro_rules! skill {
    ($id:literal, $description:literal) => {
        BundledSkill {
            id: $id,
            description: $description,
            instructions: include_str!(concat!("../../../skills/core/", $id, "/SKILL.md")),
        }
    };
}

macro_rules! community_skill {
    ($id:literal, $description:literal) => {
        BundledSkill {
            id: $id,
            description: $description,
            instructions: include_str!(concat!("../../../skills/community/", $id, "/SKILL.md")),
        }
    };
}

pub(crate) static ALL: &[BundledSkill] = &[
    skill!(
        "codebase-map",
        "map an unfamiliar repository before changing it"
    ),
    skill!(
        "failure-autopsy",
        "diagnose failures from evidence before editing"
    ),
    skill!(
        "test-repair",
        "repair failing tests with minimal verified changes"
    ),
    skill!(
        "safe-refactor",
        "preserve behavior while improving structure"
    ),
    skill!(
        "security-review",
        "review trust boundaries, secrets, and unsafe flows"
    ),
    skill!(
        "performance-profile",
        "measure bottlenecks before optimizing"
    ),
    skill!(
        "docs-maintainer",
        "keep user-facing documentation accurate and concise"
    ),
    skill!(
        "release-readiness",
        "audit a local build for release blockers"
    ),
    skill!(
        "plan-execute",
        "split broad work into bounded verified packages"
    ),
    skill!(
        "web-research",
        "automatically research current or uncertain facts with source verification"
    ),
    skill!(
        "github-workflow",
        "inspect GitHub issues, pull requests, authentication, branches, and checks"
    ),
    community_skill!(
        "karpathy-guidelines",
        "apply Karpathy-inspired simplicity, surgical changes, explicit assumptions, and verification"
    ),
    skill!(
        "research-loop",
        "make one small reviewable change per experiment inside a research loop"
    ),
    skill!(
        "skill-authoring",
        "create or update focused reusable Crumb Agent Skills"
    ),
    skill!(
        "crumb-commands",
        "explain Crumb commands, shortcuts, model packs, sessions, memory, and permissions"
    ),
    skill!(
        "crumb-support",
        "explain what Crumb is and how to report bugs, request features, or get help"
    ),
    skill!(
        "crumb-awareness",
        "read Crumb's model, settings, token budget, sessions, skills, and plugins"
    ),
    community_skill!(
        "polli",
        "generate images, audio, video, and text with the Pollinations polli CLI"
    ),
    // Imported from open-source skill collections; see
    // skills/community/THIRD_PARTY.md. Off by default: turn on with
    // `crumb skill enable <id>` and use with `@skill:<id>`.
    community_skill!(
        "verification-before-completion",
        "run the checks and read their output before claiming work is done"
    ),
    community_skill!(
        "test-driven-development",
        "write a failing test first, then the minimal code that passes it"
    ),
    community_skill!(
        "receiving-code-review",
        "weigh review feedback against the codebase before implementing it"
    ),
    community_skill!(
        "git-worktrees",
        "set up an isolated git worktree for a branch with the user's consent"
    ),
    community_skill!(
        "finish-branch",
        "verify a finished branch and let the user choose merge, pull request, or keep"
    ),
    community_skill!(
        "gh-fix-ci",
        "read failing GitHub Actions checks with gh and fix them after approval"
    ),
    community_skill!(
        "gh-address-comments",
        "work through pull request review comments the user selects"
    ),
    community_skill!(
        "security-threat-model",
        "write a repository-grounded threat model when explicitly asked"
    ),
    community_skill!(
        "jupyter-notebook",
        "create and edit clean, reproducible Jupyter notebooks"
    ),
    community_skill!(
        "mcp-builder",
        "build MCP servers in TypeScript or Python with well-designed tools"
    ),
    community_skill!(
        "webapp-testing",
        "drive a local web app with Playwright to verify and debug it"
    ),
    community_skill!(
        "accessibility-engineering",
        "audit and fix WCAG 2.2 AA accessibility issues in existing interfaces"
    ),
    community_skill!(
        "api-and-interface-design",
        "design stable APIs, module boundaries, and public interfaces"
    ),
    community_skill!(
        "deprecation-and-migration",
        "deprecate old code and migrate users or schemas without downtime"
    ),
    community_skill!(
        "observability-and-instrumentation",
        "add logging, metrics, tracing, and alerts without leaking secrets"
    ),
    community_skill!("adr-writing", "record architecture decisions as ADRs"),
    community_skill!(
        "gha-security-review",
        "audit GitHub Actions workflows for exploitable vulnerabilities"
    ),
    community_skill!(
        "pr-writer",
        "write reviewer-facing pull request titles and descriptions"
    ),
    community_skill!(
        "github-actions-hardening",
        "write and harden GitHub Actions workflows: pinning, permissions, injection"
    ),
    community_skill!(
        "multi-stage-dockerfile",
        "write small, secure multi-stage Dockerfiles"
    ),
    community_skill!(
        "domain-modeling",
        "sharpen domain terminology with a glossary and ADRs"
    ),
    community_skill!(
        "incident-postmortem",
        "draft a blameless postmortem from logs, timelines, and fixes"
    ),
    community_skill!(
        "i18n-extraction",
        "extract hard-coded UI messages into the project's translation stack"
    ),
    community_skill!(
        "github-actions-authoring",
        "write GitHub Actions workflows: matrix, caching, concurrency, pinned SHAs"
    ),
];

pub(crate) fn get(id: &str) -> Option<&'static BundledSkill> {
    ALL.iter().find(|skill| skill.id == id)
}

pub(crate) fn path(id: &str) -> PathBuf {
    PathBuf::from(format!("{PREFIX}{id}"))
}

pub(crate) fn id_from_path(path: &Path) -> Option<&str> {
    path.to_str()?.strip_prefix(PREFIX)
}

pub(crate) fn instructions(path: &Path) -> Option<&'static str> {
    get(id_from_path(path)?).map(|skill| skill.instructions)
}

pub(crate) fn apply_defaults(config: &mut AgentConfig) {
    for id in DEFAULT_IDS {
        if config.skills.iter().any(|skill| skill.id == *id) {
            continue;
        }
        config.skills.push(SkillConfig {
            id: (*id).to_owned(),
            path: path(id),
            enabled: true,
        });
    }
}

#[cfg(test)]
mod tests {
    use crumb_agent::{AgentConfig, SkillConfig};

    use super::{ALL, DEFAULT_IDS, apply_defaults, get, id_from_path, path};

    #[test]
    fn bundled_paths_round_trip_to_nonempty_instructions() {
        for skill in ALL {
            assert_eq!(id_from_path(&path(skill.id)), Some(skill.id));
            assert!(get(skill.id).is_some_and(|found| !found.instructions.is_empty()));
        }
    }

    #[test]
    fn imported_skills_are_opt_in_and_carry_a_licence() {
        let imported = ALL
            .iter()
            .filter(|skill| skill.instructions.contains("> Imported into Crumb from "))
            .collect::<Vec<_>>();
        assert!(!imported.is_empty());
        for skill in imported {
            assert!(!DEFAULT_IDS.contains(&skill.id), "{}", skill.id);
            assert!(
                skill
                    .instructions
                    .starts_with(&format!("---\nname: {}\n", skill.id)),
                "{}",
                skill.id
            );
            assert!(skill.instructions.contains("\nlicense: "), "{}", skill.id);
        }
    }

    #[test]
    fn defaults_are_added_once_and_preserve_explicit_unloads() {
        let mut config = AgentConfig {
            skills: vec![SkillConfig {
                id: "failure-autopsy".to_owned(),
                path: path("failure-autopsy"),
                enabled: false,
            }],
            ..AgentConfig::default()
        };

        apply_defaults(&mut config);
        apply_defaults(&mut config);

        assert_eq!(config.skills.len(), DEFAULT_IDS.len());
        assert!(
            !config
                .skills
                .iter()
                .find(|skill| skill.id == "failure-autopsy")
                .expect("default skill")
                .enabled
        );
        assert!(config.skills.iter().any(|skill| skill.id == "codebase-map"));
        assert!(config.skills.iter().any(|skill| skill.id == "plan-execute"));
    }
}
