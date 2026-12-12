import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  computeInlineHash,
  makeInlineId,
  makeRegionId,
  scanQuartoDocument,
} from "../../shared/src/index.ts";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const siteDir = resolve(scriptDir, "..");
const repoDir = resolve(siteDir, "..");
const clientDistDir = join(repoDir, "client", "dist");
const publicProzenDir = join(siteDir, "public", "__prozen");
const generatedDataPath = join(siteDir, "src", "data", "demo-fixture.generated.ts");

// 1. Ensure client bundle is built
if (!existsSync(join(clientDistDir, "client.js"))) {
  console.log("[site] Building Prozen client bundle...");
  const proc = Bun.spawnSync(["bun", "run", "build:client"], {
    cwd: repoDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode || 1);
  }
}

// 2. Copy real Prozen client bundle + KaTeX CSS/fonts into site/public/__prozen/
rmSync(publicProzenDir, { recursive: true, force: true });
mkdirSync(publicProzenDir, { recursive: true });
cpSync(join(clientDistDir, "client.js"), join(publicProzenDir, "client.js"));
cpSync(join(clientDistDir, "client.css"), join(publicProzenDir, "client.css"));
cpSync(join(clientDistDir, "katex"), join(publicProzenDir, "katex"), { recursive: true });

// 3. Build deterministic demo QMD + exact PreviewManifest hashes using @prozen/shared
const demoFile = "demo.qmd";
const demoQmd = `# Bandwidth Sensitivity in Kernel Smoothing {#sec-intro}

Nonparametric density estimation depends strongly on the smoothing bandwidth $h$ [@silverman1986; @wand1995]. For the bimodal sample shown in @fig-kde, cross-validation selects $h^* \\approx$ \`{r} round(optimal_h, 2)\`, balancing local detail against variance across the two modes:

$$\\hat{f}_h(x) = \\frac{1}{n h} \\sum_{i=1}^{n} K\\!\\left(\\frac{x - X_i}{h}\\right)$$

Click this paragraph to edit it with Prozen's inline CodeMirror editor. Try changing the wording, tweaking the equation above, or toggling **H-Split / V-Split / MD** in the toolbar while keeping the interactive bandwidth slider below set to a custom value.

\`\`\`{r}
#| label: fig-kde
#| fig-cap: "Interactive Gaussian kernel density estimate for a bimodal sample (n = 36)."
plot_kde_widget(sample_x, bandwidth = optimal_h)
\`\`\`

## Interpreting the bias–variance tradeoff {#sec-tradeoff}

Drag the slider in @fig-kde away from \`0.42\` (for example, down to \`0.16\` to see undersmoothing or up to \`0.78\` to merge the two peaks), then click this paragraph and start typing. Because Prozen preserves live cell DOM nodes during Idiomorph patching, the slider and plot never reset or flicker.

::: {.callout-note title="Try anchored comments too"}
Highlight any phrase in this document and use the **Comments** button in the bottom-right status pill to attach a margin comment, reply to it, or mark it resolved. Everything runs locally in your browser—nothing is sent to a server.
:::

Summary metrics across three candidate bandwidths are listed in @tbl-summary:

| Bandwidth $h$ | Effective modes | Integrated variance | Assessment |
| --- | --- | --- | --- |
| 0.16 | 5 (noisy) | High | Undersmoothed |
| 0.42 | 2 (clear) | Moderate | Cross-validated optimum |
| 0.78 | 1 (merged) | Low | Oversmoothed |

: Bandwidth comparison on the bimodal sample. {#tbl-summary}
`;

const scanned = scanQuartoDocument(demoQmd, true, { allowBareR: true });
const cells: PreviewManifest["cells"] = {};
for (const cell of scanned.cells) {
  cells[cell.cellId] = {
    id: cell.cellId,
    file: demoFile,
    hash: cell.hash,
    occurrence: cell.occurrence,
    lang: cell.lang,
  };
}

const inlineMatch = scanned.inlines[0];
const inlineSource = inlineMatch?.source ?? "round(optimal_h, 2)";
const inlineHash = inlineMatch?.hash ?? computeInlineHash("{r}", inlineSource);
const inlineId = makeInlineId(inlineHash);
const regionId = makeRegionId(demoFile, 0);
const primaryCellId = scanned.cells[0]?.cellId ?? "";
if (!primaryCellId) {
  throw new Error("Expected demo.qmd to contain an executable cell");
}

