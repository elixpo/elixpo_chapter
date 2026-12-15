import { describe, expect, it } from "vitest";
import { isDisposableEmail, normalizeEmail } from "../email-address";

describe("normalizeEmail", () => {
    it("lower-cases and trims so look-alike addresses collide", () => {
        expect(normalizeEmail("  AyushBhatt633@Gmail.com ")).toBe(
            "ayushbhatt633@gmail.com",
        );
        expect(normalizeEmail("Ayushbhatt633@gmail.COM")).toBe(
            normalizeEmail("ayushbhatt633@gmail.com"),
        );
    });

    it("handles missing input", () => {
        expect(normalizeEmail(undefined)).toBe("");
        expect(normalizeEmail(null)).toBe("");
    });
});

describe("isDisposableEmail", () => {
    it("flags throwaway inboxes, including the incident's", () => {
        expect(isDisposableEmail("pt3449lgu491p@euploading.com")).toBe(true);
        expect(isDisposableEmail("x@MAILINATOR.com")).toBe(true);
        expect(isDisposableEmail("x@inbox.yopmail.com")).toBe(true);
    });

    it("allows ordinary providers", () => {
        expect(isDisposableEmail("someone@gmail.com")).toBe(false);
        expect(isDisposableEmail("someone@notmailinator.com")).toBe(false);
    });
});
