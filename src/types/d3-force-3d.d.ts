// d3-force-3d (used by react-force-graph) ships without types: the few forces the Oxford page adds.
declare module "d3-force-3d" {
    type Force = ((alpha: number) => void) & { strength(value: number | ((node: never) => number)): Force };
    export function forceX(x?: number): Force;
    export function forceY(y?: number): Force;
    export function forceCollide(radius?: number | ((node: never) => number)): Force;
}
