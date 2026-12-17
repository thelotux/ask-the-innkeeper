// turndown-plugin-gfm non ha tipi: servono solo i plugin che usiamo.
declare module "turndown-plugin-gfm" {
  import type TurndownService from "turndown";
  export const gfm: TurndownService.Plugin;
  export const tables: TurndownService.Plugin;
}