const manifest: PreviewManifest = {
  version: MANIFEST_VERSION,
  rootFile: demoFile,
  projectDir: "/sandbox",
  docDir: "/sandbox",
  renderedAt: "2026-04-01T00:00:00Z",
  watchedFiles: [demoFile],
  knitrInlineR: true,
  regions: {
    [demoFile]: [
      {
        id: regionId,
        file: demoFile,
        chunkIndex: 0,
        startLine: 1,
        endLine: demoQmd.split("\n").length,
      },
    ],
  },
  cells,
  inlines: {
    [inlineId]: {
      hash: inlineHash,
      source: inlineSource,
      html: `<span class="prozen-inline" data-prozen-inline-hash="${inlineHash}">0.42</span>`,
    },
  },
  xrefs: {
    "sec-intro": {
      id: "sec-intro",
      type: "sec",
      label: "Section 1",
      number: "1",
      href: "#sec-intro",
    },
    "sec-tradeoff": {
      id: "sec-tradeoff",
      type: "sec",
      label: "Section 1.1",
      number: "1.1",
      href: "#sec-tradeoff",
    },
    "fig-kde": {
      id: "fig-kde",
      type: "fig",
      label: "Figure 1",
      number: "1",
      href: "#fig-kde",
    },
    "tbl-summary": {
      id: "tbl-summary",
      type: "tbl",
      label: "Table 1",
      number: "1",
      href: "#tbl-summary",
    },
  },
  citations: {
    silverman1986: {
      key: "silverman1986",
      inline: "Silverman (1986)",
      paren: "Silverman 1986",
      href: "#ref-silverman1986",
      hoverHtml:
        "Silverman, B. W. (1986). <em>Density Estimation for Statistics and Data Analysis</em>. Chapman &amp; Hall.",
    },
    wand1995: {
      key: "wand1995",
      inline: "Wand &amp; Jones (1995)",
      paren: "Wand &amp; Jones 1995",
      href: "#ref-wand1995",
      hoverHtml:
        "Wand, M. P., &amp; Jones, M. C. (1995). <em>Kernel Smoothing</em>. Chapman &amp; Hall/CRC.",
    },
  },
};

const rev1Qmd = `# Bandwidth Sensitivity in Kernel Smoothing {#sec-intro}

Nonparametric density estimation depends on the smoothing bandwidth $h$ [@silverman1986]. In @fig-kde, cross-validation selects $h^* \\approx$ \`{r} round(optimal_h, 2)\`.

\`\`\`{r}
#| label: fig-kde
#| fig-cap: "Interactive Gaussian kernel density estimate for a bimodal sample (n = 36)."
plot_kde_widget(sample_x, bandwidth = optimal_h)
\`\`\`

## Interpreting the bias–variance tradeoff {#sec-tradeoff}

Move the slider in @fig-kde to inspect undersmoothing and oversmoothing.
`;

const rev2Qmd = `# Bandwidth Sensitivity in Kernel Smoothing {#sec-intro}

Nonparametric density estimation depends strongly on the smoothing bandwidth $h$ [@silverman1986; @wand1995]. For the bimodal sample shown in @fig-kde, cross-validation selects $h^* \\approx$ \`{r} round(optimal_h, 2)\`, balancing local detail against variance across the two modes:

$$\\hat{f}_h(x) = \\frac{1}{n h} \\sum_{i=1}^{n} K\\!\\left(\\frac{x - X_i}{h}\\right)$$

\`\`\`{r}
#| label: fig-kde
#| fig-cap: "Interactive Gaussian kernel density estimate for a bimodal sample (n = 36)."
plot_kde_widget(sample_x, bandwidth = optimal_h)
\`\`\`

## Interpreting the bias–variance tradeoff {#sec-tradeoff}

Drag the slider in @fig-kde away from \`0.42\` to compare undersmoothing and oversmoothing.

Summary metrics across three candidate bandwidths are listed in @tbl-summary:

| Bandwidth $h$ | Effective modes | Integrated variance | Assessment |
| --- | --- | --- | --- |
| 0.16 | 5 (noisy) | High | Undersmoothed |
| 0.42 | 2 (clear) | Moderate | Cross-validated optimum |
| 0.78 | 1 (merged) | Low | Oversmoothed |

: Bandwidth comparison on the bimodal sample. {#tbl-summary}
`;

