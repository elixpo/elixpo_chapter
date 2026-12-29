import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS } from '../src/cli/help.js';

const DOCS_PATH = new URL('../../../content/docs/cli.md', import.meta.url);

// Commands that are documented as aliases in cli.md:22
const ALIAS_ALLOWLIST = new Set([
  'auth login',
  'auth status',
  'auth whoami',
  'auth logout',
  'auth revoke',
  'auth profiles',
  'auth use',
]);

function extractDocumentedCommands(docsContent) {
  const commands = new Set();
  const lines = docsContent.split('\n');

  for (const line of lines) {
    // Match code blocks with lixblogs commands
    const codeMatch = line.match(/^lixblogs\s+(\S+(?:\s+\S+)*)/);
    if (codeMatch) {
      const cmd = codeMatch[1].trim();
      // Remove flags and arguments, keep only the command part
      const parts = cmd.split(/\s+/);
      // Keep first 2-3 parts (e.g., "blog list", "org get", "collab invite")
      const commandKey = parts.slice(0, 3).join(' ');
      commands.add(commandKey);
    }

    // Also match commands in inline code like `lixblogs blog preview`
    const inlineMatches = line.matchAll(/`lixblogs\s+([^`\s]+(?:\s+[^`\s]+)*)`/g);
    for (const match of inlineMatches) {
      const cmd = match[1].trim();
      const parts = cmd.split(/\s+/);
      const commandKey = parts.slice(0, 3).join(' ');
      commands.add(commandKey);
    }
  }

  return commands;
}

function normalizeCommandKey(entry) {
  // Convert "lixblogs blog list" -> "blog list"
  // Convert "lixblogs org get" -> "org get"
  const withoutPrefix = entry.command.replace(/^lixblogs\s+/, '');
  const parts = withoutPrefix.split(/\s+/);
  // Keep first 2-3 parts to match how we extract from docs
  return parts.slice(0, 3).join(' ');
}

test('all CLI commands are documented in content/docs/cli.md', () => {
  const docsContent = readFileSync(DOCS_PATH, 'utf8');
  const documentedCommands = extractDocumentedCommands(docsContent);

  const missingCommands = [];

  for (const entry of COMMANDS) {
    const cmdKey = normalizeCommandKey(entry);

    // Skip aliases that are explicitly allowed
    if (ALIAS_ALLOWLIST.has(cmdKey)) {
      continue;
    }

    // Check if this command (or a prefix) is documented
    let found = false;
    for (const documented of documentedCommands) {
      if (documented === cmdKey || documented.startsWith(cmdKey + ' ')) {
        found = true;
        break;
      }
    }

    if (!found) {
      missingCommands.push(entry.command);
    }
  }

  if (missingCommands.length > 0) {
    assert.fail(
      `The following ${missingCommands.length} CLI commands are not documented in content/docs/cli.md:\n` +
      missingCommands.map(c => `  - ${c}`).join('\n') +
      '\n\nAdd them to the appropriate section in content/docs/cli.md or add to ALIAS_ALLOWLIST in this test if they are documented aliases.'
    );
  }
});

test('alias allowlist entries are actually documented as aliases', () => {
  const docsContent = readFileSync(DOCS_PATH, 'utf8');

  for (const alias of ALIAS_ALLOWLIST) {
    // Check that the alias is mentioned in the docs (e.g., in the "auth login, auth status, auth logout forms remain supported aliases" line)
    const aliasCommand = alias.split(' ')[1]; // e.g., "login" from "auth login"
    const aliasPattern = new RegExp(`auth\\s+${aliasCommand}`, 'i');
    assert.match(docsContent, aliasPattern, `Alias "${alias}" should be mentioned in cli.md`);
  }
});