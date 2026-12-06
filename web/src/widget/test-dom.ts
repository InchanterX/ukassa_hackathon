// Minimal host DOM for React component/effect checks in the Node test runner.
// React itself is real; this seam does not implement layout, focus or events.
// Browser visual/keyboard checks remain integration-owned.
export class TestNode extends EventTarget {
  readonly childNodes: TestNode[] = [];
  readonly attributes = new Map<string, string>();
  readonly namespaceURI = 'http://www.w3.org/1999/xhtml';
  readonly style = {};
  parentNode: TestNode | null = null;
  private text = '';

  constructor(readonly nodeName: string, readonly ownerDocument: TestDocument, readonly nodeType = 1) { super(); }
  get tagName() { return this.nodeName; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): TestNode | null {
    const siblings = this.parentNode?.childNodes;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }
  get textContent(): string { return this.text + this.childNodes.map(n => n.textContent).join(''); }
  set textContent(value: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes.length = 0;
    this.text = value;
  }
  get nodeValue() { return this.text; }
  set nodeValue(value: string) { this.text = value; }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  appendChild(child: TestNode) { return this.insertBefore(child, null); }
  insertBefore(child: TestNode, before: TestNode | null) {
    child.parentNode?.removeChild(child);
    const index = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    if (index < 0) throw new Error('Insertion reference is not a child');
    this.childNodes.splice(index, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: TestNode) {
    const index = this.childNodes.indexOf(child);
    if (index < 0) throw new Error('Removal target is not a child');
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  findByLabel(label: string): TestNode | undefined {
    return this.findByAttribute('aria-label', label);
  }
  findByAttribute(name: string, value: string): TestNode | undefined {
    if (this.attributes.get(name) === value) return this;
    for (const child of this.childNodes) {
      const found = child.findByAttribute(name, value);
      if (found) return found;
    }
    return undefined;
  }
}

export class TestDocument extends EventTarget {
  readonly nodeType = 9;
  readonly activeElement = null;
  readonly defaultView = { HTMLIFrameElement: class {} };
  createElement(name: string) { return new TestNode(name.toUpperCase(), this); }
  createElementNS(namespace: string, name: string) { return this.createElement(name); }
  createTextNode(value: string) {
    const node = new TestNode('#text', this, 3);
    node.nodeValue = value;
    return node;
  }
}
