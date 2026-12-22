#!/usr/bin/env python3
"""Build the Elixpo Discord server for GSoC 2027 through the bot API (Python standard library only).

    python3 setup_discord.py              # dry run (default): reads the server, prints every change
    DRY_RUN=0 python3 setup_discord.py    # applies it

Safe to re-run. Existing channels are matched by name with emoji and punctuation ignored, so
"rules" and "📜・rules" are the same channel, and are renamed or moved instead of duplicated.
Template channels not in the plan are deleted only if they are empty, and only with DRY_RUN=0.
Token: $DISCORD_BOT_TOKEN or ~/.config/elixpo-discord/bot-token. It is never printed.
"""
import base64, json, os, re, sys, time, urllib.error, urllib.request
from pathlib import Path

sys.stdout.reconfigure(line_buffering=True)  # print every line as it happens, even when piped into tee

INVITE = "j22vEqEy4b"
DRY = os.environ.get("DRY_RUN", "1") != "0"
# FINAL=1: keep exactly one copy of every planned channel (the one with the most messages from people,
# else the oldest), delete the other copies even if they hold posts, and delete everything not in the plan.
FINAL = os.environ.get("FINAL") == "1"
API = "https://discord.com/api/v10"
# Brand images come from a local clone of elixpo/gsoc (public/). Set GSOC_PUBLIC to point elsewhere.
GSOC_PUBLIC = Path(os.environ.get("GSOC_PUBLIC", str(Path.home() / "gsoc/elixpo/public")))
ICON = GSOC_PUBLIC / "icon-512.png"
SITE = "https://gsoc.elixpo.com"
GREEN = 0x0B623C
TOKEN = ""

# ── HTTP ────────────────────────────────────────────────────────────────────
def call(method, path, body=None, auth=True, fatal=True):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method)
    req.add_header("User-Agent", "ElixpoSetup (https://gsoc.elixpo.com, 2.0)")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if auth:
        req.add_header("Authorization", "Bot " + TOKEN)
        req.add_header("X-Audit-Log-Reason", "Elixpo server setup")
    for _ in range(6):
        try:
            with urllib.request.urlopen(req) as r:
                raw = r.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            text = e.read()
            if e.code == 429:
                wait = float(json.loads(text).get("retry_after", 2)) + 0.5
                print(f"  … Discord rate limit: waiting {wait:.1f}s")
                time.sleep(wait)
                continue
            msg = f"{method} {path} failed: HTTP {e.code} {text[:400]!r}"
            if fatal:
                sys.exit(msg)
            print("  ! " + msg)
            return None
    sys.exit(f"{method} {path}: rate-limited too many times")

def write(method, path, body=None, what="", fatal=True):
    print(("would " if DRY else "") + f"{method} {what or path}")
    return None if DRY else call(method, path, body, fatal=fatal)

def key(name):  # "📜・rules" -> "rules", "Pair session" -> "pairsession"
    return re.sub(r"[^a-z0-9-]", "", name.lower()).strip("-")  # "👋-|-welcome" (spaces Discord dashed) -> "welcome"

# ── Permissions ─────────────────────────────────────────────────────────────
P = {n: 1 << b for n, b in dict(KICK=1, BAN=2, ADMIN=3, MANAGE_CHANNELS=4, MANAGE_GUILD=5, REACT=6, AUDIT=7,
     STREAM=9, VIEW=10, SEND=11, MANAGE_MESSAGES=13, EMBED=14, ATTACH=15, HISTORY=16, MENTION_EVERYONE=17,
     EXT_EMOJI=18, CONNECT=20, SPEAK=21, MUTE=22, MOVE=24, VAD=25, NICK=26, MANAGE_ROLES=28, MANAGE_THREADS=34,
     PUBLIC_THREADS=35, THREAD_SEND=38, MODERATE=40).items()}
def perms(*names): return str(sum(P[n] for n in names))
EVERYONE = perms("VIEW", "SEND", "HISTORY", "REACT", "EMBED", "ATTACH", "EXT_EMOJI", "PUBLIC_THREADS",
                 "THREAD_SEND", "CONNECT", "SPEAK", "VAD", "STREAM", "NICK")
MOD = ("MANAGE_MESSAGES", "MANAGE_THREADS", "MODERATE", "KICK", "AUDIT", "MUTE", "MOVE")
# name, colour, shown separately, mentionable, permissions
FEED = ("VIEW", "SEND", "EMBED", "ATTACH", "HISTORY", "REACT", "EXT_EMOJI")
# name, colour, shown separately, mentionable by everyone, permissions; listed top to bottom
ROLES = [
    ("Org Admin", 0x0B623C, True, False, perms("ADMIN")),
    ("Maintainer", 0x1ABC9C, True, True, perms(*MOD, "BAN")),    # Elixpo maintainers (moderators)
    ("GSoC Mentor", 0xE76043, True, True, perms(*MOD)),          # GSoC 2027 mentors only
    ("Community Manager", 0x4F7BD9, True, True, perms(*MOD, "MENTION_EVERYONE")),
    ("Infra Bot", 0x95A5A6, True, False, perms(*FEED)),          # give this to watcher bots
    ("Contributor", 0x2E9D6A, True, False, "0"),
    ("GSoC Applicant", 0xD9A21B, True, False, "0"),
    ("Member", 0x99AAB5, False, False, "0"),
    # project interest (onboarding); staff can ping them
    ("Crumb", 0xB7410E, False, False, "0"),
    ("LixBlogs", 0x6B5BD2, False, False, "0"),
    ("LixSketch", 0xE91E8C, False, False, "0"),
    ("Falera", 0x2D9CDB, False, False, "0"),
    ("Elixpo Projects", 0x7F8C8D, False, False, "0"),
    # opt-in pings (onboarding)
    ("GSoC Updates", 0xF1C40F, False, False, "0"),
    ("Events", 0x9B59B6, False, False, "0"),
    ("Minecraft", 0x5B8731, False, True, "0"),   # onboarding "Do you play Minecraft?"; pinged for server news
]
STAFF = ("Org Admin", "Maintainer", "GSoC Mentor", "Community Manager")
LUMI_COLOUR = 0x3DDC97   # Lumi's own role (the bot's managed role)
# Who can see private channels, by mode. Elixpo and Admin have Administrator and see everything anyway;
# they are listed so the rule is explicit. Everyone else sees only the public channels.
ACCESS = {
    "staff": ("Elixpo", "Org Admin", "Maintainer", "GSoC Mentor", "Community Manager"),   # MODS and STAFF
    "staff-feed": ("Elixpo", "Org Admin", "Maintainer", "GSoC Mentor", "Community Manager"),
    "mentors": ("Elixpo", "Org Admin", "GSoC Mentor"),                  # mentors channel
    "admin": ("Elixpo", "Org Admin"),                              # INFRA, lumi-lab, Admin Lounge
}
PRIVATE = tuple(ACCESS)

# ── Server layout ───────────────────────────────────────────────────────────
# Channel modes: None (open), "readonly", "announce" (read-only, Community Manager may post), "staff" (private)
REPO = {"crumb": "crumb.elixpo", "lixblogs": "blogs.elixpo", "lixsketch": "sketch.elixpo", "falera": "falera"}
def warmups(repo): return f"https://github.com/elixpo/{repo}/issues?q=is%3Aissue+is%3Aopen+label%3Awarm-up+no%3Aassignee"
OTHER_PROJECTS = ["Accounts", "Elixpoo", "Chapter", "Mails", "Members", "Packages", "Plumlang", "MonoDiffuse",
                  "OctaBit", "OreoLook", "Flappy6502", "Status", "Open Source", "Lixrl", "OreoPI", "WozFormer",
                  "Cypher", "Admin", "Other"]  # elixpo/content/directory.json, active, no payments; max 20 tags
