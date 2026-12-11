declare module "*.lua" {
  const content: string;
  export default content;
}

declare module "*.css" {
  const content: string;
  export default content;
}

declare module "*.woff2" {
  const path: string;
  export default path;
}

declare module "markdown-it-attrs" {
  import type MarkdownIt from "markdown-it";
  const plugin: MarkdownIt.PluginWithOptions<{
    leftDelimiter?: string;
    rightDelimiter?: string;
    allowedAttributes?: Array<string | RegExp>;
  }>;
  export default plugin;
}

declare module "markdown-it-footnote" {
  import type MarkdownIt from "markdown-it";
  const plugin: MarkdownIt.PluginSimple;
  export default plugin;
}

declare module "idiomorph" {
  export interface IdiomorphCallbacks {
    beforeNodeMorphed?: (oldNode: Node, newNode: Node) => boolean | void;
    afterNodeMorphed?: (oldNode: Node, newNode: Node) => void;
    beforeNodeAdded?: (node: Node) => boolean | void;
    beforeNodeRemoved?: (node: Node) => boolean | void;
  }
  export interface IdiomorphConfig {
    morphStyle?: "outerHTML" | "innerHTML";
    callbacks?: IdiomorphCallbacks;
  }
  export const Idiomorph: {
    morph(oldNode: Element, newContent: string | Node, config?: IdiomorphConfig): Node | Node[] | null;
  };
}

declare module "*/client.js" {
  const content: string;
  export default content;
}

declare module "*/worker.mjs" {
  const content: string;
  export default content;
}

