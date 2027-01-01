import { getMemberImagePath, getPersonContent, getValidPersons } from "@/lib/content";
import { buildMemberMetadata } from "@/lib/seo";
import MemberHeader from "@/components/MemberHeader";
import Footer from "@/components/Footer";
import { MemberBirthday } from "@/components/BirthdayCelebration";

export const dynamicParams = false;

export async function generateStaticParams() {
  return getValidPersons().map((person) => ({ person }));
}

export async function generateMetadata({ params }) {
  const { person } = await params;
  return buildMemberMetadata({ person });
}

export default async function PersonLayout({ children, params }) {
  const { person } = await params;
  const profile = getPersonContent(person, "profile");
  const about = getPersonContent(person, "about");

  return (
    <div className="portfolio-site">
      <MemberHeader person={person} profile={profile} image={about.intro?.portraitImage} />
      <main className="portfolio-main">
        <MemberBirthday person={person} profile={profile} />
        {children}
      </main>
      <Footer profile={profile} person={person} />
    </div>
  );
}

