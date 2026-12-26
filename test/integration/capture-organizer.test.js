const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point, Range } = require("lumine");
const CaptureOrganizer = require("../../lib/capture-organizer");
const WorkBudget = require("../../lib/work-budget");
const sortSymbols = require("../../lib/sort-symbols");

const node = (id, row, text, endRow = row) => ({
  id,
  text,
  range: new Range(new Point(row, 0), new Point(endRow, text.length)),
});

describe("CaptureOrganizer cooperative processing", () => {
  beforeEach(() => {
    lumine.config.set("symbol-tree-sitter.includeReferences", false);
  });

  it("preserves definitions, references, standalone names, and recursive prefixes across yields", async () => {
    lumine.config.set("symbol-tree-sitter.includeReferences", true);
    const outer = node(1, 0, "outer", 100);
    const inner = node(2, 1, "inner", 90);
    inner.parent = outer;
    const captures = [
      { name: "definition.module", node: outer },
      { name: "name", node: outer },
      { name: "definition.function", node: inner },
      ...Array.from({ length: 40 }, (_, index) => ({
        name: `auxiliary${index}`,
        node: node(index + 10, 1, "auxiliary"),
      })),
      {
        name: "name",
        node: inner,
        setProperties: { "symbol.prependSymbolForNode": "parent", "symbol.joiner": "." },
      },
      { name: "reference.call", node: node(3, 101, "call") },
      { name: "name", node: node(4, 101, "call") },
      { name: "name", node: node(5, 102, "standalone") },
    ];
    let yields = 0;
    const synchronous = new CaptureOrganizer().process(captures);
    const asynchronous = await new CaptureOrganizer().processAsync(captures, {
      sliceMillis: 0,
      yieldTask: async () => yields++,
    });

    assert.ok(yields > 0);
    assert.deepEqual(asynchronous, synchronous);
    assert.ok(asynchronous.map(({ name }) => name).includes("outer.inner"));
    assert.ok(asynchronous.map(({ name }) => name).includes("standalone"));
  });

  it("stops before reading more syntax nodes after cancellation during a yield", async () => {
    const controller = new AbortController();
    let reads = 0;
    const captures = Array.from({ length: 100 }, (_, index) => ({
      name: "name",
      node: {
        id: index,
        get range() {
          assert.equal(controller.signal.aborted, false);
          reads++;
          return new Range([index, 0], [index, 1]);
        },
        get text() {
          assert.equal(controller.signal.aborted, false);
          return "x";
        },
      },
    }));
    const symbols = await new CaptureOrganizer().processAsync(captures, {
      signal: controller.signal,
      sliceMillis: 0,
      yieldTask: async () => controller.abort(),
    });

    assert.equal(symbols, null);
    assert.ok(reads > 0);
    assert.ok(reads < captures.length);
  });

  it("preserves nested definitions and recursive names across every batch boundary", async () => {
    lumine.config.set("symbol-tree-sitter.includeReferences", true);
    const outer = node(1, 0, "outer", 20);
    const inner = node(2, 1, "inner", 10);
    inner.parent = outer;
    const captures = [
      { name: "definition.module", node: outer },
      { name: "name", node: outer },
      { name: "definition.function", node: inner },
      { name: "documentation", node: node(3, 1, "docs") },
      {
        name: "name",
        node: inner,
        setProperties: { "symbol.prependSymbolForNode": "parent", "symbol.joiner": "." },
      },
      { name: "reference.call", node: node(4, 21, "call") },
      { name: "name", node: node(5, 21, "call") },
      { name: "name", node: node(6, 22, "standalone") },
    ];
    const expected = new CaptureOrganizer().process(captures);
    for (let size = 1; size <= captures.length; size++) {
      const organizer = new CaptureOrganizer();
      for (let start = 0; start < captures.length; start += size) {
        const last = start + size >= captures.length;
        const symbols = await organizer.processBatch(captures.slice(start, start + size), { last });
        assert.deepEqual(symbols, last ? expected : []);
      }
      assert.deepEqual(organizer.activeContainers, []);
    }
  });

  it("retains data instead of raw nodes after completing streamed containers", async () => {
    const organizer = new CaptureOrganizer();
    for (let row = 0; row < 100; row++) {
      const value = node(row, row, `method${row}`);
      await organizer.processBatch([
        { name: "definition.method", node: value },
        { name: "name", node: value },
      ]);
      assert.equal(organizer.activeContainers.length, 1);
      const active = organizer.activeContainers[0];
      assert.equal(active.node, undefined);
      assert.equal(active.capture, undefined);
      assert.equal(active.captureFields instanceof Set, true);
      assert.equal(active.nameCapture.node, null);
      assert.equal(active.nameCapture.capture, undefined);
      for (const symbol of organizer.definitions) {
        assert.equal(Object.getPrototypeOf(symbol), Object.prototype);
        assert.equal(symbol.node, undefined);
        assert.equal(symbol.capture, undefined);
      }
    }
    const symbols = await organizer.processBatch([], { last: true });
    assert.equal(symbols.length, 100);
    assert.equal(organizer.nameCache.size, 100);
    organizer.clear();
    assert.equal(organizer.nameCache.size, 0);
  });

  it("reads the symbol base text once for full and short names", () => {
    let reads = 0;
    const value = node(1, 0, "name");
    Object.defineProperty(value, "text", {
      get() {
        reads++;
        return "name";
      },
    });
    const symbols = new CaptureOrganizer().process([
      { name: "name", node: value, setProperties: { "symbol.prepend": "prefix." } },
    ]);
    assert.equal(reads, 1);
    assert.equal(symbols[0].name, "prefix.name");
    assert.equal(symbols[0].shortName, "name");
  });

  it("rejects oversized name, context and prefix nodes before reading their text", () => {
    for (const property of [null, "symbol.contextNode", "symbol.prependTextForNode"]) {
      const huge = {
        id: 1,
        startIndex: 0,
        endIndex: 65537,
        range: new Range([0, 0], [0, 65537]),
        get text() {
          throw new Error("Large node text must not be read");
        },
      };
      const value = property ? node(2, 0, "name") : huge;
      value.parent = huge;
      let failure;
      try {
        new CaptureOrganizer().process([
          { name: "name", node: value, setProperties: property ? { [property]: "parent" } : {} },
        ]);
      } catch (error) {
        failure = error;
      }
      assert.equal(failure.name, "QueryBudgetExceeded");
      assert.equal(failure.code, "ERR_SYNTAX_QUERY_BUDGET");
      assert.equal(failure.reason, "symbol-text-limit");
    }
  });

  it("accepts the text limit exactly and rejects oversized combined names", () => {
    const value = node(1, 0, "x".repeat(65536));
    value.startIndex = 0;
    value.endIndex = 65536;
    assert.equal(
      new CaptureOrganizer().process([{ name: "name", node: value }])[0].name.length,
      65536,
    );
    assert.throws(
      () =>
        new CaptureOrganizer().process([
          { name: "name", node: value, setProperties: { "symbol.append": "x" } },
        ]),
      (error) =>
        error instanceof Error &&
        error.message === "Symbol text exceeds the syntax analysis budget.",
    );
  });

  it("yields while converting completed containers to plain symbols", async () => {
    const captures = [];
    for (let row = 0; row < 100; row++) {
      const value = node(row, row, `command${row}`);
      captures.push({ name: "definition.method", node: value }, { name: "name", node: value });
    }
    const organizer = new CaptureOrganizer();
    let conversionYields = 0;
    const symbols = await organizer.processAsync(captures, {
      sliceMillis: 0,
      yieldTask: async () => {
        if (organizer.activeContainers.length === 0 && organizer.definitions.length === 100) {
          conversionYields++;
        }
      },
    });

    assert.equal(symbols.length, 100);
    assert.ok(conversionYields > 0);
  });

  it("sorts large symbol lists in slices with stable equal-position order", async () => {
    const symbols = Array.from({ length: 4096 }, (_, index) => ({
      name: `symbol${index}`,
      position: new Point(Math.floor((4095 - index) / 2), 0),
    }));
    const expected = [...symbols].sort((left, right) => left.position.compare(right.position));
    let yields = 0;
    const result = await sortSymbols(
      symbols,
      new WorkBudget({ sliceMillis: 0, yieldTask: async () => yields++ }),
    );

    assert.deepEqual(result, expected);
    assert.ok(yields > 1);
  });

  it("can cancel during the final sort without publishing partial results", async () => {
    const controller = new AbortController();
    const symbols = Array.from({ length: 100 }, (_, index) => ({
      position: new Point(100 - index, 0),
    }));
    let yields = 0;
    const result = await sortSymbols(
      symbols,
      new WorkBudget({
        signal: controller.signal,
        sliceMillis: 0,
        yieldTask: async () => {
          if (++yields === 4) controller.abort();
        },
      }),
    );

    assert.equal(result, null);
    assert.equal(yields, 4);
  });
});
