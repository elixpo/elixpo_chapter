"""rtk.dedup — don't resend unchanged context across calls."""
from __future__ import annotations

from rtk.cache import prefix_hash
from rtk.models import Message


def _hash_content(content: str) -> str:
    return prefix_hash([Message(role="user", content=content)], n=1)


class ContextDeduper:
    """Tracks per-task hashes of seen context blocks and deduplicates exact repeats."""

    def __init__(self) -> None:
        self._seen: dict[str, tuple[str, int]] = {}
        self._turn: int = 0

    def dedup_block(self, name: str, content: str, turn: int | None = None) -> str:
        """Return content on first send or change; otherwise return a short reference."""
        current_turn = turn if turn is not None else (self._turn or 1)
        self._turn = max(self._turn, current_turn)

        digest = _hash_content(content)
        prev = self._seen.get(name)
        if prev is not None and prev[0] == digest:
            return f"[unchanged: {name}, sent in turn {prev[1]}]"

        self._seen[name] = (digest, current_turn)
        return content

    def dedup_messages(
        self,
        messages: list[Message],
        turn: int | None = None,
    ) -> list[Message]:
        """Deduplicate repeated message blocks while preserving system and latest user messages."""
        current_turn = turn if turn is not None else self._turn + 1
        self._turn = max(self._turn, current_turn)

        last_user_idx: int | None = None
        for idx, msg in enumerate(messages):
            if msg.role == "user":
                last_user_idx = idx

        out: list[Message] = []
        for idx, msg in enumerate(messages):
            if msg.content is None:
                out.append(msg)
                continue

            block_name = f"{msg.role}:{msg.tool_call_id or idx}"
            is_protected = msg.role == "system" or idx == last_user_idx

            if is_protected:
                if msg.role != "system":
                    digest = _hash_content(msg.content)
                    prev = self._seen.get(block_name)
                    if prev is None or prev[0] != digest:
                        self._seen[block_name] = (digest, current_turn)
                out.append(msg)
                continue

            deduped_content = self.dedup_block(block_name, msg.content, turn=current_turn)
            if deduped_content == msg.content:
                out.append(msg)
            else:
                out.append(msg.model_copy(update={"content": deduped_content}))

        return out
