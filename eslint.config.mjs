import js from "@eslint/js";
import path from "node:path";
import tseslint from "typescript-eslint";
import globals from "globals";

/**
 * Pi dependency boundary (spec rule 8): only `import type` may reach a Pi
 * package from anywhere. Runtime imports belong to the modules that own the Pi
 * process, and package-internal subpaths belong to model configuration only.
 * Keep this list explicit and in sync with the Pi dependency boundary section
 * of AGENTS.md and AGENTS.en.md.
 */
export const piDependencyBoundary = {
  runtimeDirectories: [".pi/", "scripts/"],
  runtimeModules: {
    // 模型配置：连接探测、思考档位、模型参数与请求记录。
    modelConfiguration: [
      "src/kit/model/connection-test.ts",
      "src/kit/model/model-cache.ts",
      "src/kit/model/model-levels.ts",
      "src/kit/model/model-profile.ts",
      "src/kit/model/model-provider.ts",
      "src/runtime/main-request-retry.ts",
      "src/runtime/model-request-recording.ts",
      "src/runtime/role-completion.ts"
    ],
    // Main 会话文件读写：后端在 Main 未运行时改写 Pi 会话文件。
    mainSessionFiles: ["src/runtime/conversation-fork.ts", "src/runtime/main-message-edit.ts"],
    // 两个应用的 Pi 扩展共用的部分：换窗交接、清旧工具结果和大结果存档，以及按本机挑选命令工具。
    sharedExtension: ["src/kit/session/context-windows.ts", "src/kit/shell-tools.ts"]
  }
};

const piRuntimeDirectories = piDependencyBoundary.runtimeDirectories;
const piModelConfigModules = new Set(piDependencyBoundary.runtimeModules.modelConfiguration);
const piRuntimeModules = new Set(Object.values(piDependencyBoundary.runtimeModules).flat());

/**
 * Visitors that hand every import form to `check(node, specifier, typeOnly)`:
 * static imports and re-exports, `import()` and `require()`.
 */
function importVisitors(check) {
  const literalValue = (node) =>
    node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
  const allSpecifiersAreTypes = (specifiers) =>
    specifiers.length > 0 && specifiers.every((specifier) => specifier.importKind === "type");

  return {
    ImportDeclaration(node) {
      check(
        node.source,
        node.source.value,
        node.importKind === "type" || allSpecifiersAreTypes(node.specifiers)
      );
    },
    ExportNamedDeclaration(node) {
      if (!node.source) return;
      check(
        node.source,
        node.source.value,
        node.exportKind === "type" ||
          (node.specifiers.length > 0 &&
            node.specifiers.every((specifier) => specifier.exportKind === "type"))
      );
    },
    ExportAllDeclaration(node) {
      check(node.source, node.source.value, node.exportKind === "type");
    },
    ImportExpression(node) {
      check(node, literalValue(node.source), false);
    },
    CallExpression(node) {
      if (node.callee.type !== "Identifier" || node.callee.name !== "require") return;
      if (node.arguments.length !== 1) return;
      check(node, literalValue(node.arguments[0]), false);
    }
  };
}

const piImportBoundary = {
  meta: {
    type: "problem",
    docs: {
      description: "Keep Pi runtime and package-internal imports inside the modules that own them."
    },
    schema: [],
    messages: {
      runtimeImport:
        "Pi runtime imports are only allowed in .pi/, scripts/, the model configuration modules, and the Main session file write modules. Use `import type` or move this import into an allowed module.",
      deepImport:
        "Pi package subpaths may only be imported by model configuration modules. Import from the package entry point instead."
    }
  },
  create(context) {
    const filename = path.relative(context.cwd, context.filename).split(path.sep).join("/");
    const inRuntimeDirectory = piRuntimeDirectories.some((directory) => filename.startsWith(directory));

    /** Import specifiers shared by every statement form; type-only imports are unrestricted. */
    const check = (node, specifier, typeOnly) => {
      if (typeOnly || typeof specifier !== "string" || !specifier.startsWith("@earendil-works/pi-")) return;
      const subpath = specifier.slice("@earendil-works/pi-".length);
      // The package name ends at the first slash; anything after it is a package-internal path.
      if (subpath.includes("/")) {
        if (!piModelConfigModules.has(filename)) context.report({ node, messageId: "deepImport" });
        return;
      }
      if (!inRuntimeDirectory && !piRuntimeModules.has(filename)) {
        context.report({ node, messageId: "runtimeImport" });
      }
    };
    return importVisitors(check);
  }
};

/**
 * Application boundary: Formicand and the personal Agent (`agent/`) never
 * import each other, type-only imports included, and share code only through
 * the capability packages in `src/kit/`, which import neither application.
 * Relative imports are resolved against the importing file, so `dist/src/...`
 * paths count as their sources.
 */