LAYOUT = [
    ("━━ 📌 START HERE ━━", ["starthere", "important"], [
        dict(name="👋┃welcome", alias=["welcome"], mode="readonly",
             topic="Welcome to Elixpo, a group building open-source tools in public. New here? Read 📜┃rules, then say hi in 🙋┃introductions."),
        dict(name="📜┃rules", alias=["rules"], mode="readonly", topic="Server rules and the Code of Conduct. Read before posting."),
        dict(name="📢┃announcements", alias=["news-and-polls", "announcements"], mode="announce",
             topic="News from the Elixpo team: releases, GSoC 2027 updates, events."),
        dict(name="🔀┃pr-updates", alias=["pr-updates"], mode="feed",
             topic="What changed across Elixpo: a regular summary of the changelogs of every project (merged PRs, fixes, releases), posted automatically. Discuss a change in its project channel or in #dev-talk."),
        dict(name="🔗┃important-links", alias=["important-links", "links"], mode="readonly",
             topic="Every link you need: site, GitHub, Discussions, ideas, guides and policies."),
        dict(name="🙋┃introductions", alias=["introductions"], slow=60,
             topic="Introduce yourself with the pinned template: who you are, what you build, what interests you."),
    ]),
    ("━━ 💬 COMMUNITY ━━", ["community"], [
        dict(name="💬┃general", alias=["general"], slow=3, topic="Chat about Elixpo and open source. Keep it kind."),
        dict(name="🤙┃chit-chat", alias=["chit-chat"], type=2),
        dict(name="🛠️┃dev-talk", alias=["dev-talk", "dev-general"], topic="Development talk for every Elixpo project: Crumb, LixBlogs, LixSketch, Falera, elixpo.com, accounts, mails, packages, lixrl, me.elixpo, Elixpoo, hardware and research. Name the repo in your message."),
        dict(name="❓┃help", alias=["help", "questions"], slow=5,
             topic="Ask for help: one post per problem. Title it with the problem, say what you tried, paste the exact error and your OS, and tag the project. Mark the answer when solved.",
             tags=["Crumb", "LixBlogs", "LixSketch", "Falera", "Setup", "Git", "GSoC", "Other", "Solved"]),
        dict(name="💡┃suggestions", alias=["suggestions", "suggestion"],
             topic="Suggest an improvement to an Elixpo project or this server. One idea per post: the problem, your idea, and who it helps. Accepted ideas become GitHub issues.",
             tags=["Crumb", "LixBlogs", "LixSketch", "Falera", "Server", "GSoC site", "Other", "Accepted"]),
        dict(name="🎯┃find-an-issue", alias=["find-an-issue"], slow=10,
             topic="Looking for something to work on? Say what you know and what you'd like to learn, and someone will point you to an open, unassigned issue."),
        dict(name="🔍┃review-requests", alias=["review-requests"], slow=30,
             topic="PR ready? Post the link, one line on what it does, and the issue it closes. Mentors review in order."),
        dict(name="🚀┃showcase", alias=["showcase"],
             topic="Show what you built with or for Elixpo: a demo, your first merged PR, a blog post, a design or hardware. Add a screenshot or link and one line on what it does.",
             tags=["Demo", "Pull request", "Blog post", "Hardware", "Design", "Other"]),
        dict(name="📅┃events", alias=["events"], mode="announce", topic="Office hours, talks and community calls. Times are given in UTC."),
        dict(name="🎉┃off-topic", alias=["off-topic"], slow=3, topic="Anything that isn't about Elixpo. Keep it safe-for-work and kind."),
        dict(name="🌱┃gsoc-2027", alias=["gsoc-2027"], slow=10,
             topic=f"Questions about Elixpo's Google Summer of Code 2027 application, ideas and process. Ideas: {SITE}/ideas/"),
        dict(name="😂┃memes", alias=["memes"], slow=5, topic="Programming and tech memes. Safe for work, nothing aimed at real people."),
        dict(name="⛏️┃minecraft", alias=["minecraft"], topic="Minecraft: builds, servers, redstone and mods. Keep it kind."),
    ]),
    ("━━ 🌱 GSOC 2027 ━━", ["gsoc2027"], [
        dict(name="💡┃gsoc-ideas", alias=["gsoc-ideas"], slow=10,
             topic=f"Questions about a specific GSoC 2027 idea: scope, design, the code it touches. Name the idea in your first line. Ideas: {SITE}/ideas/"),
        dict(name="🧩┃warm-up-help", alias=["warm-up-help"], slow=10,
             topic="Stuck on a warm-up issue? Link the issue, say what you tried and paste the error."),
        dict(name="📝┃proposal-tips", alias=["proposal-tips"], slow=10,
             topic=f"How to write a strong proposal. Don't post your full proposal here. Guide: {SITE}/proposal/"),
        dict(name="🧑‍🏫┃mentors", alias=["mentors"], mode="mentors", topic="Mentors: reviews, assigned issues and contributor follow-ups."),
    ]),
    ("━━ 🧰 CORE PROJECTS ━━", ["coreprojects", "projects", "code"], [
        dict(name="🦀┃crumb", alias=["crumb"], topic="Crumb, Elixpo's Rust agent harness. Repo: https://github.com/elixpo/crumb.elixpo"),
        dict(name="✍️┃lixblogs", alias=["lixblogs"], topic="LixBlogs, Elixpo's blogging platform. Repo: https://github.com/elixpo/blogs.elixpo"),
        dict(name="🎨┃lixsketch", alias=["lixsketch"], topic="LixSketch, Elixpo's sketching canvas. Repo: https://github.com/elixpo/sketch.elixpo"),
        dict(name="🐼┃falera", alias=["falera"], topic="Falera and FaleraOS, Elixpo's open hardware badge. Repo: https://github.com/elixpo/falera"),
    ]),
    ("━━ 📡 INFRA ━━", ["infra"], [   # Admins only
        dict(name="📡┃status", alias=["status"], mode="admin",
             topic="Live status of Elixpo services from the infra watcher (status.elixpo): outages, recoveries and maintenance windows."),
        dict(name="🚀┃deployments", alias=["deployments"], mode="admin",
             topic="Deployments and releases of Elixpo services, posted automatically."),
        dict(name="🚨┃infra-alerts", alias=["infra-alerts"], mode="admin",
             topic="Detailed alerts from the infra watchers, including error counts and internal details."),
        dict(name="🛠┃infra-ops", alias=["infra-ops"], mode="admin",
             topic="Admin discussion of incidents and infrastructure work."),
    ]),
    ("━━ 🛡 MODS ━━", ["mods"], [
        dict(name="🛡┃mod-chat", alias=["mod-chat"], mode="staff", topic="Moderators: discuss reports and decisions here."),
        dict(name="🚨┃mod-alerts", alias=["automod-alerts", "mod-alerts"], mode="staff", topic="AutoMod alerts and Discord's community and safety updates."),
        dict(name="💼┃staff-chat", alias=["staff-chat"], mode="staff", topic="Admins, mentors and the coordinator only."),
        dict(name="📒┃mod-log", alias=["mod-log"], mode="staff", topic="A record of moderation actions: who, what, why. One line each."),
        dict(name="🚪┃join-leaves", alias=["join-leaves"], mode="staff", topic="Discord's join messages."),
        dict(name="🗓┃events-planning", alias=["events-planning"], mode="staff", topic="Plan office hours, talks and community calls before they go in events."),
    ]),
    ("━━ 🤖 BOTS ━━", ["bots"], [
        dict(name="🤖┃bot-commands", alias=["bot-commands"], topic="Use bot commands here so other channels stay readable."),
        dict(name="🧪┃lumi-lab", alias=["lumi-lab"], mode="admin", topic="Testing Lumi, Elixpo's bot, before changes go live."),
    ]),
    ("━━ 🔊 VOICE ━━", ["voice"], [
        dict(name="🎧┃Lounge", alias=["lounge"], type=2),
        dict(name="🎙┃Office Hours", alias=["officehours", "pairsession"], type=2),
        dict(name="👥┃Pair Programming", alias=["pairprogramming"], type=2),
        dict(name="🎤┃Community Stage", alias=["communitystage"], type=13),
        dict(name="🎮┃Gaming", alias=["gaming"], type=2),
    ]),
]
# Template leftovers to remove if empty
REMOVE = ["show-your-art", "code-help", "creation"]
# Channels kept outside any category on purpose; FINAL=1 never deletes them.
KEEP_LOOSE = ["Admin Lounge", "server-hub"]

