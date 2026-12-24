// The build injects both constants. Run from source (`node src/cli.ts`) they
// are undefined, so the fallbacks below apply.
declare const __DIAS_VERSION__: string | undefined;
declare const __DIAS_COMMIT__: string | undefined;

export const VERSION: string = typeof __DIAS_VERSION__ === "string" ? __DIAS_VERSION__ : "0.2.1";
export const COMMIT: string = typeof __DIAS_COMMIT__ === "string" ? __DIAS_COMMIT__ : "dev";
