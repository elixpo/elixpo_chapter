/** The set of drawn poses in public/lumi. */
export type Pose =
  | "book"
  | "camera"
  | "compass"
  | "detective"
  | "easel"
  | "gear"
  | "gift"
  | "hello"
  | "idea"
  | "laptop"
  | "lost"
  | "mail"
  | "map"
  | "mic"
  | "nap"
  | "ninja"
  | "plane"
  | "puzzle"
  | "rain"
  | "telescope"
  | "terminal"
  | "wizard";

/** Lumi is decoration here, so screen readers skip the picture. */
export function Lumi({ pose, className = "" }: { pose: Pose; className?: string }) {
  return <img className={`lumi ${className}`} src={`/lumi/${pose}.webp`} alt="" draggable={false} />;
}

/** Lumi with a line to say, for the end of a page. */
export function LumiSays({ pose, children }: { pose: Pose; children: React.ReactNode }) {
  return (
    <aside className="lumi-says" aria-label="A note from Lumi">
      <Lumi pose={pose} />
      <p>{children}</p>
    </aside>
  );
}

/** Pieces of work drifting behind a page. Place it first inside an element with the class "has-scene". */
export function Scene() {
  return (
    <div className="scene">
      <div>
        <svg aria-hidden="true" className="float float-doc" viewBox="0 0 120 150">
          <rect className="sheet" x="1" y="1" width="118" height="148" rx="14" />
          <rect className="ink" x="18" y="22" width="56" height="9" rx="4.5" />
          <path className="lines" d="M18 50h84M18 66h84M18 82h62M18 106h84M18 122h44" />
        </svg>
        <svg aria-hidden="true" className="float float-code" viewBox="0 0 170 116">
          <rect className="sheet" x="1" y="1" width="168" height="114" rx="14" />
          <circle className="orange" cx="18" cy="17" r="4" />
          <circle className="yellow" cx="31" cy="17" r="4" />
          <circle className="green" cx="44" cy="17" r="4" />
          <path className="lines blue" d="M18 42h34M34 78h50" />
          <path className="lines" d="M62 42h58M34 60h84M18 96h22" />
        </svg>
        <svg aria-hidden="true" className="float float-picture" viewBox="0 0 150 120">
          <rect className="sheet" x="1" y="1" width="148" height="118" rx="14" />
          <rect className="sky" x="11" y="11" width="128" height="98" rx="8" />
          <circle className="yellow" cx="108" cy="38" r="12" />
          <path className="green" d="M11 92l36-38 26 26 18-16 48 40v-3a8 8 0 0 1-8 8H19a8 8 0 0 1-8-8z" />
        </svg>
        <svg aria-hidden="true" className="float float-chart" viewBox="0 0 140 110">
          <rect className="sheet" x="1" y="1" width="138" height="108" rx="14" />
          <rect className="blue" x="20" y="58" width="18" height="34" rx="4" />
          <rect className="yellow" x="47" y="40" width="18" height="52" rx="4" />
          <rect className="orange" x="74" y="50" width="18" height="42" rx="4" />
          <rect className="green" x="101" y="22" width="18" height="70" rx="4" />
        </svg>
        <svg aria-hidden="true" className="float float-sound" viewBox="0 0 170 56">
          <rect className="sheet" x="1" y="1" width="168" height="54" rx="27" />
          <circle className="blue" cx="28" cy="28" r="15" />
          <path className="play" d="M24 21l11 7-11 7z" />
          <path className="lines" d="M58 23v10M70 16v24M82 21v14M94 12v32M106 19v18M118 23v10M130 15v26M142 24v8" />
        </svg>
        <svg aria-hidden="true" className="float float-chat" viewBox="0 0 130 84">
          <path
            className="sheet"
            d="M17 1h96a16 16 0 0 1 16 16v32a16 16 0 0 1-16 16H46L26 82V65h-9A16 16 0 0 1 1 49V17A16 16 0 0 1 17 1z"
          />
          <circle className="orange" cx="42" cy="33" r="6" />
          <circle className="yellow" cx="65" cy="33" r="6" />
          <circle className="green" cx="88" cy="33" r="6" />
        </svg>
      </div>
    </div>
  );
}