const applicationBoundary = {
  meta: {
    type: "problem",
    docs: {
      description: "Keep Formicand, the personal Agent and the capability packages from importing each other."
    },
    schema: [],
    messages: {
      kit: "Capability packages in src/kit/ import only other capability packages, never application code.",
      formicand: "Formicand code never imports the personal Agent in agent/.",
      agent: "The personal Agent imports only capability packages from src/kit/, never Formicand code."
    }
  },
  create(context) {
    const filename = path.relative(context.cwd, context.filename).split(path.sep).join("/");
    const owner = filename.startsWith("src/kit/")
      ? "kit"
      : filename.startsWith("agent/")
        ? "agent"
        : "formicand";
    const check = (node, specifier) => {
      if (typeof specifier !== "string" || !specifier.startsWith(".")) return;
      let target = path.posix.normalize(path.posix.join(path.posix.dirname(filename), specifier));
      if (target.startsWith("dist/")) target = target.slice("dist/".length);
      const inKit = target.startsWith("src/kit/");
      const inAgent = target.startsWith("agent/");
      const allowed = owner === "kit" ? inKit : owner === "agent" ? inKit || inAgent : !inAgent;
      if (!allowed) context.report({ node, messageId: owner });
    };
    return importVisitors(check);
  }
};

const formicandRules = {
  rules: { "pi-import-boundary": piImportBoundary, "application-boundary": applicationBoundary }
};

const discardedErrors = [
  {
    selector:
      "CallExpression[callee.property.name='catch'] > ArrowFunctionExpression.arguments[params.length>0]:matches([body.type='Literal'], [body.type='Identifier'][body.name='undefined'], [body.type='ObjectExpression'][body.properties.length=0], [body.type='ArrayExpression'][body.elements.length=0])",
    message: "This rejection handler discards the error and returns a constant."
  },
  {
    selector: "CatchClause[param=null]:not(:has(ThrowStatement))",
    message: "catch discards the error without rethrowing. Handle or rethrow it."
  },
  {
    selector: "CatchClause[param!=null] > BlockStatement.body[body.length=0]",
    message: "Empty catch swallows the error. Handle or rethrow it."
  },
  {
    selector:
      "CallExpression[callee.property.name='catch'][arguments.length=1] > :function.arguments[params.length=0]:not(:has(ThrowStatement))",
    message: ".catch() callback discards the rejection. Handle or propagate it."
  },
  {
    selector:
      "CallExpression[callee.property.name='catch'][arguments.length=1] > :function.arguments[params.length>0][body.type='BlockStatement'][body.body.length=0]",
    message: "Empty .catch() callback swallows the rejection. Handle or propagate it."
  }
];

