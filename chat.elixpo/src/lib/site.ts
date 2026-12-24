import type { Metadata } from "next";

export const SITE_URL = "https://chat.elixpo.com";
export const REPO_URL = "https://github.com/elixpo/chat.elixpo";
export const DISCORD_URL = "https://discord.gg/j22vEqEy4b";
export const TERMS_URL = "https://accounts.elixpo.com/terms";

/** Metadata for a public page: its own title, address and preview. */
export function pageMetadata(path: string, title: string, description: string): Metadata {
  return {
    title,
    description,
    alternates: { canonical: path },
    openGraph: {
      type: "website",
      siteName: "Elixpo Chat",
      title,
      description,
      url: path,
      images: [{ url: "/og-image.png", width: 1200, height: 630 }],
    },
  };
}

export interface SiteLink {
  href: string;
  label: string;
  note: string;
}

export const PRODUCT_LINKS: SiteLink[] = [
  { href: "/features", label: "Features", note: "Everything it can do" },
  { href: "/chat/new", label: "Chat", note: "Ask, search and build" },
  { href: "/studio", label: "Studio", note: "Images and video" },
  { href: "/models", label: "Models", note: "The live list, with health" },
];

export const EXPLORE_LINKS: SiteLink[] = [
  { href: "/news", label: "News", note: "The day's top story, spoken" },
  { href: "/podcast", label: "Podcast", note: "One topic, explained" },
  { href: "/discover", label: "Weather", note: "The week ahead for any city" },
];

export const ELIXPO_APPS: (SiteLink & { text: string; with: string })[] = [
  {
    href: "https://blogs.elixpo.com",
    label: "LixBlogs",
    note: "Write and publish",
    text: "A blog editor and a public home for your posts.",
    with: "Connect it, then draft and publish a post from a chat.",
  },
  {
    href: "https://sketch.elixpo.com",
    label: "LixSketch",
    note: "Draw on a shared canvas",
    text: "An infinite canvas for diagrams and sketches, alone or with other people.",
    with: "Connect a canvas, ask for a diagram and finish it by hand.",
  },
  {
    href: "https://search.elixpo.com",
    label: "LixSearch",
    note: "Quick answers from the web",
    text: "A search engine that reads the pages for you and answers with links.",
    with: "Use it for one quick question, and Chat for longer work.",
  },
  {
    href: "https://crumb.elixpo.com",
    label: "Crumb",
    note: "A coding agent in the terminal",
    text: "Reads and edits a codebase from your terminal, with your approval.",
    with: "Runs the code sessions here. Carry one on in your own terminal.",
  },
  {
    href: "https://research.elixpo.com",
    label: "Elixpo Research",
    note: "Papers and experiments",
    text: "What the Elixpo team is studying, with the results and the code.",
    with: "Attach a paper to a chat and ask about it.",
  },
  {
    href: "https://accounts.elixpo.com",
    label: "Elixpo Accounts",
    note: "One sign-in for Elixpo apps",
    text: "Your name, picture and sign-in, shared by the Elixpo apps.",
    with: "You sign in to Chat with it.",
  },
];

export interface Question {
  q: string;
  a: string;
}

