import { afterEach, describe, expect, it, vi } from "vitest";
import {
    renderGraphPreviewSVG,
    renderGraphSVG,
} from "../../src/core/GraphRenderer.js";

afterEach(() => vi.restoreAllMocks());

describe.each([
    ["renderGraphSVG", renderGraphSVG],
    ["renderGraphPreviewSVG", renderGraphPreviewSVG],
])("%s inverted ranges", (_name, render) => {
    it.each([
        ["x", { xMin: 10, xMax: -10 }, { xMin: -10, xMax: 10 }],
        ["y", { yMin: 10, yMax: -10 }, { yMin: -10, yMax: 10 }],
        [
            "both axes",
            { xMin: 10, xMax: -10, yMin: 10, yMax: -10 },
            { xMin: -10, xMax: 10, yMin: -10, yMax: 10 },
        ],
        ["positive bounds", { xMin: 5, xMax: 1 }, { xMin: 1, xMax: 5 }],
        ["negative bounds", { yMin: -1, yMax: -5 }, { yMin: -5, yMax: -1 }],
        ["default xMax", { xMin: 20 }, { xMin: 10, xMax: 20 }],
        ["default yMin", { yMax: -20 }, { yMin: -20, yMax: -10 }],
    ])(
        "renders %s like ascending bounds without mutating settings",
        (_case, input, ascending) => {
            vi.spyOn(Date, "now").mockReturnValue(1234);
            const settings = Object.freeze({ ...input });
            const equations = [{ expression: "x" }];
            const svg = render(equations, settings);

            expect(svg).toBe(render(equations, ascending));
            expect(svg).not.toMatch(/NaN|Infinity/);
            expect(svg).toContain("<path ");
            expect(svg).toContain("<line ");
            expect(svg).toContain("<text ");
            expect(settings).toEqual(input);
        },
    );

    it("keeps both axes and their ticks when inverted bounds disable the grid", () => {
        const svg = render([], {
            xMin: 10,
            xMax: -10,
            yMin: 10,
            yMax: -10,
            showGrid: false,
        });

        expect([...svg.matchAll(/<line\b/g)]).toHaveLength(2);
        expect([...svg.matchAll(/<text\b/g)]).toHaveLength(22);
        expect([...svg.matchAll(/>0<\/text>/g)]).toHaveLength(2);
        expect(svg).not.toMatch(/NaN|Infinity/);
    });
});
