"use client";

import { useEffect, useMemo, useState } from "react";
import roster from "@/data/contributors.json";

/**
 * The community's contributors as a slowly turning set of rings: the core team closest to the
 * centre, then everyone else by contributions summed across the Chapter and the four GSoC
 * project repositories. Hovering or focusing a face names it in the centre. The roster is the
 * one @elixpoo refreshes daily (update-contributors.yml); the bundled copy is the fallback.
 * Motion pauses on hover and stops entirely under reduced motion.
 */

const RAW_ROSTER_URL = "https://raw.githubusercontent.com/elixpo/elixpo/main/src/data/contributors.json";

export interface TeamMember { handle: string; name: string; role: string }

interface Roster { contributors: string[]; contributions?: Record<string, number> }

/** Ring radii after the core team ring, in percent of the stage. Everyone is shared out by circumference. */
const RING_RADII = [26.5, 34.5, 42.5, 50];
const RADII_TOTAL = RING_RADII.reduce((sum, radius) => sum + radius, 0);
/** Largest face, in percent of the stage; faces shrink before neighbours can overlap. */
const MAX_FACE = 6;

function shareOut(people: string[]): { members: string[]; face: number }[] {
  let reach = 0;
  let start = 0;
  return RING_RADII.map((radius) => {
    reach += radius;
    const end = Math.round((people.length * reach) / RADII_TOTAL);
    const members = people.slice(start, end);
    start = end;
    return { members, face: Math.min(MAX_FACE, ((2 * Math.PI * radius) / Math.max(members.length, 1)) * 0.8) };
  });
}

/** Where face i of n sits on its ring, in percent of the ring; rings start at different angles. */
function place(i: number, n: number, ring: number): { left: string; top: string } {
  const angle = ((i / n) * 360 + ring * 17 - 90) * (Math.PI / 180);
  return { left: `${50 + 50 * Math.cos(angle)}%`, top: `${50 + 50 * Math.sin(angle)}%` };
}

function Face({ login, count, onShow, team }: { login: string; count?: number; onShow: (who: string) => void; team?: string }) {
  const [broken, setBroken] = useState(false);
  const label = team ? `${team}, core team` : `${login}${count ? `, ${count} contributions` : ""}`;
  return (
    <a
      className="orbit-face"
      href={`https://github.com/${login}`}
      target="_blank"
      rel="noreferrer"
      aria-label={`${label} (GitHub profile)`}
      onMouseEnter={() => onShow(login)}
      onFocus={() => onShow(login)}
    >
      {broken
        ? <span className="orbit-face-fallback" aria-hidden="true">{login[0]}</span>
        // eslint-disable-next-line @next/next/no-img-element
        : <img src={`https://github.com/${login}.png?size=96`} alt="" loading="lazy" width={48} height={48} onError={() => setBroken(true)} />}
    </a>
  );
}

export function CommunityOrbit({ team }: { team: TeamMember[] }) {
  const [data, setData] = useState<Roster>(roster as Roster);
  const [shown, setShown] = useState<string>("");

  useEffect(() => {
    let active = true;
    fetch(RAW_ROSTER_URL, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((next) => {
        if (active && next && Array.isArray(next.contributors) && next.contributors.length) setData(next);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  const teamKeys = useMemo(() => new Set(team.map((m) => m.handle.toLowerCase())), [team]);
  const others = data.contributors.filter((login) => !teamKeys.has(login.toLowerCase()));
  const counts = data.contributions || {};
  const rings = [{ members: team.map((m) => m.handle), face: 8.5 }, ...shareOut(others)];
  const total = others.length + team.length;
  const member = team.find((m) => m.handle.toLowerCase() === shown.toLowerCase());

  return (
    <div className="orbit-layout">
      <div className="orbit-stage" onMouseLeave={() => setShown("")}>
        <div className="orbit-centre" aria-live="polite">
          {shown
            ? <><strong>{member ? member.name : `@${shown}`}</strong><span>{member ? member.role : counts[shown] ? `${counts[shown]} contributions` : "contributor"}</span></>
            : <><strong>{total}</strong><span>people have contributed</span></>}
        </div>
        {rings.map(({ members, face }, index) => members.length > 0 && (
          <div key={index} className={`orbit-ring orbit-ring-${index + 1}`} style={{ "--face": `${face}cqw` } as React.CSSProperties}>
            <ul className="orbit-spin" aria-label={index === 0 ? "Core team" : `Contributors, ring ${index}`}>
              {members.map((login, i) => (
                <li key={login} style={place(i, members.length, index)}>
                  <div className="orbit-upright">
                    <Face login={login} count={counts[login]} onShow={setShown} team={index === 0 ? team[i]?.name : undefined} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
