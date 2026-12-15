// Durable vendor seams: untyped-at-root runtime dependencies of the editor
// shell. Hosts provide the implementations (Rails via importmap pins, the
// desktop via its own node_modules); these declarations type only the
// surface this package touches. Keep them narrow and explicit.

declare module "@hotwired/stimulus" {
  // Stimulus resolves targets/values/outlets dynamically from static
  // declarations; controller classes declare the target and value members
  // they use so this framework seam stays explicit.
  export class Application {
    static start(): Application;
    register(identifier: string, controller: unknown): void;
    getControllerForElementAndIdentifier(element: Element, identifier: string): Controller | null;
    handleError(error: unknown, message: string, detail: unknown): void;
    debug: boolean;
  }

  export class Controller<ElementType extends Element = Element> {
    static targets: string[];
    static values: Record<string, unknown>;
    static classes: string[];
    static outlets: string[];
    readonly element: ElementType;
    readonly identifier: string;
    readonly application: Application;
    connect(): void;
    disconnect(): void;
  }
}

// NOTE: katex ships its own bundled types (katex/types); no shim needed.

