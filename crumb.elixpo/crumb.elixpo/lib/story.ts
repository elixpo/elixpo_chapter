/**
 * The site reads as one story. Each page is a chapter, and every page ends
 * by pointing to the next one, so a visitor who isn't a developer can follow
 * along from "what is this?" to "how do I help?".
 */
export interface Chapter {
  href: string
  number: number
  title: string
  /** One plain sentence: what this chapter is about. */
  hook: string
  /** The everyday comparison used on the page. */
  metaphor: string
}

export const CHAPTERS: Chapter[] = [
  { href: '/', number: 1, title: 'Meet Crumb', hook: 'A terminal that understands plain English, and still runs your commands as they are.', metaphor: 'A capable assistant sitting next to your keyboard.' },
  { href: '/features', number: 2, title: 'What it can do', hook: 'Read your project, run the steps, check the result, and ask before anything risky.', metaphor: 'An assistant who always says what they are about to do.' },
  { href: '/skills', number: 3, title: 'Teach it skills', hook: 'Skills are written instructions for a job, so the agent does it your way every time.', metaphor: 'Recipes in a kitchen.' },
  { href: '/plugins', number: 4, title: 'Give it tools', hook: 'Plugins let the agent reach other programs and services, only through doors you open.', metaphor: 'Tools on the kitchen counter.' },
  { href: '/connect', number: 5, title: 'Connect its brain', hook: 'Connect the AI models, other coding agents and your apps, all in one place. No keys to copy.', metaphor: 'Plugging the assistant in.' },
  { href: '/contribute', number: 6, title: 'Make it better', hook: 'Describe a workflow, report a problem, improve a page. Most help needs no code at all.', metaphor: 'Joining the people who build it.' },
]

export function chapterFor(href: string): Chapter | undefined {
  return CHAPTERS.find(chapter => chapter.href === href)
}

export function nextChapter(href: string): Chapter | undefined {
  const index = CHAPTERS.findIndex(chapter => chapter.href === href)
  return index >= 0 ? CHAPTERS[index + 1] : undefined
}
