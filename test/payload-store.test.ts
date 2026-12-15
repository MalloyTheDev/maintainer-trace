import assert from "node:assert/strict";
import test from "node:test";
import { PayloadStore, jsonPointer } from "../src/providers/payload-store.ts";

const encode = (value: string) => new TextEncoder().encode(value);

test("payloads are stored once per digest and keep every locator", () => {
  const store = new PayloadStore();
  const first = store.put("GET /b", encode('{"a":1}'));
  const second = store.put("GET /a", encode('{"a":1}'));
  assert.equal(first, second);
  assert.match(first, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(store.digests(), [first]);
  assert.deepEqual(store.locators(first), ["GET /a", "GET /b"]);
  assert.deepEqual(store.locators("sha256:missing"), []);
});

test("stored bytes cannot be changed through the input or output buffers", () => {
  const store = new PayloadStore();
  const input = encode('{"a":1}');
  const digest = store.put("GET /x", input);
  input[2] = 0x62;
  const output = store.bytes(digest);
  output[2] = 0x63;
  assert.equal(Buffer.from(store.bytes(digest)).toString("utf8"), '{"a":1}');
});

test("JSON pointers escape and resolve RFC 6901 tokens", () => {
  assert.equal(jsonPointer(), "");
  assert.equal(jsonPointer("check_runs", 3, "a/b~c"), "/check_runs/3/a~1b~0c");
  const store = new PayloadStore();
  const digest = store.put("GET /x", encode('{"list":[{"a/b~c":true}],"n":null}'));
  assert.deepEqual(store.resolve(store.ref(digest, "GET /x")), { list: [{ "a/b~c": true }], n: null });
  assert.equal(store.resolve(store.ref(digest, "GET /x", jsonPointer("list", 0, "a/b~c"))), true);
  assert.equal(store.resolve(store.ref(digest, "GET /x", "/n")), null);
  for (const pointer of ["list", "/list/1", "/list/01", "/missing", "/n/x", "/list/0/a"]) {
    assert.throws(() => store.resolve(store.ref(digest, "GET /x", pointer)), /pointer/i, pointer);
  }
});

test("unknown digests are refused", () => {
  const store = new PayloadStore();
  assert.throws(() => store.ref("sha256:nope", "GET /x"), /Unknown payload/);
  assert.throws(() => store.bytes("sha256:nope"), /Unknown payload/);
});
