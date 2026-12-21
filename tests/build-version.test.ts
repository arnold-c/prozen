import { describe, expect, test } from "bun:test";
import { formatGitDescribeVersion } from "../scripts/build-bin.ts";

describe("local build version derivation", () => {
  test("formats exact clean release tags without dev metadata", () => {
    expect(formatGitDescribeVersion("v0.1.2-0-gf7b5fd5", "0.1.0")).toBe("0.1.2");
    expect(formatGitDescribeVersion("v1.0.0-rc.1-0-g1234abc\n", "0.1.0")).toBe("1.0.0-rc.1");
  });

  test("appends dev metadata when ahead of tag or working tree is dirty", () => {
    expect(formatGitDescribeVersion("v0.1.2-0-gf7b5fd5-dirty", "0.1.0")).toBe(
      "0.1.2+dev.gf7b5fd5.dirty",
    );
    expect(formatGitDescribeVersion("v0.1.2-2-gf7b5fd5", "0.1.0")).toBe(
      "0.1.2+dev.2.gf7b5fd5",
    );
    expect(formatGitDescribeVersion("v0.1.2-2-gf7b5fd5-dirty", "0.1.0")).toBe(
      "0.1.2+dev.2.gf7b5fd5.dirty",
    );
  });

  test("falls back cleanly when describe output does not match a semver tag", () => {
    expect(formatGitDescribeVersion("not-a-tag", "0.1.0")).toBe("0.1.0");
    expect(formatGitDescribeVersion("", "0.1.0")).toBe("0.1.0");
  });
});