export default [
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "build/**",
      "web/assets/cad/generated/**",
      "web/assets/pptist/generated/**",
      "web/assets/math/generated/**",
      "web/assets/mermaid/generated/**",
      "web/assets/markdown/generated/**",
      "release/**",
      ".tmp/**",
      "agents/**",
      "test-results/**"
    ]
  },
  {
    files: ["web/**/*.js"],
    languageOptions: { globals: globals.browser }
  },
  {
    files: ["desktop/**/*.cjs", "scripts/**/*.mjs"],
    languageOptions: { globals: globals.node }
  },
  {
    files: [
      "desktop/preload.cjs",
      "scripts/desktop-measure.mjs",
      "scripts/desktop-smoke-mac.mjs",
      "scripts/packaged-smoke.mjs",
      "scripts/windows-code-update-smoke.mjs",
      "e2e/**/*.js"
    ],
    languageOptions: { globals: { ...globals.browser, ...globals.node } }
  },
  {
    files: ["web/**/*.js", "desktop/**/*.cjs", "scripts/**/*.mjs", "e2e/**/*.js"],
    rules: {
      ...js.configs.recommended.rules,
      "no-unused-vars": "off",
      "no-empty": ["error", { allowEmptyCatch: true }]
    }
  },
  {
    files: ["scripts/browser-handoff/extension/*.js"],
    languageOptions: { globals: { ...globals.browser, chrome: "readonly" } },
    rules: { ...js.configs.recommended.rules }
  },
  {
    files: ["agent/window/*.js"],
    languageOptions: { sourceType: "script", globals: globals.browser },
    rules: { ...js.configs.recommended.rules }
  },
  {
    files: ["e2e/**/*.spec.js"],
    // Playwright inspects fixture names in the first destructured parameter.
    rules: { "no-empty-pattern": ["error", { allowObjectPatternsAsParameters: true }] }
  },
  {
    files: ["e2e/**/*.js"],
    ignores: ["e2e/desktop-runtime-helper.js"],
    // The app writes the browser-extension registration under HOME; launchDesktop keeps it off the person's.
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@playwright/test",
              importNames: ["_electron"],
              message: "Start the desktop app with launchDesktop() from e2e/desktop-runtime-helper.js."
            }
          ]
        }
      ]
    }
  },
  {
    files: ["src/**/*.ts", ".pi/**/*.ts", "agent/**/*.ts"],
    languageOptions: { parser: tseslint.parser, globals: globals.node },
    rules: {
      "no-debugger": "error",
      "no-constant-condition": "error",
      "no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
      "@typescript-eslint/no-explicit-any": "error"
    },
    plugins: { "@typescript-eslint": tseslint.plugin }
  },
  {
    files: ["src/**/*.ts", ".pi/**/*.ts", "agent/**/*.ts"],
    languageOptions: {
      parserOptions: { project: "./tsconfig.extensions.json", tsconfigRootDir: import.meta.dirname }
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-unnecessary-condition": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "no-useless-catch": "error"
    }
  },
  {
    files: [
      "src/**/*.ts",
      ".pi/**/*.ts",
      "agent/**/*.ts",
      "web/**/*.js",
      "desktop/**/*.cjs",
      "scripts/**/*.mjs"
    ],
    rules: { "no-restricted-syntax": ["error", ...discardedErrors] }
  },
  {
    files: ["src/**/*.ts", ".pi/**/*.ts"],
    ignores: [
      "src/platform/**",
      "src/kit/computer/macos-driver.ts",
      "src/kit/computer/computer-platform.ts",
      "src/kit/executable.ts",
      "src/kit/install/setup.ts",
      "src/kit/install/updater.ts",
      "src/kit/install/versions.ts",
      "src/kit/browser/handoff-locations.ts",
      "src/kit/browser/chromium-executable.ts",
      // The personal Agent's local channel: a Unix socket, or a named pipe on Windows.
      "src/kit/link/local.ts",
      "src/kit/replace-open-file.ts",
      "src/kit/shell-tools.ts",
      "src/kit/tailscale-command.ts",
      "src/runtime/agent-wake.ts",
      "src/runtime/process-identity.ts",
      "src/storage/atomic-file.ts",
      "src/storage/snapshot-file.ts"
    ],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...discardedErrors,
        {
          selector:
            "MemberExpression[object.name='process']:matches([property.name='platform'], [property.value='platform'])",
          message: "Keep OS decisions in src/platform/ or an explicit platform adapter."
        }
      ]
    }
  },
  {
    files: ["web/**/*.js"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...discardedErrors,
        {
          selector:
            "MemberExpression:matches([object.name=/^(navigator|formicandDesktop)$/], [object.property.name=/^(navigator|formicandDesktop)$/]):matches([property.name=/^(platform|userAgent)$/], [property.value=/^(platform|userAgent)$/])",
          message: "Use desktop capabilities and semantic title bar attributes for layout."
        }
      ]
    }
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/cli/**", "src/gui/**"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["**/cli/**"] }]
    }
  },
  {
    files: ["src/dashboard/*routes.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { paths: ["node:child_process", "../runtime/process-host.js"], patterns: ["**/cli/**"] }
      ]
    }
  },
  {
    files: [
      "src/dashboard/run-service*.ts",
      "src/dashboard/resident-main*.ts",
      "src/dashboard/main-run-{admission,guardian,process}.ts",
      "src/dashboard/main-message-service.ts",
      "src/dashboard/human-run-recovery.ts",
      "src/dashboard/task-{lifecycle,run-control}.ts"
    ],
    rules: {
      "no-restricted-imports": ["error", { paths: ["node:http", "./http.js"], patterns: ["**/cli/**"] }]
    }
  },
  {
    files: ["src/runtime/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["**/cli/**", "**/dashboard/**"] }]
    }
  },
  {
    files: [".pi/extensions/*.ts"],
    rules: { "no-restricted-imports": ["error", { patterns: ["../../src/**", "../../dist/**"] }] }
  },
  {
    files: ["src/gui/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: ["**/dashboard/**", "**/cli/**"] }]
    }
  },
  {
    files: [
      "src/**/*.ts",
      ".pi/**/*.ts",
      "agent/**/*.ts",
      "scripts/**/*.mjs",
      "web/**/*.js",
      "desktop/**/*.cjs"
    ],
    plugins: { formicand: formicandRules },
    rules: { "formicand/pi-import-boundary": "error" }
  },
  {
    files: [
      "src/**/*.ts",
      ".pi/**/*.ts",
      "scripts/**/*.{mjs,cjs}",
      "web/**/*.js",
      "desktop/**/*.cjs",
      "e2e/**/*.js",
      "agent/**/*.{ts,js,mjs,cjs}"
    ],
    plugins: { formicand: formicandRules },
    rules: { "formicand/application-boundary": "error" }
  },
  {
    files: ["src/**/*.ts", ".pi/**/*.ts", "agent/**/*.ts"],
    rules: { "@typescript-eslint/no-unused-vars": ["error", { args: "none", varsIgnorePattern: "^_" }] }
  },
  {
    files: ["web/**/*.js", "desktop/**/*.cjs"],
    rules: { "no-unused-vars": ["error", { args: "none", varsIgnorePattern: "^_" }] }
  }
];
