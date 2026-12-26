import {
  AppWindow,
  BookMarked,
  CalendarClock,
  FileText,
  FolderClosed,
  Globe,
  ImageIcon,
  MessageSquare,
  Mic,
  Plug,
  Share2,
  Smile,
  SquareTerminal,
} from "lucide-react";
import Link from "next/link";
import { Lumi } from "@/components/ui/scene";
import { pageMetadata } from "@/lib/site";

export const metadata = pageMetadata(
  "/features",
  "Features",
  "Search, research reports, files, artifacts, code, skills, scheduled tasks, images, video and voice in Elixpo Chat.",
);

const FEATURES = [
  {
    icon: MessageSquare,
    name: "Chat",
    text: "The place where everything starts.",
    points: [
      "Four packs, or a model by name",
      "Set how long it thinks: low, medium or high",
      "Close the page and the answer goes on",
      "Edit a message, ask again or branch the chat",
      "Temporary chats are deleted when you leave",
      "Search all your chats, and pin, rename or archive them",
    ],
    action: "Start a chat",
    href: "/chat/new",
  },
  {
    icon: Globe,
    name: "Search and research",
    text: "It opens the pages, not only the search results.",
    points: [
      "Every source is linked beside its step",
      "Paste a link to read one page",
      "Research plans first and shows the cost",
      "Each cited sentence is checked against its source",
      "The report opens as a document you can edit",
    ],
    action: "Try a search",
    href: "/chat/new?q=Compare%20three%20views%20on%20the%20four-day%20work%20week%2C%20with%20sources",
  },
  {
    icon: AppWindow,
    name: "Artifacts",
    text: "Finished work opens beside the chat.",
    points: [
      "Documents, web pages, diagrams, drawings and code",
      "Web pages run in place, so you can use what you asked for",
      "Edit by hand or ask for a change",
      "Compare versions and bring an old one back",
      "Publish it at its own address, and take it back at any time",
      "Save documents as PDF or Word",
    ],
    action: "Build something",
    href: "/chat/new?q=Build%20a%20page%20that%20times%20a%20five-minute%20talk",
  },
  {
    icon: ImageIcon,
    name: "Studio",
    text: "Pictures and short videos, with no prompt writing course.",
    points: [
      "Recipes with a finished example to start from",
      "Styles, shapes and lengths in menus",
      "Your own picture as a reference",
      "The credit cost is on the button before you press it",
    ],
    action: "Open Studio",
    href: "/studio",
  },
  {
    icon: FileText,
    name: "Files and long text",
    text: "Bring what you already have.",
    points: [
      "PDF, Word, Excel and PowerPoint, with page numbers you can open",
      "Pictures, recordings, plain text and code",
      "Python works through your data and draws the chart",
      "Up to ten files in one message",
      "A long paste turns into a file",
      "Everything you attach or make is in your library",
    ],
    action: "Open the library",
    href: "/library",
  },
  {
    icon: FolderClosed,
    name: "Projects and memory",
    text: "Say something once.",
    points: [
      "Shared files and instructions for one piece of work",
      "Templates for research, study, code and writing",
      "Saved facts you can read, add and delete",
      "Memory can be turned off completely",
    ],
    action: "Open projects",
    href: "/projects",
  },
  {
    icon: SquareTerminal,
    name: "Code",
    text: "Give Crumb a repository, a zip or an empty folder.",
    points: [
      "It works in a sandbox, not on your computer",
      "Follow each step, stop it or ask for more",
      "Read every change line by line",
      "Open a pull request, or go on in your terminal",
    ],
    action: "Open Code",
    href: "/code",
  },
  {
    icon: BookMarked,
    name: "Skills",
    text: "Teach Lumi how you work.",
    points: [
      "Write a skill once and use it in any chat",
      "Start from the ones Elixpo made",
      "Upload a skill, or take yours to Crumb",
      "A skill never gives itself permission",
    ],
    action: "Open skills",
    href: "/skills",
  },
  {
    icon: CalendarClock,
    name: "Tasks",
    text: "Work that runs while you are away.",
    points: [
      "Every day, week or month, at your time",
      "Each result is a new chat",
      "Run it now, pause it or change it",
      "Steps that need your approval are skipped",
    ],
    action: "Schedule something",
    href: "/tasks",
  },
  {
    icon: Smile,
    name: "Personality",
    text: "Lumi the panda answers first. You can ask for someone else.",
    points: [
      "Lumi, Straight, Teacher or Editor",
      "Short, balanced or detailed answers",
      "What to call you and what you do",
      "Jokes stop when the subject is serious",
    ],
    action: "Choose one",
    href: "/settings?section=personality",
  },
  {
    icon: Mic,
    name: "Voice",
    text: "Talk it through, or skip the typing.",
    points: [
      "Call Lumi and interrupt whenever you like",
      "It can search the web during a call",
      "The call is saved as a chat",
      "Dictate a message in your own language",
      "Have any answer read aloud",
    ],
    action: "Start talking",
    href: "/chat/new",
  },
  {
    icon: Plug,
    name: "Connected apps",
    text: "Let it work where your work is.",
    points: [
      "Draft, revise and publish on LixBlogs",
      "Draw on a LixSketch canvas you choose",
      "Add other services through their MCP server",
      "It asks before it changes anything",
    ],
    action: "Connect an app",
    href: "/settings?section=connectors",
  },
  {
    icon: Share2,
    name: "Sharing and privacy",
    text: "Private until you say otherwise.",
    points: [
      "One link for one chat, and you can turn it off",
      "Attached files stay out of shared chats",
      "Keep media in your own Cloudinary account",
      "Delete a chat, a file or everything",
    ],
    action: "Read the details",
    href: "/privacy",
  },
];

export default function Page() {
  return (
    <>
      <header className="page-head">
        <Lumi pose="hello" />
        <h1>What you can do here.</h1>
        <p>All of it works from one message box. Each part also has a page of its own.</p>
      </header>
      <div className="page-body">
        <div className="feature-list">
          {FEATURES.map(({ icon: Icon, name, text, points, action, href }) => (
            <article className="info-card" key={name}>
              <span className="project-icon">
                <Icon size={19} />
              </span>
              <h2>{name}</h2>
              <p>{text}</p>
              <ul>
                {points.map((point) => (
                  <li key={point}>{point}</li>
                ))}
              </ul>
              <Link className="btn btn-small" href={href}>
                {action}
              </Link>
            </article>
          ))}
        </div>
      </div>
    </>
  );
}
