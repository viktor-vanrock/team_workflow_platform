import { expect, it } from "vitest";

import { readDevMmBindingFragment } from "../../../apps/web/src/workspace/dev-mm-binding.tsx";

it("accepts a single opaque token only in the URL fragment", () => {
  const token = "A".repeat(43);
  expect(readDevMmBindingFragment(`#token=${token}`)).toBe(token);
  for (const fragment of [
    "",
    `?token=${token}`,
    `#token=${token}&code=12345678`,
    `#token=${token}#other`,
    `#token=${token}=`,
    `#token=${"a".repeat(42)}`,
  ])
    expect(readDevMmBindingFragment(fragment)).toBeNull();
});
