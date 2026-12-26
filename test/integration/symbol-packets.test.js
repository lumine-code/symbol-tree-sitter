const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { Point, Range } = require("lumine");
const { encode, decode } = require("../../lib/symbol-packets");

describe("Syntax symbol packets", () => {
  it("round trips transferred batches with shared labels and optional fields", () => {
    const symbols = Array.from({ length: 1025 }, (_, row) => ({
      name: `function${row % 7}`,
      position: new Point(row, 1),
      range: new Range([row, 0], [row, 9]),
      ...(row % 3 === 0 ? { icon: null } : row % 3 === 1 ? { icon: undefined } : {}),
    }));
    const dictionary = new Map(),
      receivedDictionary = [],
      results = [];
    for (let start = 0; start < symbols.length; start += 256) {
      const packet = encode(symbols, start, Math.min(start + 256, symbols.length), dictionary);
      const transferred = structuredClone(packet, {
        transfer: [packet.coordinates.buffer, packet.labels.buffer],
      });
      assert.equal(packet.coordinates.byteLength, 0);
      results.push(...decode(transferred, receivedDictionary, { Point, Range }));
    }
    assert.deepEqual(results, symbols);
    assert.equal(receivedDictionary.length, 7);
    assert.equal(Object.hasOwn(results[0], "icon"), true);
    assert.equal(Object.hasOwn(results[1], "icon"), true);
    assert.equal(Object.hasOwn(results[2], "icon"), false);
  });

  it("rejects invalid lengths, coordinates and dictionary references", () => {
    const packet = () =>
      encode(
        [{ name: "x", position: new Point(0, 0), range: new Range([0, 0], [0, 1]) }],
        0,
        1,
        new Map(),
      );
    const badLength = packet();
    badLength.labels = new Int32Array(0);
    assert.throws(
      () => decode(badLength, [], { Point, Range }),
      (error) => error instanceof Error && /Invalid symbol packet/.test(error.message),
    );
    const badPoint = packet();
    badPoint.coordinates[0] = NaN;
    assert.throws(
      () => decode(badPoint, [], { Point, Range }),
      (error) => error instanceof Error && /coordinate/.test(error.message),
    );
    const badLabel = packet();
    badLabel.labels[0] = 99;
    assert.throws(
      () => decode(badLabel, [], { Point, Range }),
      (error) => error instanceof Error && /dictionary index/.test(error.message),
    );
  });
});
