/* eslint-disable */
/**
 * Shared UI descriptors and 16x16 SVG icon paths for Align & Distribute
 * commands, consumed by MultiSelectActions, ContextMenu, and CommandPalette.
 */

export const ALIGN_BUTTONS = [
    {
        mode: 'left',
        label: 'Align left',
        paths: [
            { d: 'M2.5 2v12', stroke: true },
            { x: 4.5, y: 3.5, width: 9, height: 3.5, rx: 0.75 },
            { x: 4.5, y: 9, width: 6, height: 3.5, rx: 0.75 },
        ],
    },
    {
        mode: 'center',
        label: 'Align center horizontally',
        paths: [
            { d: 'M8 2v12', stroke: true },
            { x: 3, y: 3.5, width: 10, height: 3.5, rx: 0.75 },
            { x: 4.5, y: 9, width: 7, height: 3.5, rx: 0.75 },
        ],
    },
    {
        mode: 'right',
        label: 'Align right',
        paths: [
            { d: 'M13.5 2v12', stroke: true },
            { x: 2.5, y: 3.5, width: 9, height: 3.5, rx: 0.75 },
            { x: 5.5, y: 9, width: 6, height: 3.5, rx: 0.75 },
        ],
    },
    {
        mode: 'top',
        label: 'Align top',
        paths: [
            { d: 'M2 2.5h12', stroke: true },
            { x: 3.5, y: 4.5, width: 3.5, height: 9, rx: 0.75 },
            { x: 9, y: 4.5, width: 3.5, height: 6, rx: 0.75 },
        ],
    },
    {
        mode: 'middle',
        label: 'Align middle vertically',
        paths: [
            { d: 'M2 8h12', stroke: true },
            { x: 3.5, y: 3, width: 3.5, height: 10, rx: 0.75 },
            { x: 9, y: 4.5, width: 3.5, height: 7, rx: 0.75 },
        ],
    },
    {
        mode: 'bottom',
        label: 'Align bottom',
        paths: [
            { d: 'M2 13.5h12', stroke: true },
            { x: 3.5, y: 2.5, width: 3.5, height: 9, rx: 0.75 },
            { x: 9, y: 5.5, width: 3.5, height: 6, rx: 0.75 },
        ],
    },
];

export const DISTRIBUTE_BUTTONS = [
    {
        axis: 'horizontal',
        label: 'Distribute horizontally',
        paths: [
            { d: 'M2.5 2v12M13.5 2v12', stroke: true },
            { x: 6.25, y: 4.5, width: 3.5, height: 7, rx: 0.75 },
        ],
    },
    {
        axis: 'vertical',
        label: 'Distribute vertically',
        paths: [
            { d: 'M2 2.5h12M2 13.5h12', stroke: true },
            { x: 4.5, y: 6.25, width: 7, height: 3.5, rx: 0.75 },
        ],
    },
];