const revAltIntroQmd = demoQmd.replace(
  "Nonparametric density estimation depends strongly on the smoothing bandwidth $h$ [@silverman1986; @wand1995]. For the bimodal sample shown in @fig-kde, cross-validation selects $h^* \\approx$ `{r} round(optimal_h, 2)`, balancing local detail against variance across the two modes:",
  "Choosing the smoothing bandwidth $h$ is the main practical decision in kernel density estimation [@silverman1986; @wand1995]. Too small an $h$ chases noise; too large an $h$ hides real structure. Here cross-validation picks $h^* \\approx$ `{r} round(optimal_h, 2)` in @fig-kde:",
);

const nowMs = Date.now();
const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
const alice = { name: "Alice", color: "#2563eb" };
const bob = { name: "Bob", color: "#059669" };

const demoHistory = {
  rootFile: demoFile,
  initialBranchId: "main",
  branches: [
    {
      id: "main",
      name: "main",
      headRevisionId: "rev_4",
      baseRevisionId: "rev_1",
      pass1VersionId: "p1_sandbox",
      createdAt: isoAgo(120),
      createdBy: "Alice",
      status: "active",
    },
    {
      id: "alt-intro",
      name: "alt-intro",
      headRevisionId: "rev_3",
      baseRevisionId: "rev_2",
      pass1VersionId: "p1_sandbox",
      createdAt: isoAgo(38),
      createdBy: "Bob",
      status: "active",
    },
  ],
  revisions: [
    {
      id: "rev_1",
      parentId: null,
      branchId: "main",
      kind: "publish",
      message: "Initial Pass-1 publish of demo.qmd",
      authors: ["Alice"],
      createdAt: isoAgo(120),
      files: { [demoFile]: rev1Qmd },
    },
    {
      id: "rev_2",
      parentId: "rev_1",
      branchId: "main",
      kind: "named",
      message: "Add Gaussian kernel equation and summary table",
      authors: ["Alice"],
      createdAt: isoAgo(65),
      files: { [demoFile]: rev2Qmd },
    },
    {
      id: "rev_3",
      parentId: "rev_2",
      branchId: "alt-intro",
      kind: "named",
      message: "Draft plain-language opening paragraph",
      authors: ["Bob"],
      createdAt: isoAgo(32),
      files: { [demoFile]: revAltIntroQmd },
    },
    {
      id: "rev_4",
      parentId: "rev_2",
      branchId: "main",
      kind: "named",
      message: "Add inline editing instructions and comments callout",
      authors: ["Alice"],
      createdAt: isoAgo(12),
      files: { [demoFile]: demoQmd },
    },
  ],
};

const demoShortQmd = `# Bandwidth Sensitivity {#sec-intro}

Nonparametric density estimation depends on the smoothing bandwidth $h$ [@silverman1986]. In @fig-kde, cross-validation selects $h^* \\approx$ \`{r} round(optimal_h, 2)\`, balancing detail against variance across the two modes:

$$\\hat{f}_h(x) = \\frac{1}{n h} \\sum_{i=1}^{n} K\\!\\left(\\frac{x - X_i}{h}\\right)$$

Click this paragraph to edit with Prozen's inline editor while the interactive plot below stays mounted.

\`\`\`{r}
#| label: fig-kde
#| fig-cap: "Interactive Gaussian kernel density estimate for a bimodal sample (n = 36)."
plot_kde_widget(sample_x, bandwidth = optimal_h)
\`\`\`

## Bias–variance tradeoff {#sec-tradeoff}

Drag the slider in @fig-kde away from \`0.42\`, then edit this paragraph—Prozen preserves the live plot DOM node without resetting it.
`;

const shortScanned = scanQuartoDocument(demoShortQmd, true, { allowBareR: true });
const shortCells: PreviewManifest["cells"] = {};
for (const cell of shortScanned.cells) {
  shortCells[cell.cellId] = {
    id: cell.cellId,
    file: demoFile,
    hash: cell.hash,
    occurrence: cell.occurrence,
    lang: cell.lang,
  };
}
const shortPrimaryCellId = shortScanned.cells[0]?.cellId ?? primaryCellId;
const shortManifest: PreviewManifest = {
  ...manifest,
  regions: {
    [demoFile]: [
      {
        id: regionId,
        file: demoFile,
        chunkIndex: 0,
        startLine: 1,
        endLine: demoShortQmd.split("\n").length,
      },
    ],
  },
  cells: shortCells,
};

