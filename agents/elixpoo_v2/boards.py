"""The org Project boards (Bugs, Feature, Support, Dev) and the fields triage fills on them.

Every issue and pull request belongs on exactly one board, with a board label (BUGS, FEATURE,
SUPPORT, DEV), a priority label (URGENT, HIGH, MEDIUM, LOW) mirrored in the board's Priority field,
a Status, a type label (TYPE: BUG, ...) and, for issues, the org issue type (Bug, Feature, Task).
The mapping lives in `boards` in config/elixpoo_v2.yaml.

Triage only fills what is empty. A board, priority, status or type a person already set is kept.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

LEGACY_PRIORITY_PREFIX = "priority/"  # the old Elixpoo labels; read as a person's choice, never written


@dataclass(frozen=True)
class Board:
    name: str
    number: int
    label: str
    about: str


@dataclass(frozen=True)
class BoardConfig:
    owner: str
    boards: dict[str, Board]
    priorities: dict[str, dict[str, str]]  # value -> {label, option}
    types: dict[str, dict[str, str]]  # value -> {label, issue_type}
    status: dict[str, str]  # kind -> option
    label_specs: dict[str, tuple[str, str]]  # label -> (colour, description)

    @classmethod
    def load(cls, config: dict) -> BoardConfig:
        data = config.get("boards") or {}
        boards = {
            name: Board(name, int(spec["number"]), str(spec["label"]), str(spec.get("about") or ""))
            for name, spec in (data.get("projects") or {}).items()
        }
        priorities = {str(k): dict(v) for k, v in (data.get("priorities") or {}).items()}
        types = {str(k): dict(v) for k, v in (data.get("types") or {}).items()}
        specs: dict[str, tuple[str, str]] = {}
        for board in boards.values():
            specs[board.label] = ("1d76db", f"Category: {board.name}")
        for value, spec in priorities.items():
            specs[spec["label"]] = (spec.get("color", "fbca04"), f"Priority: {value.capitalize()}")
        for value, spec in types.items():
            specs[spec["label"]] = (spec.get("color", "c5def5"), f"Task type: {value.capitalize()}")
        return cls(
            owner=str(data.get("owner") or "elixpo"),
            boards=boards,
            priorities=priorities,
            types=types,
            status={str(k): str(v) for k, v in (data.get("status") or {}).items()},
            label_specs=specs,
        )

    def board_for_label(self, labels: set[str]) -> Board | None:
        folded = {name.casefold() for name in labels}
        return next((b for b in self.boards.values() if b.label.casefold() in folded), None)

    def board_by_number(self, number: int) -> Board | None:
        return next((b for b in self.boards.values() if b.number == number), None)

    def board_named(self, name: str) -> Board | None:
        return next((b for b in self.boards.values() if b.name.casefold() == (name or "").casefold()), None)

    def priority_of(self, labels: set[str]) -> str | None:
        """The priority a label already says, including the old priority/* labels."""
        folded = {name.casefold() for name in labels}
        for value, spec in self.priorities.items():
            if spec["label"].casefold() in folded or f"{LEGACY_PRIORITY_PREFIX}{value}" in folded:
                return value
        if f"{LEGACY_PRIORITY_PREFIX}critical" in folded and "urgent" in self.priorities:
            return "urgent"
        return None

    def priority_for_option(self, option: str | None) -> str | None:
        return next(
            (
                value
                for value, spec in self.priorities.items()
                if spec["option"].casefold() == (option or "").casefold()
            ),
            None,
        )

    def type_of(self, labels: set[str]) -> str | None:
        folded = {name.casefold() for name in labels}
        return next((value for value, spec in self.types.items() if spec["label"].casefold() in folded), None)


@dataclass
class Placement:
    """Where an item sits now: its issue type and every board item (with Status and Priority)."""

    issue_type: str | None = None
    items: dict[int, dict[str, Any]] = field(default_factory=dict)  # board number -> {id, status, priority}


_ITEM_FIELDS = """
  projectItems(first: 20) { nodes {
    id
    project { number owner { ... on Organization { login } ... on User { login } } }
    status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
    priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
  } }
"""


class Boards:
    """Reads and writes board membership and fields with the Project token."""

    def __init__(self, api, config: BoardConfig):
        self.api = api
        self.config = config
        self._projects: dict[int, dict[str, Any]] = {}

    async def placement(self, node_id: str) -> Placement:
        query = (
            "query($id:ID!){ node(id:$id){ "
            f"... on Issue {{ issueType {{ name }} {_ITEM_FIELDS} }} "
            f"... on PullRequest {{ {_ITEM_FIELDS} }} "
            "} }"
        )
        data = await self.api.graphql(query, {"id": node_id})
        node = data.get("node") or {}
        found = Placement(issue_type=((node.get("issueType") or {}).get("name")))
        for item in (node.get("projectItems") or {}).get("nodes") or []:
            project = item.get("project") or {}
            owner = str(((project.get("owner") or {}).get("login")) or "")
            number = int(project.get("number") or 0)
            if owner.casefold() != self.config.owner.casefold() or not self.config.board_by_number(number):
                continue
            found.items[number] = {
                "id": item["id"],
                "status": (item.get("status") or {}).get("name"),
                "priority": (item.get("priority") or {}).get("name"),
            }
        return found

    async def _project(self, number: int) -> dict[str, Any]:
        if number not in self._projects:
            data = await self.api.graphql(
                """
                query($owner:String!,$number:Int!){ organization(login:$owner){ projectV2(number:$number){
                  id fields(first:50){ nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
                } } }
                """,
                {"owner": self.config.owner, "number": number},
            )
            project = ((data.get("organization") or {}).get("projectV2")) or {}
            if not project.get("id"):
                raise RuntimeError(f"Project {self.config.owner}/{number} was not found")
            self._projects[number] = project
        return self._projects[number]

    async def add(self, board: Board, content_id: str) -> str:
        """Put the item on the board (GitHub returns the existing item if it is already there)."""
        project = await self._project(board.number)
        data = await self.api.graphql(
            "mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}",
            {"p": project["id"], "c": content_id},
        )
        item = ((data.get("addProjectV2ItemById") or {}).get("item")) or {}
        if not item.get("id"):
            raise RuntimeError(f"GitHub did not add the item to {board.name}")
        return str(item["id"])

    async def remove(self, board: Board, item_id: str) -> None:
        project = await self._project(board.number)
        await self.api.graphql(
            "mutation($p:ID!,$i:ID!){deleteProjectV2Item(input:{projectId:$p,itemId:$i}){deletedItemId}}",
            {"p": project["id"], "i": item_id},
        )

    async def set_option(self, board: Board, item_id: str, field_name: str, option_name: str) -> bool:
        """Set a single-select field by option name; False when the board has no such field or option."""
        project = await self._project(board.number)
        fields = [f for f in (project.get("fields") or {}).get("nodes") or [] if f and f.get("id")]
        target = next((f for f in fields if str(f.get("name")).casefold() == field_name.casefold()), None)
        if not target:
            return False
        option = next(
            (o for o in target.get("options") or [] if str(o.get("name")).casefold() == option_name.casefold()),
            None,
        )
        if not option:
            return False
        await self.api.graphql(
            """
            mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){
              updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{singleSelectOptionId:$o}}){
                projectV2Item{id} } }
            """,
            {"p": project["id"], "i": item_id, "f": target["id"], "o": option["id"]},
        )
        return True
