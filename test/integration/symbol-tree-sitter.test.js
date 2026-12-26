const { mock, beforeEach, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const temp = require("@lumine-code/fs-temp");
let TreeSitterProvider;
beforeEach(() => {
  TreeSitterProvider = require("../../lib/tree-sitter-provider");
});

// Just for syntax highlighting.
function scm(strings) {
  return strings.join("");
}

function getEditor() {
  return lumine.workspace.getActiveTextEditor();
}

async function setQueryForTest(grammar, queryType, contents) {
  await getEditor().analyzeSyntax(require.resolve("../../spec/helpers/query-fixture"), "setQuery", {
    scopeName: grammar.scopeName,
    queryType,
    contents,
  });
  await getEditor().whenGrammarSettled();
}

const queryEditor = (overrides = {}) => {
  const editor = {
    hasGrammarQuery: () => true,
    getGrammar: () => ({}),
    whenGrammarSettled: () => Promise.resolve(true),
    getGrammarQueryCaptureGroups: () => Promise.resolve([]),
    ...overrides,
  };
  editor.analyzeSyntax ??= async (modulePath, method, params, { signal, onChunk }) => {
    try {
      return await require(modulePath)[method](
        {
          async *scanGrammarQueryCaptures(type) {
            const groups = await editor.getGrammarQueryCaptureGroups(type, { signal });
            for (let layerId = 0; layerId < groups.length; layerId++) {
              yield { ...groups[layerId], layerId, last: true };
            }
          },
        },
        params,
        { signal, emit: onChunk },
      );
    } catch (error) {
      if (signal.aborted || error.name === "AbortError") return null;
      throw error;
    }
  };
  return editor;
};

const sourceScore = (provider, editor) => {
  const source = provider.getDocumentSymbolSources(editor)[0];
  return source?.state === "ready" ? source.score : false;
};

let provider;

async function readDocumentSymbols(editor) {
  let controller = new AbortController();
  let symbols = await provider.getDocumentSymbols(editor, {
    sourceId: "symbol-tree-sitter",
    signal: controller.signal,
  });

  return symbols;
}

describe("TreeSitterProvider", () => {
  let directory, editor;

  afterEach(() => {
    provider?.destroy();
    provider = null;
    if (editor) {
      editor.destroy();
      editor = null;
      // Test query overrides belong to this owner generation only.
      lumine.grammars.syntaxWorkerService?.dispose();
      lumine.grammars.syntaxWorkerService = null;
    }
  });

  it("requests one point via the syntax facade and restores the returned coordinates", async (t) => {
    const analyzeSyntax = t.mock.fn(async () => [
      {
        name: "inside",
        position: [1, 2],
        range: [
          [1, 2],
          [4, 1],
        ],
      },
    ]);
    const host = queryEditor({
      getGrammar: () => ({ queryPaths: { tagsQuerySupportsLocalPath: true } }),
      analyzeSyntax,
    });
    provider = new TreeSitterProvider();
    const path = await provider.getDocumentSymbolPath(host, [2, 4], {
      sourceId: "symbol-tree-sitter",
    });
    assert.equal(analyzeSyntax.mock.callCount(), 1);
    assert.deepEqual(analyzeSyntax.mock.calls.at(-1).arguments.slice(0, 3), [
      require.resolve("../../lib/syntax-analysis"),
      "symbolPath",
      { position: [2, 4] },
    ]);
    assert.equal(analyzeSyntax.mock.calls.at(-1).arguments[3].signal.aborted, false);
    assert.equal(path[0].position.isEqual([1, 2]), true);
    assert.equal(
      path[0].range.isEqual([
        [1, 2],
        [4, 1],
      ]),
      true,
    );
    assert.equal(await provider.getDocumentSymbolPath(host, [2, 4], { sourceId: "foreign" }), null);
  });

  it("publishes only the document service and replaces its destroyed generation on reactivation", async () => {
    let pkg = await lumine.packages.activatePackage("symbol-tree-sitter");
    const first = pkg.mainModule.provideDocumentSymbolProvider();
    assert.equal(pkg.mainModule.provideDocumentSymbolProvider(), first);
    assert.equal(typeof first.getDocumentSymbols, "function");
    assert.equal(typeof first.onDidInvalidateDocumentSymbols, "function");
    assert.equal(pkg.metadata.providedServices["symbol.workspace-provider"], undefined);
    assert.equal(pkg.metadata.providedServices["symbol.definition-provider"], undefined);
    await lumine.packages.deactivatePackage("symbol-tree-sitter");
    assert.equal(first.destroyed, true);
    pkg = await lumine.packages.activatePackage("symbol-tree-sitter");
    assert.notEqual(pkg.mainModule.provideDocumentSymbolProvider(), first);
    assert.equal(pkg.mainModule.provideDocumentSymbolProvider().destroyed, false);
  });

  it("declines failed syntax before querying and resumes after syntax recovers", async (t) => {
    let available = false;
    const editor = queryEditor({
      getSyntaxAvailability: () => ({ available, reason: available ? null : "failure" }),
      hasGrammarQuery: t.mock.fn(() => true),
      analyzeSyntax: t.mock.fn(async () => ({ count: 0 })),
    });
    provider = new TreeSitterProvider();
    assert.deepEqual(provider.getDocumentSymbolSources(editor), []);
    assert.equal(await readDocumentSymbols(editor), null);
    assert.ok(!(editor.hasGrammarQuery.mock.callCount() > 0));
    assert.ok(!(editor.analyzeSyntax.mock.callCount() > 0));
    available = true;
    assert.equal(provider.getDocumentSymbolSources(editor).length, 1);
    assert.deepEqual(await readDocumentSymbols(editor), []);
    assert.equal(editor.analyzeSyntax.mock.callCount(), 1);
  });

  it("uses only the public editor syntax-analysis facade", () => {
    const grammar = {};
    const editor = queryEditor({
      getBuffer() {
        throw new Error("must not inspect the language mode");
      },
      hasGrammarQuery: () => true,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled() {},
    });
    const provider = new TreeSitterProvider();
    assert.equal(sourceScore(provider, editor), 0.999);
    provider.destroy();
  });

  it("describes its stable source and declines another source ID", async (t) => {
    const editor = queryEditor({
      hasGrammarQuery: () => true,
      getGrammar: () => ({}),
      whenGrammarSettled() {},
      getGrammarQueryCaptureGroups: t.mock.fn(async () => [{ captures: [] }]),
    });
    const provider = new TreeSitterProvider();
    assert.deepEqual(provider.getDocumentSymbolSources(editor), [
      {
        id: "symbol-tree-sitter",
        name: "Tree-sitter",
        shortLabel: "TS",
        score: 0.999,
        state: "ready",
        execution: "local",
      },
    ]);
    assert.equal(await provider.getDocumentSymbols(editor, { sourceId: "ide:any" }), null);
    assert.equal(await provider.getDocumentSymbols(editor), null);
    assert.ok(!(editor.getGrammarQueryCaptureGroups.mock.callCount() > 0));
    provider.destroy();
  });

  it("keeps Tree-sitter ready when this grammar has no tags query", () => {
    const editor = queryEditor({
      hasGrammarQuery: () => false,
      getGrammar: () => ({}),
      whenGrammarSettled() {},
      getGrammarQueryCaptureGroups() {},
    });
    const provider = new TreeSitterProvider();
    const source = provider.getDocumentSymbolSources(editor)[0];
    assert.equal(source.id, "symbol-tree-sitter");
    assert.equal(source.state, "ready");
    assert.equal(source.message, undefined);
    provider.destroy();
  });

  it("invalidates a cold editor once an injected tags query appears", async (t) => {
    let resolveSettlement;
    const settlement = new Promise((resolve) => (resolveSettlement = resolve));
    let hasTagsQuery = false;
    const grammar = {};
    const editor = queryEditor({
      hasGrammarQuery: () => hasTagsQuery,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled: t.mock.fn(() => settlement),
    });
    const provider = new TreeSitterProvider();
    const events = [];
    provider.onDidInvalidateDocumentSymbols((event) => events.push(event));

    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(editor.whenGrammarSettled.mock.callCount(), 1);
    hasTagsQuery = true;
    resolveSettlement(true);
    await settlement;
    await Promise.resolve();

    assert.deepEqual(events, [{ editor }]);
    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(events.length, 1);
    provider.destroy();
  });

  it("claims a root tags-query declaration before its grammar settles", (t) => {
    const grammar = {};
    const editor = queryEditor({
      hasGrammarQuery: () => true,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled: t.mock.fn(),
    });
    const provider = new TreeSitterProvider();

    assert.equal(sourceScore(provider, editor), 0.999);
    assert.ok(!(editor.whenGrammarSettled.mock.callCount() > 0));
    provider.destroy();
  });

  it("deduplicates only an in-flight no-query wait and watches the same grammar again", async (t) => {
    let hasTagsQuery = false;
    const grammar = {};
    const waits = [];
    const whenGrammarSettled = t.mock.fn(
      ({ signal }) =>
        new Promise((resolve) => {
          waits.push({ resolve, signal });
          signal.addEventListener("abort", () => resolve(false), { once: true });
        }),
    );
    const editor = queryEditor({
      hasGrammarQuery: () => hasTagsQuery,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled,
    });
    const provider = new TreeSitterProvider();
    const invalidate = t.mock.fn();
    provider.onDidInvalidateDocumentSymbols(invalidate);

    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(whenGrammarSettled.mock.callCount(), 1);
    waits[0].resolve(true);
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(!(invalidate.mock.callCount() > 0));

    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(whenGrammarSettled.mock.callCount(), 2);
    hasTagsQuery = true;
    waits[1].resolve(true);
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(
      invalidate.mock.calls.map((call) => call.arguments),
      [[{ editor }]],
    );
    assert.equal(sourceScore(provider, editor), 0.999);
    provider.destroy();
  });

  it("does not watch a null grammar or restart after provider destruction", (t) => {
    const whenGrammarSettled = t.mock.fn();
    const editor = queryEditor({
      hasGrammarQuery: () => false,
      getGrammar: () => lumine.grammars.nullGrammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled,
    });
    const provider = new TreeSitterProvider();

    assert.equal(sourceScore(provider, editor), false);
    assert.ok(!(whenGrammarSettled.mock.callCount() > 0));
    provider.destroy();
    assert.equal(sourceScore(provider, editor), false);
    assert.ok(!(whenGrammarSettled.mock.callCount() > 0));
  });

  it("watches again when the root grammar identity changes", async (t) => {
    let grammar = {};
    const whenGrammarSettled = t.mock.fn(async () => true);
    const editor = queryEditor({
      hasGrammarQuery: () => false,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled,
    });
    const provider = new TreeSitterProvider();

    assert.equal(sourceScore(provider, editor), 0.999);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(whenGrammarSettled.mock.callCount(), 1);

    grammar = {};
    assert.equal(sourceScore(provider, editor), 0.999);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(whenGrammarSettled.mock.callCount(), 2);
    provider.destroy();
  });

  it("replaces an in-flight waiter when the root grammar identity changes", async () => {
    const grammarA = {};
    const grammarB = {};
    let grammar = grammarA;
    let hasTagsQuery = false;
    const waits = [];
    const editor = queryEditor({
      hasGrammarQuery: () => hasTagsQuery,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled({ signal }) {
        return new Promise((resolve) => {
          const wait = { grammar, resolve, signal };
          waits.push(wait);
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      },
    });
    const provider = new TreeSitterProvider();
    const events = [];
    provider.onDidInvalidateDocumentSymbols((event) => events.push(event));

    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(waits.length, 1);
    assert.equal(waits[0].grammar, grammarA);

    grammar = grammarB;
    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(waits.length, 2);
    assert.equal(waits[0].signal.aborted, true);
    assert.equal(waits[1].grammar, grammarB);

    hasTagsQuery = true;
    waits[1].resolve(true);
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(events, [{ editor }]);
    assert.equal(provider.pendingGrammarSettlements.size, 0);
    provider.destroy();
  });

  it("restarts an in-flight waiter when the grammar registry invalidates the same root", async (t) => {
    let grammarAdded;
    const grammarSubscription = { dispose: t.mock.fn() };
    t.mock.method(lumine.grammars, "onDidAddGrammar", (callback) => {
      grammarAdded = callback;
      return grammarSubscription;
    });

    const grammar = {};
    let hasTagsQuery = false;
    const waits = [];
    const editor = queryEditor({
      hasGrammarQuery: () => hasTagsQuery,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled({ signal }) {
        return new Promise((resolve) => {
          waits.push({ resolve, signal });
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      },
    });
    const provider = new TreeSitterProvider();
    const events = [];
    provider.onDidInvalidateDocumentSymbols((event) => {
      events.push(event);
      if (event.editor === null) {
        sourceScore(provider, editor);
      }
    });

    assert.equal(sourceScore(provider, editor), 0.999);
    assert.equal(waits.length, 1);

    grammarAdded();
    assert.equal(waits[0].signal.aborted, true);
    assert.equal(waits.length, 2);

    hasTagsQuery = true;
    waits[1].resolve(true);
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(events, [{ editor: null }, { editor }]);
    assert.equal(provider.pendingGrammarSettlements.size, 0);
    provider.destroy();
    assert.equal(grammarSubscription.dispose.mock.callCount(), 1);
  });

  it("invalidates the provider for grammar add, update, and removal", async (t) => {
    const callbacks = {};
    const listenerDisposables = {};
    for (const [methodName, eventName] of [
      ["onDidAddGrammar", "add"],
      ["onDidUpdateGrammar", "update"],
      ["onDidRemoveGrammar", "remove"],
    ]) {
      listenerDisposables[eventName] = { dispose: mock.fn() };
      t.mock.method(lumine.grammars, methodName, (callback) => {
        callbacks[eventName] = callback;
        return listenerDisposables[eventName];
      });
    }

    const grammar = {};
    let hasTagsQuery = false;
    const editor = queryEditor({
      hasGrammarQuery: () => hasTagsQuery,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled: () => Promise.resolve(true),
    });
    const provider = new TreeSitterProvider();
    const events = [];
    provider.onDidInvalidateDocumentSymbols((event) => events.push(event));

    assert.equal(sourceScore(provider, editor), 0.999);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(provider.pendingGrammarSettlements.size, 0);

    hasTagsQuery = true;
    callbacks.add();
    assert.deepEqual(events, [{ editor: null }]);
    assert.equal(sourceScore(provider, editor), 0.999);

    callbacks.update();
    callbacks.remove();
    assert.deepEqual(events, [{ editor: null }, { editor: null }, { editor: null }]);

    provider.destroy();
    for (const disposable of Object.values(listenerDisposables)) {
      assert.equal(disposable.dispose.mock.callCount(), 1);
    }
  });

  it("aborts a pending cold-start watch when destroyed", async (t) => {
    let watchedSignal;
    let settlementPromise;
    const grammar = {};
    const editor = queryEditor({
      hasGrammarQuery: () => false,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled({ signal }) {
        watchedSignal = signal;
        settlementPromise = new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(false), { once: true });
        });
        return settlementPromise;
      },
    });
    const provider = new TreeSitterProvider();
    const invalidate = t.mock.fn();
    provider.onDidInvalidateDocumentSymbols(invalidate);

    assert.equal(sourceScore(provider, editor), 0.999);
    provider.destroy();
    await settlementPromise;
    await Promise.resolve();

    assert.equal(watchedSignal.aborted, true);
    assert.ok(!(invalidate.mock.callCount() > 0));
    assert.equal(provider.pendingGrammarSettlements.size, 0);
  });

  it("does not invalidate when the grammar changes during a cold-start watch", async (t) => {
    let resolveSettlement;
    let hasTagsQuery = false;
    let grammar = {};
    const editor = queryEditor({
      hasGrammarQuery: () => hasTagsQuery,
      getGrammar: () => grammar,
      getGrammarQueryCaptureGroups() {},
      whenGrammarSettled: () =>
        new Promise((resolve) => {
          resolveSettlement = resolve;
        }),
    });
    const provider = new TreeSitterProvider();
    const invalidate = t.mock.fn();
    provider.onDidInvalidateDocumentSymbols(invalidate);

    assert.equal(sourceScore(provider, editor), 0.999);
    hasTagsQuery = true;
    grammar = {};
    resolveSettlement(false);
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(!(invalidate.mock.callCount() > 0));
    assert.equal(provider.pendingGrammarSettlements.size, 0);
    provider.destroy();
  });

  it("passes the abort signal to capture collection", async (t) => {
    const controller = new AbortController();
    const whenGrammarSettled = t.mock.fn(async () => true);
    let finishCaptures;
    const getGrammarQueryCaptureGroups = t.mock.fn(
      (_queryType, { signal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve([]), { once: true });
          finishCaptures = resolve;
        }),
    );
    const editor = queryEditor({
      hasGrammarQuery: () => true,
      getGrammarQueryCaptureGroups,
      whenGrammarSettled,
    });
    const provider = new TreeSitterProvider();

    const symbolsPromise = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      signal: controller.signal,
    });
    assert.notEqual(finishCaptures, undefined);
    controller.abort();

    await assert.deepEqual(await symbolsPromise, null);
    assert.ok(!(whenGrammarSettled.mock.callCount() > 0));
    const [queryType, options] = getGrammarQueryCaptureGroups.mock.calls.at(-1).arguments;
    assert.equal(queryType, "tagsQuery");
    assert.equal(options.signal.aborted, true);
    provider.destroy();
  });

  it("lets a local capture request finish beyond a remote deadline when timeoutMs is zero", async () => {
    const { Range } = require("lumine");
    const requests = [];
    const editor = queryEditor({
      getGrammarQueryCaptureGroups(_queryType, { signal }) {
        return new Promise((resolve) => requests.push({ signal, resolve }));
      },
    });
    let finished = false;
    const request = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      timeoutMs: 0,
    });
    request.then(() => (finished = true));
    const timed = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      timeoutMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(finished, false);
    assert.equal(requests[0].signal.aborted, false);
    assert.equal(requests[1].signal.aborted, true);
    requests[1].resolve([]);
    await assert.deepEqual(await timed, null);
    requests[0].resolve([
      {
        captures: [
          { name: "name", node: { id: 1, text: "slowLocal", range: new Range([0, 0], [0, 9]) } },
        ],
      },
    ]);
    assert.deepEqual(
      (await request).map(({ name }) => name),
      ["slowLocal"],
    );
    assert.equal(provider.pendingSymbolRequests.size, 0);
  });

  it("cancels a local capture request on edit even with its deadline disabled", async (t) => {
    let changed;
    let finishCaptures;
    let requestedSignal;
    const editor = queryEditor({
      getBuffer() {
        return {
          onDidChangeText(callback) {
            changed = callback;
            return { dispose() {} };
          },
        };
      },
      getGrammarQueryCaptureGroups(_queryType, { signal }) {
        requestedSignal = signal;
        return new Promise((resolve) => (finishCaptures = resolve));
      },
    });
    const invalidated = t.mock.fn();
    provider.onDidInvalidateDocumentSymbols(invalidated);
    const request = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      timeoutMs: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(requestedSignal.aborted, false);
    changed();
    assert.equal(requestedSignal.aborted, true);
    finishCaptures([
      {
        captures: [
          {
            get node() {
              throw new Error("stale local capture");
            },
          },
        ],
      },
    ]);
    await assert.deepEqual(await request, null);
    assert.equal(
      invalidated.mock.calls.some(
        ({ arguments: args }) =>
          args.length === 1 && args[0].editor === editor && Object.keys(args[0]).length === 1,
      ),
      true,
    );
    assert.equal(provider.pendingSymbolRequests.size, 0);
  });

  it("keeps pending capture work when soft wrapping resets only the display layer", async (t) => {
    const editor = lumine.workspace.buildTextEditor();
    editor.setText("function UnchangedSource() {}\n");
    const originalText = editor.getText();
    const displayChanged = t.mock.fn();
    const textChanged = t.mock.fn();
    const displaySubscription = editor.onDidChange(displayChanged);
    const textSubscription = editor.getBuffer().onDidChangeText(textChanged);
    const invalidated = t.mock.fn();
    provider.onDidInvalidateDocumentSymbols(invalidated);
    let release, requestedSignal;
    t.mock.method(editor, "analyzeSyntax", (_module, _method, _params, { signal }) => {
      requestedSignal = signal;
      return new Promise((resolve) => (release = resolve));
    });
    const request = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      timeoutMs: 0,
    });
    let editedRequest;
    try {
      editor.setSoftWrapped(!editor.isSoftWrapped());
      assert.ok(displayChanged.mock.callCount() > 0);
      assert.ok(!(textChanged.mock.callCount() > 0));
      assert.equal(editor.getText(), originalText);
      assert.equal(requestedSignal.aborted, false);
      assert.ok(!(invalidated.mock.callCount() > 0));
      release({ count: 0 });
      await assert.deepEqual(await request, []);
      editedRequest = provider.getDocumentSymbols(editor, {
        sourceId: "symbol-tree-sitter",
        timeoutMs: 0,
      });
      editor.getBuffer().append("// changed source\n");
      assert.equal(textChanged.mock.callCount(), 1);
      assert.equal(requestedSignal.aborted, true);
      assert.deepEqual(
        invalidated.mock.calls.map((call) => call.arguments),
        [[{ editor }]],
      );
      release({ count: 0 });
      await assert.deepEqual(await editedRequest, null);
    } finally {
      release?.({ count: 0 });
      await Promise.all([request, editedRequest]);
      displaySubscription.dispose();
      textSubscription.dispose();
      editor.destroy();
    }
  });

  it("does not publish capture groups invalidated by a grammar change", async () => {
    let grammarGeneration = 0;
    let finishCaptureRequest;
    let grammarChanged;
    const editor = queryEditor({
      onDidChangeGrammar(callback) {
        grammarChanged = callback;
        return { dispose() {} };
      },
      hasGrammarQuery: () => true,
      whenGrammarSettled: () => Promise.resolve(true),
      getGrammarQueryCaptureGroups() {
        const requestedGeneration = grammarGeneration;
        return new Promise((resolve) => {
          finishCaptureRequest = () => {
            resolve(requestedGeneration === grammarGeneration ? [{ captures: [{}] }] : []);
          };
        });
      },
    });
    const provider = new TreeSitterProvider();
    const controller = new AbortController();

    const symbolsPromise = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      signal: controller.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    grammarGeneration++;
    grammarChanged();
    finishCaptureRequest();

    await assert.deepEqual(await symbolsPromise, null);
    provider.destroy();
  });

  it("collects captures from root and injected grammar groups", async () => {
    const { Range } = require("lumine");
    const rootCaptures = [
      { name: "name", node: { id: 1, text: "root", range: new Range([0, 0], [0, 4]) } },
    ];
    const injectedCaptures = [
      { name: "name", node: { id: 2, text: "injected", range: new Range([2, 0], [2, 8]) } },
    ];
    const editor = queryEditor({
      getGrammarQueryCaptureGroups: () =>
        Promise.resolve([{ captures: injectedCaptures }, { captures: rootCaptures }]),
    });
    const provider = new TreeSitterProvider();
    const symbols = await provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      signal: new AbortController().signal,
    });
    assert.deepEqual(
      symbols.map(({ name }) => name),
      ["root", "injected"],
    );
    assert.deepEqual(
      symbols.map(({ position }) => position.serialize()),
      [
        [0, 0],
        [2, 0],
      ],
    );
    provider.destroy();
  });

  it("collects a file with more symbols than the function argument limit", async () => {
    const { Point, Range } = require("lumine");
    const { encode } = require("../../lib/symbol-packets");
    const expected = Array.from({ length: 200000 }, (_, row) => ({
      name: `command-${row}`,
      position: new Point(row, 0),
      range: new Range([row, 0], [row, 1]),
    }));
    const editor = queryEditor({
      async analyzeSyntax(_module, _method, _params, { onChunk }) {
        const dictionary = new Map();
        for (let start = 0; start < expected.length; start += 256)
          await onChunk(
            encode(expected, start, Math.min(start + 256, expected.length), dictionary),
          );
        return { count: expected.length };
      },
    });
    const provider = new TreeSitterProvider();
    const symbols = await provider.getDocumentSymbols(editor, { sourceId: "symbol-tree-sitter" });
    assert.equal(symbols.length, expected.length);
    assert.deepEqual(symbols[0], expected[0]);
    assert.deepEqual(symbols.at(-1), expected.at(-1));
    assert.notEqual(symbols[0], expected[0]);
    provider.destroy();
  });

  it("retires earlier subscriptions if the editor fails while wiring a request", async (t) => {
    const dispose = t.mock.fn();
    const editor = queryEditor({
      onDidChangeGrammar: () => ({ dispose }),
      onDidChangePath() {
        throw new Error("editor detached");
      },
    });
    await assert.rejects(
      provider.getDocumentSymbols(editor, {
        sourceId: "symbol-tree-sitter",
        timeoutMs: 10000,
      }),
      (error) => error instanceof Error && error.message === "editor detached",
    );
    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(provider.pendingSymbolRequests.size, 0);
  });

  it("retires an unresponsive path request on rename before touching a late reply", async (t) => {
    const deferred = Promise.withResolvers();
    const read = t.mock.fn();
    let renamed;
    const editor = queryEditor({
      getGrammar: () => ({ queryPaths: { tagsQuerySupportsLocalPath: true } }),
      onDidChangePath(callback) {
        renamed = callback;
        return { dispose() {} };
      },
      analyzeSyntax: () => deferred.promise,
    });
    const request = provider.getDocumentSymbolPath(editor, [0, 0], {
      sourceId: "symbol-tree-sitter",
      timeoutMs: 0,
    });
    renamed();
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(provider.pendingSymbolRequests.size, 0);
    } finally {
      deferred.resolve({ map: read });
    }
    await assert.deepEqual(await request, null);
    assert.ok(!(read.mock.callCount() > 0));
  });

  for (const event of [
    "onDidChangeText",
    "onDidChangeGrammar",
    "onDidChangePath",
    "onDidDestroy",
  ]) {
    it(`discards a request invalidated by ${event} before reading captured nodes`, async (t) => {
      let cancel;
      let finishCaptures;
      let requestedSignal;
      const disposed = t.mock.fn();
      const subscribe = (callback) => {
        cancel = callback;
        return { dispose: disposed };
      };
      const editor = queryEditor({
        ...(event === "onDidChangeText"
          ? { getBuffer: () => ({ onDidChangeText: subscribe }) }
          : { [event]: subscribe }),
        getGrammarQueryCaptureGroups(_queryType, { signal }) {
          requestedSignal = signal;
          return new Promise((resolve) => (finishCaptures = resolve));
        },
      });
      const request = provider.getDocumentSymbols(editor, { sourceId: "symbol-tree-sitter" });
      cancel();
      finishCaptures([
        {
          captures: [
            {
              get node() {
                throw new Error("stale node");
              },
            },
          ],
        },
      ]);

      await assert.deepEqual(await request, null);
      assert.equal(requestedSignal.aborted, true);
      assert.equal(disposed.mock.callCount(), 1);
    });
  }

  it("keeps overlapping large editor requests in separate organizers", async () => {
    const { Point, Range } = require("lumine");
    const editorFor = (prefix) =>
      queryEditor({
        getGrammarQueryCaptureGroups: () =>
          Promise.resolve([
            {
              captures: Array.from({ length: 4096 }, (_, row) => ({
                name: "name",
                node: {
                  id: row,
                  text: `${prefix}${row}`,
                  range: new Range(new Point(row, 0), new Point(row, 10)),
                },
              })),
            },
          ]),
      });

    const [first, second] = await Promise.all([
      provider.getDocumentSymbols(editorFor("first"), { sourceId: "symbol-tree-sitter" }),
      provider.getDocumentSymbols(editorFor("second"), { sourceId: "symbol-tree-sitter" }),
    ]);

    assert.equal(first.length, 4096);
    assert.equal(second.length, 4096);
    assert.equal(first[0].name, "first0");
    assert.equal(first.at(-1).name, "first4095");
    assert.equal(second[0].name, "second0");
    assert.equal(second.at(-1).name, "second4095");
    assert.equal(provider.pendingSymbolRequests.size, 0);
  });

  it("stops a large organization after an edit at the next yield", async () => {
    const { Range } = require("lumine");
    let changed;
    let signal;
    const visited = new Set();
    const outerController = new AbortController();
    const invalidations = [];
    provider.onDidInvalidateDocumentSymbols((event) => {
      invalidations.push(event);
      // The symbol hub withdraws the outer request before accepting a result
      // from the stale generation. A null answer is valid only after that.
      outerController.abort();
    });
    const editor = queryEditor({
      getBuffer() {
        return {
          onDidChangeText(callback) {
            changed = callback;
            return { dispose() {} };
          },
        };
      },
      getGrammarQueryCaptureGroups(_queryType, options) {
        signal = options.signal;
        return Promise.resolve([
          {
            captures: Array.from({ length: 4096 }, (_, index) => ({
              name: "name",
              node: {
                id: index,
                text: `command${index}`,
                get range() {
                  assert.equal(signal.aborted, false);
                  visited.add(index);
                  return new Range([index, 0], [index, 1]);
                },
              },
            })),
          },
        ]);
      },
    });

    const request = provider.getDocumentSymbols(editor, {
      sourceId: "symbol-tree-sitter",
      signal: outerController.signal,
    });
    setImmediate(() => changed());

    await assert.deepEqual(await request, null);
    assert.ok(visited.size > 0);
    assert.ok(visited.size < 4096);
    assert.equal(outerController.signal.aborted, true);
    assert.deepEqual(invalidations, [{ editor }]);
    assert.equal(provider.pendingSymbolRequests.size, 0);
  });

  beforeEach(async () => {
    const plainText = await lumine.packages.activatePackage("language-text");
    await plainText.resourceLoadPromise;

    await lumine.packages.activatePackage("language-javascript");

    lumine.config.set("symbol-tree-sitter.includeReferences", false);

    provider = new TreeSitterProvider();

    lumine.project.setPaths([
      temp.mkdirSync("other-dir-"),
      temp.mkdirSync("symbol-tree-sitter-spec-"),
    ]);

    directory = lumine.project.getDirectories()[1];
    fs.copySync(path.join(__dirname, "../../spec/fixtures", "js"), lumine.project.getPaths()[1]);

    fs.copySync(path.join(__dirname, "../../spec/fixtures", "ruby"), lumine.project.getPaths()[1]);
  });

  describe("when a tree-sitter grammar is used for a file", () => {
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = getEditor();
      await editor.whenGrammarSettled();
    });

    it("is willing to provide symbols for the current file", () => {
      assert.equal(sourceScore(provider, editor), 0.999);
    });

    it("exposes only document symbol operations", () => {
      assert.equal(provider.searchWorkspaceSymbols, undefined);
      assert.equal(provider.getDefinitions, undefined);
    });

    it("provides all JavaScript functions", async () => {
      let symbols = await readDocumentSymbols(editor);

      assert.equal(symbols[0].name, "quicksort");
      assert.deepEqual(symbols[0].position.row, 0);

      assert.equal(symbols[1].name, "sort");
      assert.deepEqual(symbols[1].position.row, 1);
    });

    it("invalidates symbols when the owner reloads a tags query without a source edit", async (t) => {
      await readDocumentSymbols(editor);
      const revision = editor.getBuffer().getTextRevision();
      const invalidate = t.mock.fn();
      const subscription = provider.onDidInvalidateDocumentSymbols(invalidate);
      try {
        await setQueryForTest(editor.getGrammar(), "tagsQuery", "");
        await conditionPromise(() => invalidate.mock.callCount() > 0);
        assert.equal(editor.getBuffer().getTextRevision(), revision);
        assert.deepEqual(await readDocumentSymbols(editor), []);
      } finally {
        subscription.dispose();
      }
    });
  });

  describe("when the parserless sentinel grammar is used for a file", () => {
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = getEditor();
      editor.setGrammar(lumine.grammars.nullGrammar);
    });

    it("declines the source without invoking syntax analysis", async (t) => {
      assert.equal(editor.getGrammar(), lumine.grammars.nullGrammar);
      const analyze = t.mock.method(editor, "analyzeSyntax");
      assert.equal(sourceScore(provider, editor), false);
      assert.equal(await readDocumentSymbols(editor), null);
      assert.ok(!(analyze.mock.callCount() > 0));
    });
  });

  it("keeps a real plain-text buffer selectable and treats no queries as a valid empty answer", async () => {
    const editor = await lumine.workspace.open();
    editor.setGrammar(lumine.grammars.grammarForScopeName("text.plain"));
    editor.setText("There are no declarations or parser queries here.");
    assert.equal(editor.hasGrammarQuery("tagsQuery"), false);
    const source = provider.getDocumentSymbolSources(editor)[0];
    assert.deepEqual(source, {
      id: "symbol-tree-sitter",
      name: "Tree-sitter",
      shortLabel: "TS",
      score: 0.999,
      state: "ready",
      execution: "local",
    });
    assert.deepEqual(await readDocumentSymbols(editor), []);
  });

  it("declines surfaces that do not implement the complete editor query facade", async (t) => {
    const incomplete = { getGrammarQueryCaptureGroups: t.mock.fn() };
    assert.deepEqual(provider.getDocumentSymbolSources(incomplete), []);
    assert.equal(
      await provider.getDocumentSymbols(incomplete, { sourceId: "symbol-tree-sitter" }),
      null,
    );
    assert.ok(!(incomplete.getGrammarQueryCaptureGroups.mock.callCount() > 0));
  });

  describe("when the buffer is new and unsaved", () => {
    let grammar;
    beforeEach(async () => {
      await lumine.workspace.open();
      editor = getEditor();
      grammar = lumine.grammars.grammarForId("source.js");
      editor.setGrammar(grammar);
      await editor.whenGrammarSettled();
    });

    it("is willing to provide symbols", () => {
      assert.equal(sourceScore(provider, editor), 0.999);
    });

    describe("and has content", () => {
      beforeEach(async () => {
        let text = fs
          .readFileSync(path.join(__dirname, "../../spec/fixtures", "js", "sample.js"))
          .toString();
        editor.setText(text);
        await editor.whenGrammarSettled();
      });

      it("provides symbols just as if the file were saved on disk", async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "quicksort");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].name, "sort");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });
  });

  describe("when the file has multiple language layers", () => {
    beforeEach(async () => {
      await lumine.packages.activatePackage(path.resolve(__dirname, "../../..", "language-ruby"));
      await lumine.workspace.open(directory.resolve("embed.rb"));
      editor = getEditor();
      await editor.whenGrammarSettled();
    });

    it("detects symbols across several layers", async () => {
      assert.equal(editor.hasGrammarQuery("tagsQuery"), true);
      const layers = await editor.analyzeSyntax(
        require.resolve("../../spec/helpers/query-fixture"),
        "layers",
      );
      assert.deepEqual([...layers].sort(), ["source.js", "source.ruby"]);

      let symbols = await readDocumentSymbols(editor);

      assert.equal(symbols[0].name, "foo");
      assert.deepEqual(symbols[0].position.row, 1);

      assert.equal(symbols[1].name, "bar");
      assert.deepEqual(symbols[1].position.row, 4);
    });
  });

  describe("when the tags query contains @definition captures", () => {
    let grammar;
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = getEditor();
      await editor.whenGrammarSettled();
      grammar = editor.getGrammar();
      await setQueryForTest(
        grammar,
        "tagsQuery",
        scm`
        (
          (variable_declaration
            (variable_declarator
              name: (identifier) @name
              value: [(arrow_function) (function_expression)]))
        ) @definition.function
        `,
      );
    });

    it("can infer tag names from those captures", async () => {
      let symbols = await readDocumentSymbols(editor);

      assert.equal(symbols[0].name, "quicksort");
      assert.equal(symbols[0].tag, "function");

      assert.equal(symbols[1].name, "sort");
      assert.equal(symbols[1].tag, "function");
    });
  });

  describe("when the tags query contains @reference captures", () => {
    let grammar;
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = getEditor();
      await editor.whenGrammarSettled();
      grammar = editor.getGrammar();
      await setQueryForTest(
        grammar,
        "tagsQuery",
        scm`
        (
          (variable_declaration
            (variable_declarator
              name: (identifier) @name
              value: [(arrow_function) (function_expression)]))
        ) @definition.function

        (
          (call_expression
            function: (identifier) @name) @reference.call
            (#not-match? @name "^(require)$"))
        `,
      );
    });

    it("skips references when they are disabled in settings", async () => {
      let symbols = await readDocumentSymbols(editor);
      assert.equal(symbols.length, 2);
    });

    it("includes references when they are enabled in settings", async () => {
      lumine.config.set("symbol-tree-sitter.includeReferences", true);
      let symbols = await readDocumentSymbols(editor);
      assert.equal(symbols.length, 5);
      assert.deepEqual(
        symbols.map((s) => s.tag),
        ["function", "function", "call", "call", "call"],
      );
    });
  });

  describe("when the tags query uses the predicate", () => {
    let grammar;
    beforeEach(async () => {
      await lumine.workspace.open(directory.resolve("sample.js"));
      editor = getEditor();
      await editor.whenGrammarSettled();
      grammar = editor.getGrammar();
    });

    describe("symbol.context", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.context "something")
          )
        `,
        );
      });

      it("assigns a `context` property on each symbol", async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].context, "something");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].context, "something");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.contextNode", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (property_identifier) @name
            (#eq? @name "push")
            (#set! symbol.contextNode "parent.firstNamedChild")
          )
        `,
        );
      });

      it("assigns a `context` property on each symbol containing the text of the referenced node", async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "push");
        assert.equal(symbols[0].context, "left");
        assert.deepEqual(symbols[0].position.row, 6);

        assert.equal(symbols[1].name, "push");
        assert.equal(symbols[1].context, "right");
        assert.deepEqual(symbols[1].position.row, 6);
      });
    });

    describe("symbol.icon", () => {
      it("defines an `icon` property on each symbol", async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.icon "book")
          )

        `,
        );

        let symbols = await readDocumentSymbols(editor);
        console.log("symbols:", symbols);

        assert.equal(symbols[0].icon, "book");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].icon, "book");
        assert.deepEqual(symbols[1].position.row, 1);
      });

      it("supersedes an `icon` property assigned by a tag", async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.tag "class")
                (#set! symbol.icon "book")
          )
        `,
        );

        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].icon, "book");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].icon, "book");
        assert.deepEqual(symbols[1].position.row, 1);
      });

      it("supersedes an `icon` property inferred by its container", async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.tag "class")
                (#set! symbol.icon "book")
          ) @definition.namespace
        `,
        );

        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].icon, "book");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].icon, "book");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.tag", () => {
      it("defines a `tag` property on each symbol", async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.tag "class")
          )
        `,
        );

        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].tag, "class");
        assert.equal(symbols[0].icon, null);
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].tag, "class");
        assert.equal(symbols[1].icon, null);
        assert.deepEqual(symbols[1].position.row, 1);
      });

      it("supersedes the `tag` property inferred by its container", async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.tag "class")
          ) @definition.namespace
        `,
        );

        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].tag, "class");
        assert.equal(symbols[0].icon, null);
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].tag, "class");
        assert.equal(symbols[1].icon, null);
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.strip", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.strip "ort$")
          )
        `,
        );
      });
      it("strips the given text from each symbol", async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "quicks");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].name, "s");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.prepend", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.prepend "Foo: ")
          )
        `,
        );
      });
      it("prepends the given text to each symbol", async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "Foo: quicksort");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].name, "Foo: sort");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.append", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#set! symbol.append " (foo)")
          )

        `,
        );
      });
      it("appends the given text to each symbol", async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "quicksort (foo)");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].name, "sort (foo)");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.prependTextForNode", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#is? test.descendantOfType function_expression)
                (#set! symbol.prependTextForNode "parent.parent.parent.parent.parent.firstNamedChild")
                (#set! symbol.joiner ".")
                (#set! capture.final true)
          )
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
          )
        `,
        );
      });
      it(`prepends the associated node's text to each symbol`, async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "quicksort");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].name, "quicksort.sort");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });

    describe("symbol.prependSymbolForNode", () => {
      beforeEach(async () => {
        await setQueryForTest(
          grammar,
          "tagsQuery",
          scm`
          ; Outer function has prepended text...
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#is-not? test.descendantOfType function_expression)
                (#set! symbol.prepend "ROOT: ")
                (#set! capture.final true)
          )
          ; …which the inner function picks up on.
          (
            (variable_declaration
              (variable_declarator
                name: (identifier) @name
                value: [(arrow_function) (function_expression)]))
                (#is? test.descendantOfType function_expression)
                (#set! symbol.prependSymbolForNode "parent.parent.parent.parent.parent.firstNamedChild")
                (#set! symbol.joiner ".")
                (#set! capture.final true)
          )
        `,
        );
      });
      it(`prepends the associated node's symbol name to each symbol`, async () => {
        let symbols = await readDocumentSymbols(editor);

        assert.equal(symbols[0].name, "ROOT: quicksort");
        assert.deepEqual(symbols[0].position.row, 0);

        assert.equal(symbols[1].name, "ROOT: quicksort.sort");
        assert.deepEqual(symbols[1].position.row, 1);
      });
    });
  });
});