# ── Name style ──────────────────────────────────────────────────────────────
# Names above are written "━━ 📌 START HERE ━━" and "👋┃welcome"; the style below decides how they
# look on the server. Matching is by the plain words, so switching style just renames. DISCORD_STYLE=<name>
STYLES = {
    # default, exactly like the pollinations.ai server: categories "—— DEV CORE", channels "☀️│gsoc-admin"
    # Text channels can't hold spaces (Discord turns them into "-"), so the gaps are braille blanks (U+2800),
    # which look like spaces. Voice channels get real spaces.
    "pollinations-exact": ("—— {n}", "{e}│{n}"),   # exactly "☀️│gsoc-admin": emoji, U+2502, name
    # default, like the pollinations.ai server: "—— DEV CORE" and "🤖 │ dev-models" (narrow spaces, box bar)
    # default: "—— 📌 START HERE" and "👋｜welcome". Text-channel names can't hold spaces (Discord turns
    # any space into "-"), so the full-width bar ｜ gives the gap on its own.
    "pollinations": ("—— {e} {n}", "{e}｜{n}"),
    "spaced": ("—— {e} {n}", "{e}⠀|⠀{n}"),   # braille blank U+2800 looks like a space and isn't one
    "frame":  ("╭─ {e} {n} ─╮", "{e}︱{n}"),
    "dots":   ("・{e} {n}・", "{e}・{n}"),
    "arrow":  ("{e} ▸ {n}", "╰{e}・{n}"),
    "line":   ("── {e} {n} ──", "{e}┃{n}"),
}
CAT_FMT, CH_FMT = STYLES[os.environ.get("DISCORD_STYLE", "pollinations-exact")]
# Emoji that render as plain text symbols unless followed by U+FE0F (as in "☀️│gsoc-admin")
TEXT_DEFAULT = set("🛡🎙🕹🖼🗂🗓🛠🔈✍✉⚙☀")
def _split(name, sep):
    e, _, n = name.partition(sep); e = e.strip()
    if e and e[0] in TEXT_DEFAULT and not e.endswith("\ufe0f"):
        e += "\ufe0f"
    return e, n.strip()
for _i, (_cat, _al, _items) in enumerate(LAYOUT):
    _e, _n = _split(_cat.strip("━ "), " ")
    LAYOUT[_i] = (CAT_FMT.format(e=_e, n=_n), _al, _items)
    for _it in _items:
        _e, _n = _split(_it["name"], "┃")
        _it["name"] = CH_FMT.format(e=_e, n=_n)

SERVER_DESCRIPTION = ("Open-source tools built in public: Rust, web apps and hardware. "
                      "Learn, contribute, ship with us. Applying to GSoC 2027.")

SCAM = ["*free nitro*", "*nitro giveaway*", "*steamcommunity*", "*airdrop*", "*crypto giveaway*",
        "*claim your reward*", "*dm me for*", "*onlyfans*", "*@everyone http*"]

# ── Pinned posts (content first line is the marker used to avoid re-posting) ─
LINKS = {}  # channel key -> id, filled in main(); "{#key}" in post text becomes a clickable channel link
def linkify(s): return re.sub(r"\{#([a-z0-9-]+)\}", lambda m: f"<#{LINKS[m.group(1)]}>" if m.group(1) in LINKS else "#" + m.group(1), s)
def embed(title, desc, image=None):
    desc = linkify(desc)
    e = {"title": title, "description": desc, "color": GREEN, "thumbnail": {"url": f"{SITE}/icon-512.png"},
         "footer": {"text": "Elixpo · gsoc.elixpo.com"}}
    if image:
        e["image"] = {"url": image}
    return e

IDEAS = {
    "crumb": [("Crumb Sandbox: one policy for everything an agent runs", "crumb-sandbox", "Ayushman / Vivek"),
              ("Crumb connector contract and offline conformance kit", "crumb-connector-contract", "Vivek / Ayushman")],
    "lixblogs": [("LixBlogs Access Policy: one read rule for every route", "lixblogs-read-access-policy", "Vivek / Divyanshu"),
                 ("LixBlogs Markdown converter (90 h)", "lixblogs-markdown-converter", "Divyanshu / Souvik")],
    "lixsketch": [("LixSketch collaborative agent editing", "lixsketch-agent-editing", "Ayushman / Divyanshu"),
                  ("Accessible LixSketch canvas", "accessible-lixsketch-canvas", "Divyanshu / Vivek")],
    "falera": [("Falera Simulator: FaleraOS and its CLI without a badge", "oreo-badge-simulator", "Ayushman / Vivek"),
               ("FaleraOS update trust: signed OTA and App Store", "falera-update-trust", "Ayushman / Divyanshu")],
}

def posts():
    out = [
        ("rules", "📜 **Server rules**", embed("Elixpo server rules", "\n".join([
            "**1. Follow the Code of Conduct.** " + f"{SITE}/code-of-conduct/",
            "**2. Be kind and specific.** Say what you tried, link the issue, paste the error.",
            "**3. Decisions live on GitHub.** Design discussions and decisions happen in GitHub issues and Discussions, so everyone can find them. Discord is for quick help.",
            "**4. Ask in the open.** Don't DM mentors for reviews or GSoC questions; ask in the right channel so others learn too.",
            "**5. Use AI responsibly.** Read the AI policy before using AI tools on a contribution: " + f"{SITE}/ai-policy/",
            "**6. No spam or self-promotion.** No unsolicited DMs, paid-work offers or link drops.",
            "**7. One account per person**, and keep it safe-for-work.",
            "",
            "Mentors aim to reply within 48 hours on weekdays. Report a problem to a @GSoC Mentor or email gsoc@elixpo.com.",
        ]))),
        ("welcome", "👋 **Welcome to Elixpo**", embed("Welcome to Elixpo", "\n".join([
            "Elixpo builds open-source tools in public: **Crumb** (Rust agent harness), **LixBlogs**, **LixSketch** and **Falera** (open hardware badge).",
            "",
            "Elixpo is **applying to be a mentoring organisation for Google Summer of Code 2027**.",
            "",
            "**Start here**",
            "1. Read {#rules}",
            "2. Say hi in {#introductions}",
            f"3. Read the ideas: {SITE}/ideas/",
            "4. Pick an open warm-up issue and ask in {#warm-up-help} if you get stuck",
            "",
            "GitHub: https://github.com/elixpo · Site: " + SITE,
        ]), image=f"{SITE}/og-image.png")),
        ("announcements", "📢 **The Elixpo Discord is open**", embed("The Elixpo Discord is open", "\n".join([
            "Welcome! This is the quick-help home for Elixpo contributors and GSoC 2027 applicants.",
            "",
            f"• **Ideas:** {SITE}/ideas/ (8 ideas, each with two named mentors)",
            f"• **Contributor guide:** {SITE}/contributor-guide/",
            "• **GitHub Discussions** (for design questions and warm-up results): https://github.com/orgs/elixpo/discussions",
            "",
            "Key dates (Google's timeline): organisation applications 18 Jan – 2 Feb 2027; accepted organisations announced 18 Feb; contributor applications 15–30 Mar.",
        ]))),
        ("introductions", "🙋 **Introduce yourself**", embed("Introduce yourself", "Copy this and fill it in:\n```\nName and GitHub handle:\nTime zone:\nWhat you work with:\nSomething you've built (link):\nWhich project or idea interests you:\n```")),
        ("gsoc-2027", "🌱 **GSoC 2027 at Elixpo: start here**", embed("GSoC 2027 at Elixpo", "\n".join([
            "Elixpo is applying to be a mentoring organisation for Google Summer of Code 2027. In 2027 we plan to mentor one contributor, with two mentors on every idea.",
            "",
            f"• Ideas: {SITE}/ideas/",
            f"• How to get started: {SITE}/contributor-guide/",
            f"• Warm-up tasks: {SITE}/warm-up/",
            f"• Writing a proposal: {SITE}/proposal/",
            f"• How we select: {SITE}/selection/",
            f"• AI policy: {SITE}/ai-policy/",
            f"• Timeline: {SITE}/timeline/",
            "",
            "Introduce yourself in the GSoC Introductions thread on GitHub Discussions too: that's where mentors look first.",
        ]))),
        ("warm-up-help", "🧩 **How to get help with a warm-up**", embed("Getting help with a warm-up", "\n".join([
            "1. Comment on the GitHub issue first so nobody else takes it.",
            "2. Ask here with: the issue link, what you tried, and the exact error.",
            "3. Open a pull request early; draft PRs are welcome.",
            "",
            "Open warm-ups: " + " · ".join(f"[{n}]({warmups(r)})" for n, r in
                                          [("Crumb", "crumb.elixpo"), ("LixBlogs", "blogs.elixpo"), ("LixSketch", "sketch.elixpo"), ("Falera", "falera")]),
        ]))),
        ("proposal-tips", "📝 **Proposal tips**", embed("Writing a strong proposal", "\n".join([
            "• Do a warm-up first and link it.",
            "• Show you read the idea's code: name files and functions.",
            "• Give a week-by-week plan with something reviewable every week.",
            "• Say what you'll cut if you fall behind.",
            "",
            f"Guide and template: {SITE}/proposal/ · Don't post full proposals here.",
        ]))),
    ]
    out += [
        ("important-links", "🔗 **Important links**", embed("Important links", "\n".join([
            "**Elixpo**",
            "• Website: https://elixpo.com",
            "• GitHub: https://github.com/elixpo",
            "• GitHub Discussions: https://github.com/orgs/elixpo/discussions",
            "",
            "**Google Summer of Code 2027**",
            f"• GSoC site: {SITE}",
            f"• Ideas: {SITE}/ideas/",
            f"• Contributor guide: {SITE}/contributor-guide/",
            f"• Warm-up tasks: {SITE}/warm-up/",
            f"• Proposal guide: {SITE}/proposal/",
            f"• Mentors: {SITE}/mentors/",
            f"• Timeline: {SITE}/timeline/",
            "",
            "**Policies**",
            f"• Code of Conduct: {SITE}/code-of-conduct/",
            f"• AI policy: {SITE}/ai-policy/",
            "",
            "**Core repositories**",
            "• Crumb: https://github.com/elixpo/crumb.elixpo",
            "• LixBlogs: https://github.com/elixpo/blogs.elixpo",
            "• LixSketch: https://github.com/elixpo/sketch.elixpo",
            "• Falera: https://github.com/elixpo/falera",
            "",
            "Contact: gsoc@elixpo.com",
        ]))),
        ("review-requests", "🔍 **How to request a review**", embed("Requesting a review", "\n".join([
            "Post **one message per pull request** with:",
            "• the PR link",
            "• one line on what it changes",
            "• the issue it closes",
            "",
            "Make sure the checks pass first. Mentors review in order and aim to reply within 48 hours on weekdays. Reply to review comments on GitHub, not here.",
        ]))),
    ]
    out.append(("status", "📡 **Service status**", embed("Elixpo service status", "\n".join([
        "This channel is a live feed from Elixpo's infra watchers: outages, recoveries and maintenance.",
        "",
        "This category is for Admins only. Deployments are posted in {#deployments}, detailed alerts in {#infra-alerts}.",
    ]))))
    out.append(("pr-updates", "🔀 **What changed across Elixpo**", embed("Project updates", "\n".join([
        "Every Elixpo project keeps a changelog. A bot reads them and posts a short summary here: merged pull requests, fixes and releases, grouped by project.",
        "",
        "Talk about a change in its project channel ({#crumb}, {#lixblogs}, {#lixsketch}, {#falera}) or in {#dev-talk}.",
        "Want your PR reviewed? Post it in {#review-requests}.",
    ]))))
    out += more_posts()
    names = {"crumb": "Crumb", "lixblogs": "LixBlogs", "lixsketch": "LixSketch", "falera": "Falera"}
    for ch, title in names.items():
        ideas = "\n".join(f"• [{t}]({SITE}/ideas/{slug}/) · mentors {m}" for t, slug, m in IDEAS[ch])
        out.append((ch, f"📌 **{title}: start here**", embed(f"{title}: start here", "\n".join([
            f"Repository: https://github.com/elixpo/{REPO[ch]}",
            f"Open warm-ups: [unassigned warm-up issues]({warmups(REPO[ch])})",
            "", "**GSoC 2027 ideas (primary / backup mentor)**", ideas,
            "", "Ask setup and code questions here. Design decisions go in GitHub issues and Discussions.",
        ]))))
    return out

