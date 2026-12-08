import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { preservePackagedUserDataPath } from "./packaged-user-data.mjs";

test("pins packaged userData to OpenMausBot under appData", () => {
  const calls = [];
  const app = {
    isPackaged: true,
    getPath(name) {
      assert.equal(name, "appData");
      return "/profile/appData";
    },
    setPath(name, value) {
      calls.push([name, value]);
    },
  };
  const expected = path.join("/profile/appData", "OpenMausBot");
  assert.equal(preservePackagedUserDataPath(app), expected);
  assert.deepEqual(calls, [["userData", expected]]);
});

test("leaves unpackaged userData untouched", () => {
  let called = false;
  const app = {
    isPackaged: false,
    getPath() {
      called = true;
      return "/profile/appData";
    },
    setPath() {
      called = true;
    },
  };
  assert.equal(preservePackagedUserDataPath(app), null);
  assert.equal(called, false);
});
