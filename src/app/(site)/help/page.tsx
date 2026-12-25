import { Bug, MessagesSquare, ShieldAlert } from "lucide-react";
import { JsonLd, Questions } from "@/components/site/parts";
import { Lumi } from "@/components/ui/scene";
import { DISCORD_URL, faqJsonLd, HELP, pageMetadata, REPO_URL } from "@/lib/site";

export const metadata = pageMetadata(
  "/help",
  "Help",
  "Answers about credits, plans, files, privacy and problems in Elixpo Chat, and how to reach the team.",
);

const CONTACT = [
  {
    icon: MessagesSquare,
    title: "Ask other people",
    text: "The Discord server is the quickest place for a question.",
    action: "Open Discord",
    href: DISCORD_URL,
  },
  {
    icon: Bug,
    title: "Report a problem",
    text: "Say what you did, what you expected and what happened.",
    action: "Open an issue",
    href: `${REPO_URL}/issues/new`,
  },
  {
    icon: ShieldAlert,
    title: "Report a security problem",
    text: "Use the private form, not a public issue.",
    action: "Open the private form",
    href: `${REPO_URL}/security/advisories/new`,
  },
];

export default function Page() {
  return (
    <>
      <JsonLd data={faqJsonLd(HELP.flatMap((group) => group.questions))} />
      <header className="page-head">
        <Lumi pose="book" />
        <h1>Help</h1>
        <p>
          For anything about your account or a payment, write to <a href="mailto:hello@elixpo.com">hello@elixpo.com</a>.
        </p>
      </header>
      <div className="page-body with-aside">
        <nav className="page-aside" aria-label="On this page">
          {HELP.map(({ id, title }) => (
            <a key={id} href={`#${id}`}>
              {title}
            </a>
          ))}
          <a href="#contact">Contact</a>
        </nav>
        <div>
          {HELP.map(({ id, title, questions }) => (
            <section className="help-group" id={id} key={id}>
              <h2>{title}</h2>
              <Questions items={questions} />
            </section>
          ))}
          <section className="help-group" id="contact">
            <h2>Contact</h2>
            <div className="feature-list">
              {CONTACT.map(({ icon: Icon, title, text, action, href }) => (
                <article className="info-card" key={title}>
                  <span className="project-icon">
                    <Icon size={19} />
                  </span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                  <a className="btn btn-small" href={href}>
                    {action}
                  </a>
                </article>
              ))}
            </div>
          </section>
        </div>
      </div>
    </>
  );
}