GH = "https://github.com/elixpo/"

def more_posts():
    """Pinned starter posts for the newer text channels."""
    def intro(ch, title, what, repo, extra=()):
        return (ch, f"📌 **{title}: start here**", embed(f"{title}: start here", "\n".join(
            [what, "", f"Repository: {GH}{repo}", "Read the README to set it up, then look for issues labelled `good first issue`.", *extra,
             "", "Questions about this project go here. Bugs go in the repository's GitHub issues."])))
    return [
        ("events", "📅 **Events**", embed("Events", "Office hours, talks and community calls are announced here, with times in UTC. Pick **Events** in Channels & Roles to be pinged.")),
        ("bot-commands", "🤖 **Lumi's commands**", embed("Lumi, Elixpo's panda", "\n".join([
            "**`/ask`** is the one command for everything. Say it all in one go:",
            "• a question: *how do I start contributing to Crumb?*",
            "• a new issue: *the LixSketch export button crashes on Firefox, please open an issue*",
            "• mentors and admins can also ask her to rename, describe, comment on, label, assign, close or reopen any issue or PR",
            "Lumi shows exactly what she'll change and waits for **Confirm**. Every change is logged in #mod-log.",
            "**Also:** `/status` · `/changelog <project>` · `/warmups [project]` · `/ideas` · `/links` · right-click a message → Apps → **Ask Lumi** · `/help`",
        ]))),
    ]

def forum_posts():
    """(forum, title, embed, tags, pinned): one guide per forum, plus a starter thread per project."""
    out = [
        ("help", "📌 How to ask a good question", embed("How to ask a good question", "\n".join([
            "1. **Title:** the problem in a few words (\"Crumb build fails on Windows: linker error\").",
            "2. **What you tried**, and what happened instead.",
            "3. **The exact error**, in a code block, plus your OS and versions.",
            "4. **Tag the project.** When it's solved, add the **Solved** tag.",
        ])), [], True),
        ("showcase", "📌 How to post in showcase", embed("Showing your work", "\n".join([
            "One post per thing you made, with a screenshot, video or link and a line on what it does.",
            "Tag it (Demo, Pull request, Blog post, Hardware, Design). Credit anyone who helped.",
        ])), [], True),
        ("suggestions", "📌 How to make a suggestion", embed("Making a suggestion", "\n".join([
            "One idea per post: **the problem**, **your idea**, and **who it helps**. Tag the project.",
            "React 👍 to support an idea. Accepted ideas become GitHub issues and get the **Accepted** tag.",
        ])), [], True),
    ]
    return out

