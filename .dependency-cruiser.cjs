/**
 * Confini del monolite modulare (Task 1, sezione 4 "Regole del codebase").
 * Si lancia con `bun run boundaries`; fallisce la CI se una regola è violata.
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      comment: "Nessuna dipendenza circolare.",
      severity: "error",
      from: { path: "^src/" },
      to: { circular: true },
    },
    {
      name: "module-public-api-only",
      comment:
        "Un modulo importa da un altro modulo solo il suo index.ts (API pubblica). " +
        "Eccezione: gli schemi Drizzle (infra/schema.ts) possono riferirsi agli schemi " +
        "di altri moduli per dichiarare le foreign key.",
      severity: "error",
      from: { path: "^src/modules/([^/]+)/", pathNot: "^src/modules/[^/]+/infra/schema\\.ts$" },
      to: {
        path: "^src/modules/([^/]+)/",
        pathNot: ["^src/modules/$1/", "^src/modules/[^/]+/index\\.ts$"],
      },
    },
    {
      name: "schema-to-schema-only",
      comment: "Uno schema Drizzle può importare da altri moduli solo i loro schemi.",
      severity: "error",
      from: { path: "^src/modules/([^/]+)/infra/schema\\.ts$" },
      to: {
        path: "^src/modules/([^/]+)/",
        pathNot: ["^src/modules/$1/", "^src/modules/[^/]+/infra/schema\\.ts$"],
      },
    },
    {
      name: "apps-use-module-index",
      comment: "Gli entrypoint usano i moduli solo tramite index.ts.",
      severity: "error",
      from: { path: "^src/apps/" },
      to: { path: "^src/modules/[^/]+/", pathNot: "^src/modules/[^/]+/index\\.ts$" },
    },
    {
      name: "platform-not-depends-on-modules",
      comment: "platform/ è infrastruttura generica: non conosce i moduli.",
      severity: "error",
      from: { path: "^src/platform/" },
      to: { path: "^src/(modules|apps)/" },
    },
    {
      name: "modules-not-depend-on-apps",
      severity: "error",
      from: { path: "^src/modules/" },
      to: { path: "^src/apps/" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
    },
  },
};
