// What counts as a message worth sending. Pure, so the tests load it without
// VS Code; the webview applies the same rule (media/composer.js) and the
// extension checks again, as the webview's word is not trusted.

/** The message's text without surrounding whitespace; "" for anything that is not text. */
export function messageText(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/** A message may be sent when it has text, or attachments to go with none. */
export function canSend(raw: unknown, attachments: number): boolean {
  return messageText(raw) !== "" || attachments > 0;
}
