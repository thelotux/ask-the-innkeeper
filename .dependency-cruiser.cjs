/**
 * Boundaries of the modular monolith (Task 1, section 4 "Codebase rules").
 * Run with `bun run boundaries`; it fails if a rule is broken.
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      comment: "No circular dependencies.",
      severity: "error",
      from: { path: "^src/" },
      to: { circular: true },
    },
    {
      name: "module-public-api-only",
      comment:
        "A module may only import another module through its index.ts (public API). " +
        "Exception: Drizzle schemas (infra/schema.ts) may reference the schemas " +
        "of other modules to declare foreign keys.",
      severity: "error",
      from: { path: "^src/modules/([^/]+)/", pathNot: "^src/modules/[^/]+/infra/schema\\.ts$" },
      to: {
        path: "^src/modules/([^/]+)/",
        pathNot: ["^src/modules/$1/", "^src/modules/[^/]+/index\\.ts$"],
      },
    },
    {
      name: "schema-to-schema-only",
      comment: "A Drizzle schema may only import the schemas of other modules.",
      severity: "error",
      from: { path: "^src/modules/([^/]+)/infra/schema\\.ts$" },
      to: {
        path: "^src/modules/([^/]+)/",
        pathNot: ["^src/modules/$1/", "^src/modules/[^/]+/infra/schema\\.ts$"],
      },
    },
    {
      name: "apps-use-module-index",
      comment: "Entrypoints use the modules only through index.ts.",
      severity: "error",
      from: { path: "^src/apps/" },
      to: { path: "^src/modules/[^/]+/", pathNot: "^src/modules/[^/]+/index\\.ts$" },
    },
    {
      name: "platform-not-depends-on-modules",
      comment: "platform/ is generic infrastructure: it doesn't know the modules.",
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
