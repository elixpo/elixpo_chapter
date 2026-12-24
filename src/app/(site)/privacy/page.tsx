import { Lumi } from "@/components/ui/scene";
import { pageMetadata, TERMS_URL } from "@/lib/site";

export const metadata = pageMetadata(
  "/privacy",
  "Privacy",
  "What Elixpo Chat stores, who processes it and how to erase it.",
);

const SECTIONS = [
  ["stored", "What is stored"],
  ["processors", "Who processes it"],
  ["temporary", "Temporary chats"],
  ["recordings", "Recordings"],
  ["connected", "Connected apps"],
  ["sharing", "Sharing"],
  ["removing", "Removing your data"],
  ["cookies", "Cookies"],
];

export default function Page() {
  return (
    <>
      <header className="page-head">
        <Lumi pose="detective" />
        <h1>What we keep, and why.</h1>
        <p>Your chats are private, there are no advertising cookies, and you can erase everything yourself.</p>
      </header>
      <div className="page-body with-aside">
        <nav className="page-aside" aria-label="On this page">
          {SECTIONS.map(([id, title]) => (
            <a key={id} href={`#${id}`}>
              {title}
            </a>
          ))}
          <a href={TERMS_URL}>Terms of use</a>
        </nav>
        <div className="prose">
          <h2 id="stored">What is stored</h2>
          <ul>
            <li>Your name, email address and picture from your Elixpo account.</li>
            <li>Your chats, projects, artifacts, memories and instructions.</li>
            <li>
              Files you attach and media you make, with the text read from documents so that replies can cite a page.
            </li>
            <li>Your skills, scheduled tasks and code sessions, with the changes made in them.</li>
            <li>Which kind of request you made, its model and its credit cost, for your allowance.</li>
            <li>Your plan and its end date. Card details go to the payment provider and never reach this app.</li>
          </ul>
          <h2 id="processors">Who processes it</h2>
          <ul>
            <li>Cloudflare hosts the app, the database and your files.</li>
            <li>
              Pollinations receives the messages, files and prompts needed to answer you, and passes them to the
              provider of the chosen model.
            </li>
            <li>Pages the agent opens on the web see a request from our server, not from your device.</li>
            <li>
              When a reply runs Python, or you start a code session, the files needed for it are copied into a rented
              Linux sandbox run by E2B. Python has no internet there. The sandbox is deleted soon after the chat or
              session is.
            </li>
            <li>Elixpo Accounts, Pay and Mails handle sign-in, payments and service emails.</li>
            <li>
              The weather page sends Open-Meteo a city: the one you search for, or one near you guessed from your time
              zone. If you press the location button, it sends your approximate location instead.
            </li>
          </ul>
          <h2 id="temporary">Temporary chats</h2>
          <p>
            A temporary chat is not listed or searchable, and uses no memory. The chat and its files are deleted when
            you leave it, or a day after the last message at the latest. Only what it cost is kept, for your allowance.
          </p>
          <h2 id="recordings">Recordings</h2>
          <p>Dictation is sent for transcription and is not stored by this app. The text goes into the message box.</p>
          <p>
            During a voice call, your microphone is sent to the voice model until you end the call. The sound is not
            stored by this app. What was said is saved as text in your chats.
          </p>
          <h2 id="connected">Connected apps</h2>
          <p>
            When you connect an app, its key is stored encrypted. While you chat, what the app returns is sent to the
            model that answers you. A connected LixSketch canvas includes the key that opens that canvas. Disconnecting
            an app deletes its key here at once.
          </p>
          <p>
            A GitHub token you add for code sessions is stored encrypted too. It is used by our server only and never
            enters a sandbox. Disconnecting deletes it.
          </p>
          <h2 id="sharing">Sharing</h2>
          <p>
            Chats are private until you create a link. A shared chat shows its messages, generated media and artifacts
            to anyone with the link. Files you attached are not shown. You can stop sharing at any time.
          </p>
          <p>
            A document or app you publish has its own public address until you take it back. We count how often it is
            opened and do not track who opened it. Visitors can report it.
          </p>
          <h2 id="removing">Removing your data</h2>
          <p>
            Delete a chat, file, project or memory in the app at any time. If you delete your Elixpo account, your
            chats, files and settings here are erased too. Files in your own Cloudinary stay there.
          </p>
          <h2 id="cookies">Cookies</h2>
          <p>One cookie keeps you signed in. There are no advertising cookies.</p>
        </div>
      </div>
    </>
  );
}