const shortRev1Qmd = `# Bandwidth Sensitivity {#sec-intro}

Nonparametric density estimation depends on the smoothing bandwidth $h$ [@silverman1986]. In @fig-kde, cross-validation selects $h^* \\approx$ \`{r} round(optimal_h, 2)\`.

\`\`\`{r}
#| label: fig-kde
#| fig-cap: "Interactive Gaussian kernel density estimate for a bimodal sample (n = 36)."
plot_kde_widget(sample_x, bandwidth = optimal_h)
\`\`\`

## Bias–variance tradeoff {#sec-tradeoff}

Move the slider in @fig-kde to inspect undersmoothing and oversmoothing.
`;

const shortRev2Qmd = `# Bandwidth Sensitivity {#sec-intro}

Nonparametric density estimation depends on the smoothing bandwidth $h$ [@silverman1986]. In @fig-kde, cross-validation selects $h^* \\approx$ \`{r} round(optimal_h, 2)\`, balancing detail against variance across the two modes:

$$\\hat{f}_h(x) = \\frac{1}{n h} \\sum_{i=1}^{n} K\\!\\left(\\frac{x - X_i}{h}\\right)$$

\`\`\`{r}
#| label: fig-kde
#| fig-cap: "Interactive Gaussian kernel density estimate for a bimodal sample (n = 36)."
plot_kde_widget(sample_x, bandwidth = optimal_h)
\`\`\`

## Bias–variance tradeoff {#sec-tradeoff}

Drag the slider in @fig-kde away from \`0.42\` to compare undersmoothing and oversmoothing.
`;

const shortRevAltIntroQmd = demoShortQmd.replace(
  "Nonparametric density estimation depends on the smoothing bandwidth $h$ [@silverman1986]. In @fig-kde, cross-validation selects $h^* \\approx$ `{r} round(optimal_h, 2)`, balancing detail against variance across the two modes:",
  "Choosing the smoothing bandwidth $h$ governs bias versus variance [@silverman1986]. Here cross-validation picks $h^* \\approx$ `{r} round(optimal_h, 2)` in @fig-kde:",
);

const demoShortHistory = {
  ...demoHistory,
  revisions: [
    {
      ...demoHistory.revisions[0]!,
      files: { [demoFile]: shortRev1Qmd },
    },
    {
      ...demoHistory.revisions[1]!,
      message: "Add Gaussian kernel equation",
      files: { [demoFile]: shortRev2Qmd },
    },
    {
      ...demoHistory.revisions[2]!,
      files: { [demoFile]: shortRevAltIntroQmd },
    },
    {
      ...demoHistory.revisions[3]!,
      message: "Refine inline editing intro",
      files: { [demoFile]: demoShortQmd },
    },
  ],
};

mkdirSync(dirname(generatedDataPath), { recursive: true });
const generatedSource = `// Auto-generated by site/scripts/sync-prozen-client.ts — do not edit manually.
export const DEMO_FILE = ${JSON.stringify(demoFile)} as const;
export const DEMO_REGION_ID = ${JSON.stringify(regionId)} as const;
export const DEMO_CELL_ID = ${JSON.stringify(primaryCellId)} as const;
export const DEMO_QMD = ${JSON.stringify(demoQmd)} as const;
export const DEMO_MANIFEST = ${JSON.stringify(manifest, null, 2)} as const;
export const DEMO_HISTORY = ${JSON.stringify(demoHistory, null, 2)} as const;
export const DEMO_SHORT_CELL_ID = ${JSON.stringify(shortPrimaryCellId)} as const;
export const DEMO_SHORT_QMD = ${JSON.stringify(demoShortQmd)} as const;
export const DEMO_SHORT_MANIFEST = ${JSON.stringify(shortManifest, null, 2)} as const;
export const DEMO_SHORT_HISTORY = ${JSON.stringify(demoShortHistory, null, 2)} as const;
`;

writeFileSync(generatedDataPath, generatedSource, "utf8");
console.log(
  `[site] Synced Prozen client assets -> public/__prozen/ (cell=${primaryCellId}, inline=${inlineHash})`,
);
