/**
 * Public entry of `@machine202502/di`.
 *
 * Runtime exports are intentionally narrow. Internals stay in `main.ts` for the
 * package itself and for tests; they are not part of this surface.
 */
export { OnDispose, OnEvent, abstract, container, resolve } from "./main.js";
