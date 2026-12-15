// bpmn-moddle ships its types under package.json "exports", which this backend's CommonJS module
// resolution (node10) doesn't read. The slice termag uses, typed loosely: moddle elements are
// dynamic, and Operaton's generic elements aren't in its types anyway.
declare module 'bpmn-moddle' {
  export interface ParseResult {
    rootElement: any;
    references: any[];
    warnings: { message: string; element?: any; property?: string; value?: unknown; error?: Error }[];
    elementsById: Record<string, any>;
  }
  export class BpmnModdle {
    constructor(packages?: Record<string, unknown>, options?: Record<string, unknown>);
    fromXML(xml: string, typeName?: string, options?: Record<string, unknown>): Promise<ParseResult>;
    toXML(element: unknown, options?: { format?: boolean; preamble?: boolean }): Promise<{ xml: string }>;
    create(type: string, attrs?: Record<string, unknown>): any;
  }
}
