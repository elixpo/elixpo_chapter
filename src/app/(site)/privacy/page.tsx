import type { Metadata } from "next";

export const metadata: Metadata = { title: "Privacy", description: "What Elixpo Chat stores and who processes it." };

export default function Page() {
  return (
    <>
      <header className="page-head">
        <h1>What we keep, and why.</h1>
      </header>
      <div className="page-body prose">
        <h2>What is stored</h2>
        <ul>
          <li>Your name, email address and picture from your Elixpo account.</li>
          <li>Your chats, projects, artifacts, memories and instructions.</li>
          <li>Files you attach and media you make.</li>
          <li>Which kind of request you made, its model and its credit cost, for your allowance.</li>
          <li>Your plan and its end date. Card details go to the payment provider and never reach this app.</li>
        </ul>
        <h2>Who processes it</h2>
        <ul>
          <li>Cloudflare hosts the app, the database and your files.</li>
          <li>
            Pollinations receives the messages, files and prompts needed to answer you, and passes them to the provider
            of the chosen model.
          </li>
          <li>Pages the agent opens on the web see a request from our server, not from your device.</li>
          <li>Elixpo Accounts, Pay and Mails handle sign-in, payments and service emails.</li>
          <li>
            If you use the weather page, Open-Meteo receives the city you search for, or your approximate location.
          </li>
        </ul>
        <h2>Recordings</h2>
        <p>Dictation is sent for transcription and is not stored by this app. The text goes into the message box.</p>
        <h2>Sharing</h2>
        <p>
          Chats are private until you create a link. A shared chat shows its messages, generated media and artifacts to
          anyone with the link. Files you attached are not shown. You can stop sharing at any time.
        </p>
        <h2>Removing your data</h2>
        <p>
          Delete a chat, file, project or memory in the app at any time. If you delete your Elixpo account, your chats,
          files and settings here are erased too. Files in your own Cloudinary stay there.
        </p>
        <h2>Cookies</h2>
        <p>One cookie keeps you signed in. There are no advertising cookies.</p>
      </div>
    </>
  );
}