# ── Images ──────────────────────────────────────────────────────────────────
def png_data(path, size):
    from io import BytesIO
    from PIL import Image
    im = Image.open(path).convert("RGBA")
    im.thumbnail((size, size))
    buf = BytesIO(); im.save(buf, "PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()

def sticker_upload(gid, name, desc, tag, path):  # 320x320 PNG under 512 KB, multipart
    from io import BytesIO
    from PIL import Image
    im = Image.open(path).convert("RGBA"); im.thumbnail((320, 320), Image.LANCZOS)
    canvas = Image.new("RGBA", (320, 320), (0, 0, 0, 0)); canvas.paste(im, ((320 - im.width) // 2, (320 - im.height) // 2))
    buf = BytesIO(); canvas.save(buf, "PNG", optimize=True)
    if buf.tell() > 512_000:
        buf = BytesIO(); canvas.quantize(colors=256).save(buf, "PNG", optimize=True)
    boundary = "----elixpo" + str(int(time.time() * 1000))
    parts = []
    for k, v in (("name", name), ("description", desc), ("tags", tag)):
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="s.png"\r\nContent-Type: image/png\r\n\r\n'.encode()
                 + buf.getvalue() + f"\r\n--{boundary}--\r\n".encode())
    req = urllib.request.Request(API + f"/guilds/{gid}/stickers", data=b"".join(parts), method="POST")
    req.add_header("Authorization", "Bot " + TOKEN); req.add_header("User-Agent", "ElixpoSetup (https://gsoc.elixpo.com, 2.0)")
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")
    try:
        urllib.request.urlopen(req).close(); return True
    except urllib.error.HTTPError as e:
        print(f"  ! sticker {name} failed: HTTP {e.code} {e.read()[:300]!r}"); return False

def status_icon(rgb, glyph):  # 128 px round status badge with a white glyph
    from io import BytesIO
    from PIL import Image, ImageDraw
    im = Image.new("RGBA", (128, 128), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
    d.ellipse((4, 4, 124, 124), fill=rgb + (255,)); w = (255, 255, 255, 255)
    if glyph == "check": d.line([(36, 66), (56, 86), (94, 44)], fill=w, width=14, joint="curve")
    elif glyph == "cross": d.line([(42, 42), (86, 86)], fill=w, width=14); d.line([(86, 42), (42, 86)], fill=w, width=14)
    elif glyph == "bang": d.line([(64, 30), (64, 76)], fill=w, width=14); d.ellipse((56, 88, 72, 104), fill=w)
    elif glyph == "info": d.ellipse((56, 26, 72, 42), fill=w); d.line([(64, 54), (64, 100)], fill=w, width=14)
    elif glyph == "up": d.polygon([(64, 26), (98, 66), (30, 66)], fill=w); d.line([(64, 60), (64, 102)], fill=w, width=14)
    buf = BytesIO(); im.save(buf, "PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()

def banner_data():  # 5:2 crop of the site's social card, 1200x480
    from io import BytesIO
    from PIL import Image
    im = Image.open(GSOC_PUBLIC / "og-image.png").convert("RGB")
    w, h = im.size; nh = int(w * 2 / 5); top = max(0, (h - nh) // 2)
    im = im.crop((0, top, w, top + nh)).resize((1200, 480))
    buf = BytesIO(); im.save(buf, "PNG", optimize=True)
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()

# ── Main ────────────────────────────────────────────────────────────────────
def main():
    global TOKEN
    TOKEN = os.environ.get("DISCORD_BOT_TOKEN") or (Path.home() / ".config/elixpo-discord/bot-token").read_text().strip() \
        if (os.environ.get("DISCORD_BOT_TOKEN") or (Path.home() / ".config/elixpo-discord/bot-token").exists()) else ""
    if not TOKEN:
        sys.exit("No bot token: set DISCORD_BOT_TOKEN or write ~/.config/elixpo-discord/bot-token")
    inv = call("GET", f"/invites/{INVITE}?with_expiration=true", auth=False)
    gid = inv["guild"]["id"]
    print(f"Server: {inv['guild']['name']} ({gid}); invite expires: {inv.get('expires_at') or 'never'}")
    me = call("GET", "/users/@me")
    guild = call("GET", f"/guilds/{gid}")
    member = call("GET", f"/guilds/{gid}/members/{me['id']}")
    rid = {r["id"]: r for r in guild["roles"]}
    if not any(int(rid[r]["permissions"]) & P["ADMIN"] for r in member["roles"]):
        sys.exit("The bot needs the Administrator permission on this server (invite it with permissions=8).")

    print("\n== 1. Server settings and icon")
    settings = {"name": "Elixpo"}
    if not guild.get("icon"):
        settings["icon"] = "data:image/png;base64," + base64.b64encode(ICON.read_bytes()).decode()
    else:
        print("ok server icon and banner (already set by you; left as they are)")
    write("PATCH", f"/guilds/{gid}", {
        **settings,
        "verification_level": 2, "explicit_content_filter": 2, "default_message_notifications": 1,
        "description": SERVER_DESCRIPTION,
    }, "name Elixpo, verification Medium, media filter for all, mentions-only notifications, description")

    print("\n== 2. Roles")
    roles = {r["name"]: r for r in guild["roles"]}
    write("PATCH", f"/guilds/{gid}/roles/{roles['@everyone']['id']}", {"permissions": EVERYONE},
          "@everyone: chat, react, threads, voice; no @everyone pings, no management")
    for name, colour, hoist, mention, p in ROLES:
        body = {"name": name, "color": colour, "hoist": hoist, "mentionable": mention, "permissions": p}
        if name in roles:
            write("PATCH", f"/guilds/{gid}/roles/{roles[name]['id']}", body, f"role {name} (update)")
        else:
            r = write("POST", f"/guilds/{gid}/roles", body, f"role {name} (create)")
            roles[name] = r or {"id": f"<{name}>"}
    order = [{"id": roles[n]["id"], "position": len(ROLES) - i} for i, (n, *_) in enumerate(ROLES)]
    if not any(str(o["id"]).startswith("<") for o in order):
        write("PATCH", f"/guilds/{gid}/roles", order, "role order: staff, Infra Bot, Contributor, GSoC Applicant, Member, project roles, ping roles", fatal=False)
    everyone = roles["@everyone"]["id"]
    if "Elixpo" in roles:
        if int(roles["Elixpo"]["permissions"]) & P["ADMIN"]:
            print("ok role Elixpo has Administrator")
        elif not write("PATCH", f"/guilds/{gid}/roles/{roles['Elixpo']['id']}", {"permissions": perms("ADMIN"), "hoist": True},
                       "role Elixpo: Administrator", fatal=False) and not DRY:
            print("  → Set it by hand: Server Settings → Roles → Elixpo → Permissions → Administrator "
                  "(the bot can't edit a role placed above its own).")
    # Lumi's own role is the one Discord made when the bot joined (managed, tagged with the bot's id).
    # It gets a name, a colour and its own group in the member list, so people can tell Lumi is the bot.
    me_id = (call("GET", "/users/@me", fatal=False) or {}).get("id")
    lumi = next((r for r in roles.values() if r.get("managed") and (r.get("tags") or {}).get("bot_id") == me_id), None)
    if lumi:
        want = {"name": "Lumi", "color": LUMI_COLOUR, "hoist": True}
        if all(lumi.get(k) == v for k, v in want.items()):
            print("ok role Lumi")
        elif not write("PATCH", f"/guilds/{gid}/roles/{lumi['id']}", want, "role Lumi: name, colour, shown separately", fatal=False) and not DRY:
            print("  → Set it by hand: Server Settings → Roles → lumi → rename to Lumi, colour "
                  f"#{LUMI_COLOUR:06X}, turn on 'Display role members separately' (a bot can't edit its own top role).")

    def overwrites(mode):
        ro = perms("SEND", "PUBLIC_THREADS", "THREAD_SEND")
        if mode == "readonly":
            return [{"id": everyone, "type": 0, "allow": "0", "deny": ro}]
        if mode == "announce":
            return [{"id": everyone, "type": 0, "allow": "0", "deny": ro},
                    {"id": roles["Community Manager"]["id"], "type": 0, "allow": perms("SEND"), "deny": "0"}]
        if mode == "feed":  # read-only for members; Infra Bot posts
            return [{"id": everyone, "type": 0, "allow": "0", "deny": ro},
                    {"id": roles["Infra Bot"]["id"], "type": 0, "allow": perms(*FEED), "deny": "0"}]
        if mode in ACCESS:
            allow = perms("VIEW", "SEND", "HISTORY", "CONNECT", "SPEAK")
            out = [{"id": everyone, "type": 0, "allow": "0", "deny": perms("VIEW")}]
            out += [{"id": roles[r]["id"], "type": 0, "allow": allow, "deny": "0"} for r in ACCESS[mode] if r in roles]
            if mode in ("admin", "staff-feed"):  # watcher bots post here
                out.append({"id": roles["Infra Bot"]["id"], "type": 0, "allow": perms(*FEED), "deny": "0"})
            return out
        return []

    print("\n== 3. Categories and channels")
    existing = call("GET", f"/guilds/{gid}/channels")

    # Duplicates: several channels (or categories) whose names reduce to the same words. Keep the one
    # with history (or the oldest); delete the extra copies only if they are empty.
    print("\n== 3a. Duplicates")
    active_threads = call("GET", f"/guilds/{gid}/threads/active").get("threads", [])
    COMMUNITY_FIELDS = ("rules_channel_id", "public_updates_channel_id", "system_channel_id", "safety_alerts_channel_id")
    def repoint(old_id, new_id):  # Discord refuses to delete a channel the community settings point at
        body = {f: new_id for f in COMMUNITY_FIELDS if guild.get(f) == old_id}
        if body:
            write("PATCH", f"/guilds/{gid}", body, f"point community settings at the kept channel", fatal=False)
            guild.update(body)
    people_cache = {}
    def people_messages(c):  # read at most once per channel, and only if the channel has ever had a message
        if c["type"] not in (0, 5) or not c.get("last_message_id"):
            return 0
        if c["id"] not in people_cache:
            msgs = call("GET", f"/channels/{c['id']}/messages?limit=100", fatal=False) or []
            people_cache[c["id"]] = sum(1 for m in msgs if not m["author"].get("bot"))
        return people_cache[c["id"]]
    def has_content(c):
        if c["type"] in (0, 5):
            return bool(c.get("last_message_id"))  # Discord reports this with the channel list: no extra request
        if c["type"] == 15:
            return any(th.get("parent_id") == c["id"] for th in active_threads)
        if c["type"] == 4:
            return any(x.get("parent_id") == c["id"] for x in existing)
        return False
    groups = {}
    for c in existing:
        groups.setdefault((c["type"] == 4, key(c["name"])), []).append(c)
    dropped = set()
    dupes = [(g, grp) for g, grp in groups.items() if len(grp) > 1 and g[1]]
    print(f"{sum(len(grp) - 1 for _, grp in dupes)} extra copies across {len(dupes)} names")
    for n, ((is_cat, k), group) in enumerate(dupes, 1):
        print(f"[{n}/{len(dupes)}] {k}: {len(group)} copies")
        group.sort(key=lambda c: (-people_messages(c), not has_content(c), int(c["id"])))  # people's messages, content, then oldest
        keep, extra = group[0], group[1:]
        for c in extra:
            if is_cat:  # move the copy's channels into the kept category, then delete the empty copy
                for x in existing:
                    if x.get("parent_id") == c["id"]:
                        write("PATCH", f"/channels/{x['id']}", {"parent_id": keep["id"]}, f"move {x['name']} out of duplicate {c['name']}", fatal=False)
                        x["parent_id"] = keep["id"]
                write("DELETE", f"/channels/{c['id']}", None, f"delete duplicate category {c['name']}", fatal=False); dropped.add(c["id"])
            elif FINAL or not has_content(c):
                repoint(c["id"], keep["id"])
                write("DELETE", f"/channels/{c['id']}", None, f"delete duplicate {c['name']} ({'extra copy' if FINAL else 'empty'}; keeping {keep['name']})", fatal=False); dropped.add(c["id"])
            else:
                print(f"  ! duplicate {c['name']} has messages; kept both. Delete one by hand.")
    if not dropped:
        print("ok no duplicates" if not DRY else "(dry run: duplicates listed above, if any)")
    else:
        print(f"deleted {len(dropped)} duplicate copies")
    existing = [c for c in existing if c["id"] not in dropped]
    cats = {key(c["name"]): c for c in existing if c["type"] == 4}
    chans = {key(c["name"]): c for c in existing if c["type"] != 4}
    ids, used, positions, want_parent = {}, set(), [], {}
    for ci, (cname, calias, items) in enumerate(LAYOUT):
        cat = next((cats[a] for a in [key(cname)] + calias if a in cats), None)
        modes = {i.get("mode") for i in items}
        # a private category takes the broadest rule among its channels
        staff = None
        if modes <= set(PRIVATE):
            staff = next(m for m in ("staff", "staff-feed", "mentors", "admin") if m in modes)
        if cat:
            used.add(cat["id"]); cid = cat["id"]
            body = {}
            if cat["name"] != cname: body["name"] = cname
            if staff: body["permission_overwrites"] = overwrites(staff)
            if body: write("PATCH", f"/channels/{cid}", body, f"category {cat['name']} → {cname}")
            else: print(f"ok category {cname}")
        else:
            c = write("POST", f"/guilds/{gid}/channels", {"name": cname, "type": 4,
                      "permission_overwrites": overwrites(staff) if staff else []}, f"category {cname} (create)")
            cid = c["id"] if c else f"<{cname}>"
        positions.append({"id": cid, "position": ci})
        for pi, it in enumerate(items):
            short = key(it["alias"][0])
            ch = next((chans[a] for a in [key(it["name"])] + [key(a) for a in it["alias"]] if a in chans), None)
            typ = it.get("type", 0)
            body = {}
            if ch:
                used.add(ch["id"])
                if ch["name"] != it["name"]: body["name"] = it["name"]
                if ch.get("parent_id") != cid: body["parent_id"] = cid
                if it.get("topic") and ch["type"] in (0, 5, 15) and ch.get("topic") != it["topic"]: body["topic"] = it["topic"]
                if ch["type"] in (0, 5, 15) and ch.get("rate_limit_per_user", 0) != it.get("slow", 0): body["rate_limit_per_user"] = it.get("slow", 0)
                body["permission_overwrites"] = overwrites(it.get("mode"))
                if ch["type"] == 15 and it.get("tags"):
                    have = {x["name"] for x in ch.get("available_tags", [])}
                    if set(it["tags"]) - have:
                        body["available_tags"] = ch.get("available_tags", []) + [{"name": n} for n in it["tags"] if n not in have]
                ok = write("PATCH", f"/channels/{ch['id']}", body, f"{ch['name']} → {it['name']} ({', '.join(k for k in body if k != 'permission_overwrites') or 'permissions'})", fatal=False)
                if ok is None and not DRY and "name" in body:  # a rejected name must not stop the move
                    body.pop("name")
                    write("PATCH", f"/channels/{ch['id']}", body, f"{ch['name']}: retry without renaming", fatal=False)
                ids[short] = ch["id"]; ctype = ch["type"]
            else:
                body = {"name": it["name"], "type": typ, "parent_id": cid, "permission_overwrites": overwrites(it.get("mode"))}
                if typ == 0:
                    body.update(topic=it.get("topic", ""), rate_limit_per_user=it.get("slow", 0))
                if typ == 15:
                    body.update(topic=it.get("topic", ""), available_tags=[{"name": n} for n in it["tags"]],
                                default_reaction_emoji={"emoji_name": "👍"}, default_sort_order=0)
                c = write("POST", f"/guilds/{gid}/channels", body, f"{it['name']} (create in {cname})")
                ids[short] = c["id"] if c else f"<{it['name']}>"; ctype = typ
            positions.append({"id": ids[short], "position": len(positions)})
            want_parent[ids[short]] = (cid, it["name"])
            if short == "news-and-polls" and ctype == 0:
                write("PATCH", f"/channels/{ids[short]}", {"type": 5}, f"{it['name']} becomes an Announcement channel", fatal=False)
    ids["announcements"] = ids.get("news-and-polls")
    LINKS.update({k: v for k, v in ids.items() if v and not str(v).startswith("<")})
    if not any(str(p["id"]).startswith("<") for p in positions):
        write("PATCH", f"/guilds/{gid}/channels", positions, "channel order", fatal=False)

    print("\n== 3b. Check every channel sits in its category")
    if not DRY:
        now = call("GET", f"/guilds/{gid}/channels")
        by_id = {c["id"]: c for c in now}
        for chid, (cid, name) in want_parent.items():
            c = by_id.get(chid)
            if c and c.get("parent_id") != cid:
                write("PATCH", f"/channels/{chid}", {"parent_id": cid}, f"move {c['name']} into its category", fatal=False)
        # If Discord rewrote a name (dashes for spaces, dropped characters), use the plain box bar instead.
        now = call("GET", f"/guilds/{gid}/channels")
        for c in now:
            want = want_parent.get(c["id"])
            if want and c["type"] in (0, 5, 15) and c["name"] != want[1]:
                plain = want[1].replace("\u2800|\u2800", "│").replace("\u2800│\u2800", "│")
                if c["name"] != plain:
                    write("PATCH", f"/channels/{c['id']}", {"name": plain}, f"name {c['name']} → {plain} (Discord changed the styled name)", fatal=False)
        now = call("GET", f"/guilds/{gid}/channels")
        print("Sidebar now:")
        for cat in sorted((c for c in now if c["type"] == 4), key=lambda c: c["position"]):
            kids = sorted((c for c in now if c.get("parent_id") == cat["id"]), key=lambda c: (c["type"] in (2, 13), c["position"]))
            print(f"  {cat['name']}")
            for k in kids:
                print(f"      {k['name']}")
        loose = [c["name"] for c in now if c["type"] != 4 and not c.get("parent_id")]
        if loose:
            print("  Not in any category:", ", ".join(loose))

    if FINAL:
        print("\n== 4. Remove everything that is not in the plan")
        extra = [c for c in existing if c["id"] not in used and key(c["name"]) not in [key(k) for k in KEEP_LOOSE]]
        for c in sorted(extra, key=lambda c: c["type"] == 4):  # channels first, then the emptied categories
            fallback = ids.get("rules") if c["type"] != 4 else None
            if fallback:
                repoint(c["id"], fallback)
            write("DELETE", f"/channels/{c['id']}", None, f"delete {c['name']} (not in the plan)", fatal=False)
        existing = [c for c in existing if c["id"] in used]

    print("\n== 4. Remove template leftovers (only if empty)")
    active = call("GET", f"/guilds/{gid}/threads/active").get("threads", [])
    for c in existing:
        if c["id"] in used or key(c["name"]) not in [key(r) for r in REMOVE]:
            continue
        empty = True
        if c["type"] in (0, 5):
            empty = not call("GET", f"/channels/{c['id']}/messages?limit=1")
        elif c["type"] == 15:
            empty = not any(t.get("parent_id") == c["id"] for t in active)
        elif c["type"] == 4:  # empty once its planned channels move out and leftovers are deleted
            stay = [x for x in existing if x.get("parent_id") == c["id"] and x["id"] not in used
                    and key(x["name"]) not in [key(r) for r in REMOVE]]
            empty = not stay
            if not empty:
                print(f"keep {c['name']} (still holds: {', '.join(x['name'] for x in stay)})")
                continue
        if empty:
            write("DELETE", f"/channels/{c['id']}", None, f"delete {c['name']} (empty template leftover)", fatal=False)
        else:
            print(f"keep {c['name']} (has messages)")
    others = [c["name"] for c in existing if c["id"] not in used and key(c["name"]) not in [key(r) for r in REMOVE]]
    if others:
        print("Left as they are (not in the plan):", ", ".join(others))

    print("\n== 5. Community settings")
    body = {"rules_channel_id": ids["rules"], "public_updates_channel_id": ids["automod-alerts"],
            "system_channel_id": ids["join-leaves"], "system_channel_flags": 0b1110, "preferred_locale": "en-US",
            "safety_alerts_channel_id": ids["automod-alerts"]}
    if "COMMUNITY" not in guild.get("features", []):
        body["features"] = sorted(set(guild.get("features", [])) | {"COMMUNITY"})
    write("PATCH", f"/guilds/{gid}", body, "Community: rules → rules, updates → automod-alerts, join messages → join-leaves")

    print("\n== 6. AutoMod")
    existing_rules = {} if DRY and str(ids["automod-alerts"]).startswith("<") else \
        {r["name"]: r for r in call("GET", f"/guilds/{gid}/auto-moderation/rules")}
    alert = {"type": 2, "metadata": {"channel_id": ids["automod-alerts"]}}
    block = {"type": 1, "metadata": {"custom_message": "Blocked by Elixpo AutoMod. Ask a @GSoC Mentor in 💬┃general if this was a mistake."}}
    timeout = {"type": 3, "metadata": {"duration_seconds": 600}}
    exempt = [roles[s]["id"] for s in STAFF]
    for name, trig, meta, actions in [
        ("Block slurs and sexual content", 4, {"presets": [1, 2, 3]}, [block, alert]),
        ("Block spam", 3, {}, [block, alert]),
        ("Block mass mentions", 5, {"mention_total_limit": 5, "mention_raid_protection_enabled": True}, [block, alert, timeout]),
        ("Block scam links and phrases", 1, {"keyword_filter": SCAM}, [block, alert, timeout]),
    ]:
        body = {"name": name, "event_type": 1, "trigger_type": trig, "trigger_metadata": meta,
                "actions": actions, "enabled": True, "exempt_roles": exempt}
        same = existing_rules.get(name) or (next((r for r in existing_rules.values() if r["trigger_type"] == trig), None)
                                            if trig in (3, 4, 5) else None)
        if same:
            write("PATCH", f"/guilds/{gid}/auto-moderation/rules/{same['id']}",
                  {k: v for k, v in body.items() if k not in ("trigger_type", "event_type")}, f"AutoMod {name} (update)", fatal=False)
        else:
            write("POST", f"/guilds/{gid}/auto-moderation/rules", body, f"AutoMod {name} (create)", fatal=False)

    print("\n== 7. Pinned posts")
    mention_ok = {"parse": []}
    for ch, marker, emb in posts():
        cid = ids[ch]
        if not str(cid).startswith("<"):
            recent = call("GET", f"/channels/{cid}/messages?limit=50", fatal=False) or []
            mine = next((m for m in recent if m["author"]["id"] == me["id"] and m.get("content", "").startswith(marker)), None)
            if mine:
                write("PATCH", f"/channels/{cid}/messages/{mine['id']}", {"content": marker, "embeds": [emb]}, f"update post in {ch}", fatal=False)
                continue
        m = write("POST", f"/channels/{cid}/messages", {"content": marker, "embeds": [emb], "allowed_mentions": mention_ok}, f"post + pin in {ch}: {marker}")
        if m:
            call("PUT", f"/channels/{cid}/pins/{m['id']}", fatal=False)

    print("\n== 7b. Forum posts")
    active = [] if DRY else call("GET", f"/guilds/{gid}/threads/active").get("threads", [])
    tag_ids = {}
    for fkey, title, emb, tags, pin in forum_posts():
        fid = ids[fkey]
        if any(th.get("parent_id") == fid and th["name"] == title for th in active):
            print(f"ok forum post {title}"); continue
        info = {} if str(fid).startswith("<") else (call("GET", f"/channels/{fid}", fatal=False) or {})
        if info.get("type") in (0, 5):  # a text channel: pin the guide as a message instead of a forum post
            recent = call("GET", f"/channels/{fid}/messages?limit=50", fatal=False) or []
            marker = f"**{title}**"
            if any(m["author"]["id"] == me["id"] and m.get("content", "") == marker for m in recent):
                print(f"ok pinned guide in {fkey}"); continue
            m = write("POST", f"/channels/{fid}/messages", {"content": marker, "embeds": [emb], "allowed_mentions": mention_ok},
                      f"pinned guide in {fkey} (text channel)", fatal=False)
            if m:
                call("PUT", f"/channels/{fid}/pins/{m['id']}", fatal=False)
            continue
        if info and fid not in tag_ids:
            tag_ids[fid] = {x["name"]: x["id"] for x in info.get("available_tags", [])}
        applied = [tag_ids.get(fid, {}).get(n) for n in tags]
        th = write("POST", f"/channels/{fid}/threads", {"name": title, "applied_tags": [x for x in applied if x],
                   "message": {"embeds": [emb], "allowed_mentions": mention_ok}}, f"forum post in {fkey}: {title}", fatal=False)
        if th and pin:
            call("PATCH", f"/channels/{th['id']}", {"flags": 2}, fatal=False)  # pinned at the top of the forum

    print("\n== 8. Welcome screen (shown to new members)")
    write("PATCH", f"/guilds/{gid}/welcome-screen", {
        "enabled": True,
        "description": SERVER_DESCRIPTION,
        "welcome_channels": [
            {"channel_id": ids["rules"], "description": "Read the rules first", "emoji_name": "📜"},
            {"channel_id": ids["introductions"], "description": "Introduce yourself", "emoji_name": "🙋"},
            {"channel_id": ids["gsoc-2027"], "description": "GSoC 2027 at Elixpo", "emoji_name": "🌱"},
            {"channel_id": ids["warm-up-help"], "description": "Help with warm-up issues", "emoji_name": "🧩"},
            {"channel_id": ids["general"], "description": "Chat with the community", "emoji_name": "💬"},
        ]}, "welcome screen with 5 channels", fatal=False)

    print("\n== 9. Onboarding (questions new members answer)")
    def opt(i, title, desc, emoji, role=None, chans=()):
        return {"id": str(1300000000000000000 + i), "title": title, "description": desc, "emoji_name": emoji,
                "role_ids": [roles[role]["id"]] if role else [], "channel_ids": [ids[c] for c in chans]}
    public = [ids[k] for cat, _, items in LAYOUT for it in items
              for k in [key(it["alias"][0])] if it.get("type", 0) in (0, 5, 15) and it.get("mode") not in PRIVATE]
    write("PUT", f"/guilds/{gid}/onboarding", {
        # ONBOARDING=0 turns onboarding off: no questions, and everyone simply sees every channel their roles allow
        "enabled": os.environ.get("ONBOARDING", "1") != "0", "mode": 0,
        "default_channel_ids": public,   # every public channel is visible to everyone; choices only add roles
        "prompts": [
            {"id": "1300000000000000100", "type": 0, "title": "What brings you to Elixpo? Pick all that apply", "single_select": False,
             "required": True, "in_onboarding": True, "options": [
                opt(1, "I'm applying for GSoC 2027", "Ideas, warm-ups and proposal help", "🌱", "GSoC Applicant"),
                opt(2, "I want to contribute", "Find an issue and open a pull request", "🛠️", "Contributor"),
                opt(3, "Just looking around", "Read along and say hi", "👀", "Member")]},
            {"id": "1300000000000000200", "type": 0, "title": "Which projects interest you?", "single_select": False,
             "required": False, "in_onboarding": True, "options": [
                opt(11, "Crumb", "Rust agent harness", "🦀", "Crumb"),
                opt(12, "LixBlogs", "Blogging platform", "✍️", "LixBlogs"),
                opt(13, "LixSketch", "Sketching canvas", "🎨", "LixSketch"),
                opt(14, "Falera", "Open hardware badge", "🐼", "Falera"),
                opt(15, "Other Elixpo projects", "Accounts, Mails, Plumlang, OctaBit and more", "🗂️", "Elixpo Projects")]},
            {"id": "1300000000000000300", "type": 0, "title": "Which updates should ping you?", "single_select": False,
             "required": False, "in_onboarding": True, "options": [
                opt(21, "GSoC 2027 updates", "Deadlines and programme news", "📣", "GSoC Updates"),
                opt(22, "Events and office hours", "Talks, calls and office hours", "📅", "Events")]},
            {"id": "1300000000000000400", "type": 0, "title": "Do you play Minecraft?", "single_select": True,
             "required": False, "in_onboarding": True, "options": [
                opt(31, "Yes, ping me for Minecraft", "Server news, events and the mc.elixpo.com address", "⛏️", "Minecraft",
                    chans=(key("minecraft"),))]},
        ]}, f"onboarding: 4 questions, each answer gives a role; all {len(public)} public channels visible to everyone", fatal=False)

    print("\n== 10. Custom emojis (Elixpo and project logos)")
    PROJECTS = Path(os.environ.get("ELIXPO_PROJECTS", str(Path.home() / "elixpo_projects")))
    BRAND = PROJECTS / "elixpo/public/brand/icons"
    LUMI = PROJECTS / "oreoOS/falera.elixpo/public/lumi"
    STICKERS = PROJECTS / "branding/stickers"  # elixpo/brand-production (private)
    STICKER_EMOJIS = [("hello", "01_hello.png"), ("hacker", "02_hacker.png"), ("soldering", "03_soldering.png"),
        ("badge", "04_badge.png"), ("coffee", "07_coffee.png"), ("party", "11_party.png"), ("esp32", "15_esp32.png"),
        ("debug", "16_debug.png"), ("oops", "17_oops.png"), ("vibes", "19_vibes.png"), ("not_found", "20_404.png"),
        ("coding", "021_coding_laptop.png"), ("bug_hunt", "022_bug_hunt.png"), ("launch", "023_rocket_launch.png"),
        ("robot", "024_robot_buddy.png"), ("idea", "025_lightbulb_idea.png"), ("tinker", "026_gear_tinker.png"),
        ("terminal", "030_terminal_cli.png"), ("love", "09_heart.png"), ("wizard", "074_wizard_spell.png"),
        ("headphones", "081_headphones_vibe.png"), ("puzzle", "116_puzzle_piece.png"), ("sleepy", "051_sleepy_moon.png"),
        ("fuse_blown", "167_fuse_blown.png"), ("elixpo_neon", "124_elixpo_neon.png")]
    have = {e["name"] for e in call("GET", f"/guilds/{gid}/emojis")}
    for name, file in [("elixpo", "elixpo.com.webp"), ("lixblogs", "blogs.elixpo.webp"), ("lixsketch", "sketch.elixpo.webp"),
                       ("falera", "oreo.elixpo.webp"), ("elixpoo", "agent.elixpo.webp"), ("elixpo_accounts", "accounts.elixpo.webp"),
                       ("elixpo_mails", "mail.elixpo.webp"), ("elixpo_admin", "admin.elixpo.webp"),
                       ("elixpo_art", "art.elixpo.webp"), ("elixpo_chat", "chat.elixpo.webp"), ("elixpo_me", "me.elixpo.webp"),
                       ("lixrl", "url.elixpo.webp"), ("lgtm", "../stickers/previews/lgtm-preview.webp"),
                       ("ship_it", "../stickers/previews/ship-it-preview.webp"), ("commit", "../stickers/previews/commit-preview.webp"),
                       ("elixpo_mascot", "../marks/mascot_elixpo_oreo.webp"),
                       ("lumi", str(LUMI.parents[2] / "pitch-deck/assets/lumi-mark.webp")),
                       ("lumi_wave", str(LUMI / "wave.webp")), ("lumi_read", str(LUMI / "read.webp")),
                       ("lumi_pet", str(LUMI / "pet.webp"))] + [(n, str(STICKERS / f)) for n, f in STICKER_EMOJIS]:
        if name in have:
            print(f"ok emoji :{name}:"); continue
        write("POST", f"/guilds/{gid}/emojis", {"name": name, "image": png_data(BRAND / file, 128)}, f"emoji :{name}: from {file}", fatal=False)

    for name, colour, glyph in [("status_ok", (46, 160, 67), "check"), ("status_warn", (217, 162, 27), "bang"),
                                ("status_down", (218, 54, 51), "cross"), ("status_info", (79, 123, 217), "info"),
                                ("status_deploy", (137, 87, 229), "up")]:
        if name in have:
            print(f"ok emoji :{name}:"); continue
        write("POST", f"/guilds/{gid}/emojis", {"name": name, "image": status_icon(colour, glyph)}, f"emoji :{name}: (alert status)", fatal=False)

    emap = {e["name"]: f"<{'a' if e.get('animated') else ''}:{e['name']}:{e['id']}>" for e in call("GET", f"/guilds/{gid}/emojis")}
    if emap and not DRY:
        ef = Path.home() / ".config/elixpo-discord/emojis.json"
        ef.parent.mkdir(parents=True, exist_ok=True); ef.write_text(json.dumps(emap, indent=1))
        print(f"saved {len(emap)} emoji codes to {ef} (for the Lumi feeds)")

    print("\n== 10b. Webhooks for the watcher bots (URLs saved privately, never printed)")
    hooks_file = Path.home() / ".config/elixpo-discord/webhooks.json"
    hooks = json.loads(hooks_file.read_text()) if hooks_file.exists() else {}
    LUMI_ICON = LUMI.parents[2] / "pitch-deck/assets/lumi-mark.webp"
    app_id = (call("GET", "/applications/@me", fatal=False) or {}).get("id")
    # announcements: the news pipeline's posts; mod-log: an audit line for every GitHub action Lumi takes
    for ch, hook_name in [("status", "Lumi Status"), ("deployments", "Lumi Deploys"),
                          ("infra-alerts", "Lumi Alerts"), ("pr-updates", "Lumi Changelog"),
                          ("announcements", "Lumi News"), ("mod-log", "Lumi Audit")]:
        cid = ids.get(ch)
        if not cid or str(cid).startswith("<"):
            print(f"would create webhook {hook_name} in {ch}"); continue
        # Reuse any webhook this app made in the channel, whatever it is called now, so re-runs never duplicate.
        found = next((w for w in call("GET", f"/channels/{cid}/webhooks", fatal=False) or []
                      if w.get("token") and (w.get("application_id") == app_id or w.get("name") == hook_name)), None)
        if not found:
            found = write("POST", f"/channels/{cid}/webhooks", {"name": hook_name, "avatar": png_data(LUMI_ICON, 256)}, f"webhook {hook_name} in {ch}", fatal=False)
        elif found.get("name") != hook_name:
            write("PATCH", f"/webhooks/{found['id']}", {"name": hook_name, "avatar": png_data(LUMI_ICON, 256)}, f"webhook {found['name']} → {hook_name}", fatal=False)
        else:
            print(f"ok webhook {hook_name} in {ch}")
        if found and found.get("token"):
            hooks[ch] = f"https://discord.com/api/webhooks/{found['id']}/{found['token']}"
    if hooks and not DRY:
        hooks_file.parent.mkdir(parents=True, exist_ok=True)
        hooks_file.write_text(json.dumps(hooks, indent=1)); hooks_file.chmod(0o600)
        print(f"saved {len(hooks)} webhook URLs to {hooks_file} (chmod 600)")

    print("\n== 10c. Server stickers (5 free slots)")
    have_st = {s["name"] for s in call("GET", f"/guilds/{gid}/stickers") or []}
    for name, file, tag, desc in [("Hello", "01_hello.png", "wave", "Lumi says hello"),
                                  ("Ship it", "12_ship_it.png", "rocket", "Merged and shipped"),
                                  ("LGTM", "18_lgtm.png", "white_check_mark", "Looks good to me"),
                                  ("Debugging", "16_debug.png", "bug", "Deep in a bug hunt"),
                                  ("Oops", "17_oops.png", "sweat_smile", "Something broke")]:
        if name in have_st:
            print(f"ok sticker {name}"); continue
        if len(have_st) >= 5:
            print(f"skip sticker {name}: all 5 slots are used"); continue
        if DRY:
            print(f"would upload sticker {name} from {file}"); continue
        if sticker_upload(gid, name, desc, tag, STICKERS / file):
            have_st.add(name); print(f"sticker {name} uploaded")

    print("\n== 11. Bot profile (avatar, banner, server nickname, app listing)")
    write("PATCH", "/users/@me", {"avatar": png_data(ICON, 512), "banner": banner_data()},
          "bot avatar (Elixpo icon) and banner (from the site's social image)", fatal=False)
    write("PATCH", f"/guilds/{gid}/members/@me", {"nick": "Lumi"}, "bot nickname in the server: Lumi", fatal=False)
    write("PATCH", "/applications/@me", {
        "description": "Elixpo's server assistant. Elixpo builds open-source tools in public and is applying to Google Summer of Code 2027. https://gsoc.elixpo.com",
        "tags": ["open-source", "gsoc", "community"],
        "icon": png_data(ICON, 512)}, "app listing: description, tags, icon", fatal=False)

    print("\nDone." if not DRY else "\nDry run only. Re-run with DRY_RUN=0 to apply.")
    print("By hand afterwards: give roles to people; Server Settings → Safety Setup → require 2FA for moderator actions.")

if __name__ == "__main__":
    main()