export const HELP: { id: string; title: string; questions: Question[] }[] = [
  {
    id: "start",
    title: "Getting started",
    questions: [
      {
        q: "What can I ask for?",
        a: "Questions, research with sources, pictures, short videos, spoken text, documents, diagrams and small web apps. Ask in plain words. The agent picks the tools and shows each step.",
      },
      {
        q: "Which model answers me?",
        a: "Choose a pack from the message box and Elixpo picks the model, with another one ready if it is down. You can also pick a model by name and set how long it thinks.",
      },
      {
        q: "Who is Lumi?",
        a: "Lumi is the Elixpo panda and the default voice of the assistant: warm and a little cheeky. For plainer answers, choose Straight, Teacher or Editor in Settings, under Personality.",
      },
      {
        q: "Does it work on a phone?",
        a: "Yes, in the browser. Every page is laid out for phones, and you can talk or dictate instead of typing.",
      },
      {
        q: "Can it write to my blog or canvas?",
        a: "Yes. Connect LixBlogs, a LixSketch canvas or another app in Settings, under Connected apps. Before it changes anything there, it shows you what it will do and waits for your answer. Publishing asks every time.",
      },
      {
        q: "What is a code session?",
        a: "Give Crumb a GitHub repository, a zip or an empty folder and say what you want. It works in a sandbox while you follow the steps. You read the changes, then download them or open a pull request. Nothing reaches GitHub until you confirm it.",
      },
      {
        q: "What is a skill?",
        a: "Written instructions for something you do often. Write one under Skills, or start from one of ours. Chat uses it when a request fits, or when you type / and pick it. The same file works in Crumb.",
      },
      {
        q: "Can it work while I am away?",
        a: "Yes. Close the page and the answer goes on. Under Tasks you can also schedule a request for every day, week or month. A task cannot ask you anything, so steps that need approval are skipped.",
      },
      {
        q: "How do I talk to it?",
        a: "Press the round button in an empty message box and allow the microphone. Speak normally and interrupt whenever you like. The call is saved as a chat. To speak a message instead of typing it, press the microphone button.",
      },
    ],
  },
  {
    id: "credits",
    title: "Credits and plans",
    questions: [
      {
        q: "What is a credit?",
        a: "A unit of model cost. A short reply uses one or two. Research reports, code sessions, images and video use more. The pricing page lists typical costs.",
      },
      {
        q: "When do my credits refill?",
        a: "At midnight UTC, every day. Daily credits you did not use do not carry over.",
      },
      {
        q: "What are extra credits?",
        a: "Credits you buy once, on any plan. They are used after the daily ones run out, and they do not expire. They do not unlock the packs or video of a larger plan.",
      },
      {
        q: "What happens when I run out?",
        a: "New messages stop until the refill. To go on at once, add extra credits or move to a larger plan. Your chats and files stay where they are.",
      },
      {
        q: "Can I stop a paid plan?",
        a: "Yes, in Settings, under Plan and usage. It does not renew, and you keep the plan until the date you have paid for.",
      },
    ],
  },
  {
    id: "files",
    title: "Files and media",
    questions: [
      {
        q: "What can I attach?",
        a: "PDF, Word, Excel and PowerPoint files, pictures, recordings, text and code, up to ten files in one message. Replies about a document name the page they used. You can also add something you made earlier from your library.",
      },
      {
        q: "What happens to a very long paste?",
        a: "It becomes a text file on your message, so the box stays readable. One click puts it back as text.",
      },
      {
        q: "Who can use the pictures I make?",
        a: "You can download and use them. The provider of the model may set its own terms, so check those before commercial use.",
      },
      {
        q: "Can I keep files in my own storage?",
        a: "Yes. Connect your own Cloudinary account in Settings, under File storage. New files then go there instead of to Elixpo.",
      },
    ],
  },
  {
    id: "privacy",
    title: "Privacy and sharing",
    questions: [
      {
        q: "Who can see my chats?",
        a: "Only you, until you make a link. A shared link shows the messages, media and artifacts, but not the files you attached. You can turn it off at any time.",
      },
      {
        q: "What is a temporary chat?",
        a: "A chat that is not listed, uses no memory, and is deleted with its files when you leave.",
      },
      {
        q: "What happens when I publish something?",
        a: "The document or app gets its own address that anyone with the link can open. You can update it or take it back at any time. Search engines list it only if you switch that on.",
      },
      {
        q: "What does it remember about me?",
        a: "Only the facts listed in Settings, under Memory. You can add, delete or turn them off, and choose whether new ones are saved without asking.",
      },
      {
        q: "How do I erase everything?",
        a: "Delete your Elixpo account. Your chats, files and settings here are erased with it.",
      },
    ],
  },
  {
    id: "problems",
    title: "When something goes wrong",
    questions: [
      {
        q: "An answer is wrong. What now?",
        a: "Models make mistakes. Open the sources next to the step that used them, ask again with more detail, or choose a stronger model. Do not rely on it alone for health, money or legal decisions.",
      },
      {
        q: "A model is down.",
        a: "The next model in the pack takes over by itself. The models page shows the health of each one.",
      },
      {
        q: "I paid, but my plan did not change.",
        a: "It can take a minute. Reload Settings, and if the plan is still the old one, write to hello@elixpo.com from the address on your account.",
      },
    ],
  },
];

/** The questions most people have first. Shown on the home page. */
export const FIRST_QUESTIONS: Question[] = [
  HELP[0].questions[1],
  HELP[1].questions[0],
  HELP[1].questions[2],
  HELP[3].questions[0],
  HELP[2].questions[2],
  HELP[0].questions[2],
];

export const faqJsonLd = (questions: Question[]) => ({
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: questions.map(({ q, a }) => ({
    "@type": "Question",
    name: q,
    acceptedAnswer: { "@type": "Answer", text: a },
  })),
});
