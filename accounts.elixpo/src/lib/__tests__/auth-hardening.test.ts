import { describe, expect, it } from "vitest";
import {
    FIRST_PARTY_CLIENT_ID,
    tokenIneligibility,
} from "../account-eligibility";
import { getClientIp } from "../client-ip";

describe("tokenIneligibility", () => {
    const verified = { is_active: 1, email_verified: 1 };

    it("allows a verified, active user for any client", () => {
        expect(tokenIneligibility(verified, "cli_abc")).toBeNull();
        expect(tokenIneligibility(verified, null)).toBeNull();
    });

    it("rejects unverified users for third-party clients", () => {
        expect(
            tokenIneligibility({ is_active: 1, email_verified: 0 }, "cli_abc"),
        ).toMatch(/not been verified/);
        expect(
            tokenIneligibility({ is_active: 1, email_verified: 0 }, null),
        ).toMatch(/not been verified/);
    });

    it("lets unverified users keep the first-party session", () => {
        expect(
            tokenIneligibility(
                { is_active: 1, email_verified: 0 },
                FIRST_PARTY_CLIENT_ID,
            ),
        ).toBeNull();
    });

    it("rejects disabled accounts everywhere", () => {
        const disabled = { is_active: 0, email_verified: 1 };
        expect(tokenIneligibility(disabled, "cli_abc")).toMatch(/disabled/);
        expect(tokenIneligibility(disabled, FIRST_PARTY_CLIENT_ID)).toMatch(
            /disabled/,
        );
    });

    it("rejects a missing user", () => {
        expect(tokenIneligibility(null, "cli_abc")).toBe("User not found");
    });
});

describe("getClientIp", () => {
    it("prefers CF-Connecting-IP over a client-supplied X-Forwarded-For", () => {
        const headers = new Headers({
            "cf-connecting-ip": "203.0.113.9",
            "x-forwarded-for": "1.2.3.4, 203.0.113.9",
        });
        expect(getClientIp(headers)).toBe("203.0.113.9");
    });

    it("ignores X-Forwarded-For in production", () => {
        const previous = process.env.NODE_ENV;
        (process.env as Record<string, string>).NODE_ENV = "production";
        try {
            const headers = new Headers({ "x-forwarded-for": "1.2.3.4" });
            expect(getClientIp(headers)).toBe("unknown");
        } finally {
            (process.env as Record<string, string>).NODE_ENV = previous;
        }
    });
});
