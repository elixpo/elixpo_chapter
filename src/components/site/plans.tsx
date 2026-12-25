"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CREDIT_PACKS, PLANS, type PlanId } from "@/lib/billing/plans";
import { ApiError, api, message } from "@/lib/client";

type Currency = "usd" | "inr";
const inIndia = () => /Calcutta|Kolkata/.test(Intl.DateTimeFormat().resolvedOptions().timeZone);
const money = (amount: number, currency: Currency) =>
  new Intl.NumberFormat(currency === "inr" ? "en-IN" : "en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: amount % 1 ? 2 : 0,
  }).format(amount);

/** Goes to the hosted checkout. Returns only if that failed. */
async function checkout(body: { tier: string; currency: string; interval?: string }) {
  try {
    window.location.href = (await api<{ url: string }>("/api/billing/checkout", { body })).url;
    await new Promise(() => {});
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) window.location.href = "/api/auth/login?next=/pricing";
    else toast.error(message(error));
  }
}

/** Extra credits, bought once. */
export function CreditPacks() {
  const [currency, setCurrency] = useState<Currency>("usd");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (inIndia()) setCurrency("inr");
  }, []);
  return (
    <div className="credit-packs">
      {CREDIT_PACKS.map((pack) => (
        <button
          type="button"
          key={pack.id}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await checkout({ tier: pack.id, currency: currency.toUpperCase() });
            setBusy(false);
          }}
        >
          <strong>{pack.credits.toLocaleString("en")}</strong>
          <span>credits</span>
          <b>{money(pack.price[currency], currency)}</b>
        </button>
      ))}
    </div>
  );
}

export function Plans() {
  const [currency, setCurrency] = useState<Currency>("usd");
  const [interval, setInterval] = useState<"month" | "year">("month");
  const [current, setCurrent] = useState<PlanId | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (inIndia()) setCurrency("inr");
    api<{ user: { plan: PlanId } | null }>("/api/auth/me")
      .then(({ user }) => setCurrent(user?.plan ?? null))
      .catch(() => {});
  }, []);

  const buy = async (tier: PlanId) => {
    setBusy(true);
    await checkout({ tier, currency: currency.toUpperCase(), interval });
    setBusy(false);
  };
  const format = (amount: number) => money(amount, currency);

  return (
    <>
      <div className="toolbar">
        <div className="segmented" role="group" aria-label="Billing period">
          <button type="button" aria-pressed={interval === "month"} onClick={() => setInterval("month")}>
            Monthly
          </button>
          <button type="button" aria-pressed={interval === "year"} onClick={() => setInterval("year")}>
            Yearly
          </button>
        </div>
        <div className="segmented" role="group" aria-label="Currency">
          <button type="button" aria-pressed={currency === "usd"} onClick={() => setCurrency("usd")}>
            USD
          </button>
          <button type="button" aria-pressed={currency === "inr"} onClick={() => setCurrency("inr")}>
            INR
          </button>
        </div>
      </div>
      <div className="plans">
        {Object.values(PLANS).map((plan) => {
          const amount = plan.price[currency][interval];
          return (
            <article className={`plan ${plan.id === "pro" ? "plan-main" : ""}`} key={plan.id}>
              <h2>{plan.name}</h2>
              <p className="muted">{plan.summary}</p>
              <p className="plan-price">
                {format(interval === "year" ? Math.round((amount / 12) * 100) / 100 : amount)} <small>a month</small>
              </p>
              <p className="meta">
                {amount === 0
                  ? "No card needed"
                  : interval === "year"
                    ? `${format(amount)} billed once a year`
                    : "Billed monthly"}
              </p>
              <ul>
                {plan.features.map((feature) => (
                  <li key={feature}>{feature}</li>
                ))}
              </ul>
              {current === plan.id ? (
                <button type="button" className="btn" disabled>
                  Your plan
                </button>
              ) : plan.id === "free" ? (
                <Link className="btn" href={current ? "/settings" : "/chat/new"}>
                  {current ? "Manage plan" : "Start free"}
                </Link>
              ) : (
                <button
                  type="button"
                  className={`btn ${plan.id === "pro" ? "btn-dark" : ""}`}
                  disabled={busy}
                  onClick={() => buy(plan.id)}
                >
                  Choose {plan.name}
                </button>
              )}
            </article>
          );
        })}
      </div>
    </>
  );
}
