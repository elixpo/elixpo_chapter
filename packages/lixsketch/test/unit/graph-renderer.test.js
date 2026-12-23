import { afterEach, describe, expect, it, vi } from "vitest";

import {
    GRAPH_COLORS,
    renderGraphPreviewSVG,
    renderGraphSVG,
} from "../../src/core/GraphRenderer.js";

function elements(svg, tag) {
    return [...svg.matchAll(new RegExp(`<${tag}\\b([^>]*)>`, "g"))].map(
        (match) =>
            Object.fromEntries(
                [...match[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(
                    (attribute) => [attribute[1], attribute[2]],
                ),
            ),
    );
}

describe("GraphRenderer", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("renders a single SVG with default 600x400 dimensions and matching viewBox", () => {
        const svg = renderGraphSVG([{ expression: "x^2" }]);

        expect(svg.match(/<svg\b/g)).toHaveLength(1);
        expect(svg).toMatch(
            /^<svg\b[^>]*width="600"[^>]*height="400"[^>]*viewBox="0 0 600 400"/,
        );
        expect(svg.endsWith("</svg>")).toBe(true);
        expect(svg).toContain("<path ");
    });

    it("renderGraphPreviewSVG uses 520x380 dimensions and matching viewBox", () => {
        const svg = renderGraphPreviewSVG([{ expression: "sin(x)" }]);

        expect(svg.match(/<svg\b/g)).toHaveLength(1);
        expect(svg).toContain('width="520"');
        expect(svg).toContain('height="380"');
        expect(svg).toContain('viewBox="0 0 520 380"');
    });

    it("omits grid lines when showGrid is false while keeping tick labels and axes", () => {
        const withGrid = renderGraphSVG([{ expression: "x" }], {
            showGrid: true,
        });
        const withoutGrid = renderGraphSVG([{ expression: "x" }], {
            showGrid: false,
        });

        const linesWithGrid = elements(withGrid, "line");
        const axes = elements(withoutGrid, "line");
        expect(linesWithGrid).toHaveLength(24);
        expect(axes).toHaveLength(2);
        expect(axes).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    x1: "312.5",
                    x2: "312.5",
                    y1: "20",
                    y2: "365",
                }),
                expect.objectContaining({
                    x1: "45",
                    x2: "580",
                    y1: "192.5",
                    y2: "192.5",
                }),
            ]),
        );
        for (const axis of axes) expect(linesWithGrid).toContainEqual(axis);
        expect(withoutGrid).toContain(">0</text>");
        expect(withoutGrid).toContain(">-10</text>");
        expect(withoutGrid).toContain(">10</text>");

        const withoutAxesOrGrid = renderGraphSVG([], {
            showGrid: false,
            xMin: 1,
            xMax: 5,
            yMin: 1,
            yMax: 5,
        });
        expect(elements(withoutAxesOrGrid, "line")).toHaveLength(0);
        expect(elements(withoutAxesOrGrid, "text").length).toBeGreaterThan(0);
    });

    it("renders tick labels for the default range including 0 without float noise", () => {
        const svg = renderGraphSVG([{ expression: "x" }]);
        const tickLabels = [
            ...svg.matchAll(/font-size="10"[^>]*>([^<]+)<\/text>/g),
        ].map((m) => m[1]);

        expect(tickLabels).toContain("0");
        expect(
            tickLabels.filter((l) => l === "0").length,
        ).toBeGreaterThanOrEqual(2);
        for (const label of tickLabels) {
            expect(label).not.toMatch(/\d+\.\d{4,}/);
            expect(label).not.toBe("-0");
        }
    });

    it("does not produce float noise on fractional tick steps like [-0.5, 0.5]", () => {
        const svg = renderGraphSVG([{ expression: "x" }], {
            xMin: -0.5,
            xMax: 0.5,
            yMin: -0.5,
            yMax: 0.5,
        });
        const tickLabels = [
            ...svg.matchAll(/font-size="10"[^>]*>([^<]+)<\/text>/g),
        ].map((m) => m[1]);

        expect(tickLabels).toContain("0");
        expect(tickLabels).toContain("0.3");
        expect(svg).not.toContain("0.30000000000000004");
    });

    it.each([
        { xMin: 5, xMax: 5, yMin: -10, yMax: 10 },
        { xMin: -10, xMax: 10, yMin: 3, yMax: 3 },
        { xMin: 0, xMax: 0, yMin: 0, yMax: 0 },
    ])(
        "handles degenerate range %o without throwing or emitting NaN/Infinity",
        (settings) => {
            let svg;
            expect(() => {
                svg = renderGraphSVG([{ expression: "x + 1" }], settings);
            }).not.toThrow();

            expect(svg).not.toContain("NaN");
            expect(svg).not.toContain("Infinity");
        },
    );

    it('escapes <, >, & and " in equation legend text', () => {
        const expr = 'x < 1 & x > 0 "test"';
        const svg = renderGraphSVG([{ expression: expr }]);

        expect(svg).toContain("x &lt; 1 &amp; x &gt; 0 &quot;test&quot;");
        expect(svg).not.toContain(expr);
    });

    it("does not throw on unparseable or empty equations", () => {
        expect(() => {
            const svg = renderGraphSVG([
                { expression: "not a valid math expr ???" },
                { expression: "   " },
                { expression: "" },
            ]);
            expect(svg).toMatch(/^<svg\b/);
        }).not.toThrow();
    });

    it("cycles GRAPH_COLORS when equation color is omitted", () => {
        const equations = Array.from(
            { length: GRAPH_COLORS.length + 1 },
            (_, i) => ({
                expression: `x + ${i}`,
            }),
        );
        const svg = renderGraphSVG(equations);

        const paths = elements(svg, "path");
        expect(paths).toHaveLength(equations.length);
        expect(paths.map((path) => path.stroke)).toEqual([
            ...GRAPH_COLORS,
            GRAPH_COLORS[0],
        ]);
    });

    it("uses an explicit equation color for the curve and legend", () => {
        const svg = renderGraphSVG([{ expression: "x", color: "#123456" }]);

        expect(elements(svg, "path")).toHaveLength(1);
        expect(elements(svg, "path")[0].stroke).toBe("#123456");
        expect(elements(svg, "circle")[0].fill).toBe("#123456");
        expect(svg).toMatch(/<text[^>]*fill="#123456"[^>]*>x<\/text>/);
    });

    it("renders grid and axes without curves or a legend for empty equations", () => {
        const svg = renderGraphSVG([]);

        expect(svg).toMatch(/^<svg\b/);
        expect(elements(svg, "path")).toHaveLength(0);
        expect(elements(svg, "circle")).toHaveLength(0);
        expect(elements(svg, "line")).toHaveLength(24);
        expect(svg).toContain(">0</text>");
        expect(svg).not.toMatch(/NaN|Infinity/);
    });

    it("starts a separate subpath after an invalid interval between valid samples", () => {
        const svg = renderGraphSVG([{ expression: "sqrt(x^2 - 1)" }], {
            xMin: -2,
            xMax: 2,
            yMin: -2,
            yMax: 2,
            width: 465,
        });
        const paths = elements(svg, "path");
        expect(paths).toHaveLength(1);
        const commands = [
            ...paths[0].d.matchAll(/([ML]) ([\d.-]+) ([\d.-]+)/g),
        ];
        const starts = commands.filter((command) => command[1] === "M");

        expect(starts).toHaveLength(2);
        expect(Number(starts[0][2])).toBe(45);
        expect(Number(starts[1][2])).toBe(345);
        expect(Number(commands.at(-1)[2])).toBe(445);
        // Plot width is 400: the invalid domain (-1, 1) maps to (145, 345).
        expect(
            commands.some(
                (command) => command[1] === "L" && Number(command[2]) === 145,
            ),
        ).toBe(true);
        for (const command of commands) {
            const x = Number(command[2]);
            expect(x <= 145 || x >= 345).toBe(true);
        }
        expect(svg).not.toMatch(/NaN|Infinity/);
    });

    it.each([
        ["theme-light", "#fbfaf6", "#ffffff", "#62627a"],
        ["theme-dark", "#0d1117", "#111822", "#8b949e"],
    ])(
        "uses %s colors for the background and tick labels",
        (theme, outerBg, plotBg, tickLabel) => {
            vi.stubGlobal("document", {
                body: { classList: { contains: (name) => name === theme } },
                documentElement: { classList: { contains: () => false } },
            });
            const svg = renderGraphSVG([]);

            expect(elements(svg, "rect")[1].fill).toBe(outerBg);
            expect(elements(svg, "rect")[2].fill).toBe(plotBg);
            const labels = elements(svg, "text");
            expect(labels.length).toBeGreaterThan(0);
            for (const label of labels) expect(label.fill).toBe(tickLabel);
        },
    );

    it("clips the curves using the clipPath defined in the same SVG", () => {
        const svg = renderGraphSVG([{ expression: "x^2" }]);
        const clipPaths = elements(svg, "clipPath");
        expect(clipPaths).toHaveLength(1);
        expect(clipPaths[0].id).toBeTruthy();
        expect(elements(svg, "g")).toEqual([
            expect.objectContaining({
                "clip-path": `url(#${clipPaths[0].id})`,
            }),
        ]);
        expect(svg).toMatch(/<g\b[^>]*><path\b[^>]*\/><\/g>/);
    });
});
