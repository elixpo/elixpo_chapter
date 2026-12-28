import { getPersonContent } from "@/lib/content";
import { buildMemberMetadata } from "@/lib/seo";
import PageHero from "@/components/PageHero";
import PortfolioDataGraphic from "@/components/PortfolioDataGraphic";
import ContactBanner from "@/components/ContactBanner";
import ComingSoon from "@/components/ComingSoon";
import MemberSectionJsonLd from "@/components/MemberSectionJsonLd";

<<<<<<< HEAD
function safeGet(person, file) {
  try {
    return getPersonContent(person, file);
  } catch {
    return null;
  }
}

export async function generateMetadata({ params }) {
  const { person } = await params;
  return buildMemberMetadata({ person, section: "talks" });
}

function TalkCard({ talk }) {
  const upcoming = talk.status === "upcoming";
  const Title = (
    <h3 className="talkTitle font-extrabold text-[#1B1B19] text-base sm:text-lg md:text-xl leading-snug tracking-[0.5px]">
      <span className={talk.link ? "underline decoration-[#888] decoration-1 underline-offset-4 group-hover:decoration-[#B63B12]" : ""}>
        {talk.title}
      </span>
      {talk.venue && (
        <span className="talkVenue font-semibold text-[#B63B12] text-sm sm:text-base"> | {talk.venue}</span>
      )}
    </h3>
  );

  const inner = (
    <>
      <span
        className={
          "talkPill fontNav self-start uppercase tracking-[1px] text-[0.6rem] sm:text-xs px-3 py-1 rounded-full " +
          (upcoming ? "bg-[#B63B12] text-[#ffe]" : "bg-[#1B1B19] text-[#E2D9C8]")
        }
      >
        {talk.status === "withdrawn" ? "Withdrawn" : upcoming ? "Upcoming" : "Past"}
      </span>
      {Title}
      <div className="talkMeta flex flex-col gap-1 mt-1">
        <span className="flex items-center gap-2 text-[#444] text-sm sm:text-base">
          <ion-icon name="calendar-outline" />
          {talk.date}
        </span>
        {talk.location && (
          <span className="flex items-center gap-2 text-[#444] text-sm sm:text-base">
            <ion-icon name="location-outline" />
            {talk.location}
          </span>
        )}
      </div>
    </>
  );

  const cardClass =
    "talkCard group flex flex-col gap-3 border-2 rounded-[16px] p-5 sm:p-6 transition-all duration-300 " +
    (upcoming
      ? "border-[#B63B12]/40 bg-[#B63B12]/[0.06] hover:bg-[#B63B12]/[0.12]"
      : "border-[#222]/20 bg-[#E2D9C8]/40 hover:bg-[#E2D9C8]/70");

  return talk.link ? (
    <a href={talk.link} target="_blank" rel="noopener noreferrer" className={cardClass + " cursor-pointer hover:scale-[1.01]"}>
      {inner}
    </a>
  ) : (
    <div className={cardClass}>{inner}</div>
  );
}

function TalkGroup({ label, accent, talks }) {
  if (talks.length === 0) return null;
  return (
    <section className="talkGroup mt-8 sm:mt-12 px-3 sm:px-6 md:px-10">
      <div className="flex items-center gap-3 mb-5 sm:mb-6">
        <span className={"h-3 w-3 rounded-full " + (accent ? "bg-[#B63B12]" : "bg-[#888]")} />
        <h2 className="font-[Canopee,serif] text-[#1B1B19] text-2xl sm:text-3xl md:text-[2.4em] tracking-[1px]">
          {label}
        </h2>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-5 sm:gap-6">
        {talks.map((talk, i) => (
          <TalkCard key={i} talk={talk} />
        ))}
      </div>
    </section>
  );
}
=======
const safeGet = (person, file) => { try { return getPersonContent(person, file); } catch { return null; } };
export async function generateMetadata({ params }) { const { person } = await params; return buildMemberMetadata({ person, section: "talks" }); }
>>>>>>> origin/main

export default async function TalksPage({ params }) {
  const { person } = await params;
  const data = safeGet(person, "talks");
  if (!data?.sessions?.length) return <><ComingSoon title="Talks Coming Soon" /><ContactBanner person={person} /></>;
  const upcoming = data.sessions.filter((talk) => talk.status === "upcoming").length;
  const delivered = data.sessions.length - upcoming;
  return <>
    <MemberSectionJsonLd person={person} section="talks" />
    <PageHero person={person} section="talks" imageAlt={`Public speaking archive for ${person}`} eyebrow="Technical communication" title="Lessons shared after" italic="the work exists." description={data.description} facts={[{ value: data.sessions.length, label: "recorded sessions" }, { value: upcoming, label: "upcoming" }]} />
    <PortfolioDataGraphic eyebrow="Session record" title="From prepared ideas to delivered sessions." description="A direct split between completed public sessions and the talks still ahead." items={[{ label: "Delivered", value: delivered }, { label: "Upcoming", value: upcoming }]} />
    <section className="portfolio-section talk-directory">
      <div className="talk-list">{data.sessions.map((talk, index) => {
        const body = <><span>{String(index + 1).padStart(2, "0")}</span><div><p className="portfolio-eyebrow">{talk.status === "upcoming" ? "Upcoming" : "Delivered"} / {talk.date}</p><h2>{talk.title}</h2><p>{[talk.venue, talk.location].filter(Boolean).join(" · ")}</p></div><b>{talk.link ? "View session ↗" : "Public record"}</b></>;
        return talk.link ? <a key={`${talk.title}-${talk.date}`} href={talk.link} target="_blank" rel="noreferrer">{body}</a> : <article key={`${talk.title}-${talk.date}`}>{body}</article>;
      })}</div>
    </section>
    <ContactBanner person={person} />
  </>;
}
